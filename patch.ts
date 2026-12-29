#!/usr/bin/env bun
// Universal eligibility patcher for agy (CLI) and Antigravity (GUI).
//
// Detects the container format and architecture from the file header (never
// from the host), discovers installed targets per operating system, and
// rewrites the local eligibility rejection gate so accounts blocked by the
// client-side check proceed to the server. Backs up, writes atomically, and
// re-signs on macOS.

import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { CLI_TOOL } from "./cli/patch.ts";
import { GUI_TOOL } from "./gui/patch.ts";
import { applySites, backupTarget, writeAtomic, type SiteWrite } from "./lib/atomic.ts";
import { ASAR_TOOL, ASAR_FONTS_FILE, ASAR_FONTS_MODULE, ASAR_WSL_FILE, applyFonts, applyFontsToUnpacked, applyWslFix, applyWslFixToUnpacked, fontsModuleMatches, fontsModuleInHeader, inspectFonts, inspectFontsText, inspectWslFix, inspectWslText, loadFontsModule } from "./lib/asar.ts";
import { detect } from "./lib/container.ts";
import { discover, inferTool } from "./lib/discover.ts";
import { parsePclntab } from "./lib/pclntab.ts";
import { locate } from "./lib/pattern.ts";
import { appRunning, guiLauncher, isWslTarget, respawnGui, stopApp } from "./lib/process.ts";
import { clearQuarantine, resetTcc, run, signAsar, signBinary, signGui } from "./lib/sign.ts";
import { toolOfferedOnPlatform, type ToolDefinition } from "./lib/tool.ts";
import { Cancelled, Prompter, color, stateColor } from "./lib/tui.ts";

const PROG = path.basename(process.argv[1] ?? "patch");
const USAGE = `Usage: ${PROG} [options]

Patch agy (CLI), Antigravity (GUI) and the Antigravity app.asar image
(WSL re-download fix + custom fonts) on macOS, Linux and Windows. The binary
format and architecture are detected from the file header; installed
targets are found automatically.

Options:
  -h, --help          show this help
      --check         report state only, change nothing
      --collect-logs  collect diagnostics (app logs and environment; on
                      macOS also signature and TCC state) into an archive
                      on the Desktop; requires bash
  -y, --yes           assume defaults for all prompts
      --target PATH   patch this binary or app.asar image instead of
                      discovered targets`;

export type Status = "original" | "patched" | "pending" | "missing" | "error";

interface PlannedSite extends SiteWrite {
  optional: boolean;
}

interface ToolState {
  tool: ToolDefinition;
  target: string;
  status: Status;
  stateText: string;
  detail: string;
  sites: PlannedSite[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function inspectTool(tool: ToolDefinition, target: string): ToolState {
  if (!fs.existsSync(target)) {
    return { tool, target, status: "missing", stateText: "not found", detail: target, sites: [] };
  }
  try {
    const data = fs.readFileSync(target);
    const container = detect(data);
    const pcln = parsePclntab(data, container);
    const { primary, optional } = tool.patterns(container);
    const located = locate(data, container, pcln, primary);
    const sites: PlannedSite[] = [];
    if (located.state === "original") {
      sites.push({
        note: located.note,
        offset: located.site.offset,
        original: located.site.original,
        replacement: located.site.replacement,
        optional: false,
      });
    }
    for (const opt of optional) {
      try {
        const optLocated = locate(data, container, pcln, opt);
        if (optLocated.state === "original") {
          sites.push({
            note: optLocated.note,
            offset: optLocated.site.offset,
            original: optLocated.site.original,
            replacement: optLocated.site.replacement,
            optional: true,
          });
        }
      } catch {
        // Optional gate absent or ambiguous in this build: skip it.
      }
    }
    let status: Status;
    let stateText: string;
    if (located.state === "original") {
      status = "original";
      stateText = "original, ready to patch";
    } else if (sites.length > 0) {
      status = "pending";
      stateText = "patched, secondary gate pending";
    } else {
      status = "patched";
      stateText = "already patched";
    }
    return { tool, target, status, stateText, detail: `${container.format}/${container.arch}`, sites };
  } catch (error) {
    return { tool, target, status: "error", stateText: errorMessage(error), detail: target, sites: [] };
  }
}

function isAvailable(state: ToolState): boolean {
  return state.status === "original" || state.status === "patched" || state.status === "pending";
}

// True when a target still has patch work left — an original gate or a pending
// secondary — i.e. it is not already patched. Drives the default selection so
// a repeated run does not re-patch everything; error/missing stay unselected
// (the state line already reports the problem).
export function needsPatching(status: Status): boolean {
  return status === "original" || status === "pending";
}

// The app.asar target is a JS image, not a binary container: inspect the
// isServerInstalled fix inside dist/wsl.js and the custom-fonts hook inside
// dist/utils.js, and report the combined state. Unpacked files are reflected
// from their on-disk counterparts in <asar>.unpacked/.
export function inspectAsarTarget(target: string): ToolState {
  if (!fs.existsSync(target)) {
    return { tool: ASAR_TOOL, target, status: "missing", stateText: "not found", detail: target, sites: [] };
  }
  try {
    const data = fs.readFileSync(target);
    const wslInspection = inspectWslFix(data);
    const fontsInspection = inspectFonts(data);
    const sites: PlannedSite[] = [];
    let status: Status;
    let stateText: string;
    const wslBroken = wslInspection.state === "upstream-changed" || wslInspection.state === "ambiguous";
    const fontsBroken = fontsInspection.state === "upstream-changed" || fontsInspection.state === "ambiguous" || fontsInspection.state === "no-utils-js";
    if (wslBroken || fontsBroken) {
      status = "error";
      const parts: string[] = [];
      if (wslBroken) parts.push(`WSL: ${wslInspection.state} — ${wslInspection.detail}`);
      if (fontsBroken) parts.push(`fonts: ${fontsInspection.state} — ${fontsInspection.detail}`);
      stateText = parts.join("; ");
      return { tool: ASAR_TOOL, target, status, stateText, detail: "app.asar (Electron image)", sites };
    }
    // Unpacked dist/wsl.js: reflect the real state of the on-disk file.
    let wslPending = false;
    let wslOriginal = wslInspection.state === "original";
    let fontsOriginal = fontsInspection.state === "original";
    let fontsModulePending = false;
    const missingUnpacked: string[] = [];
    if (wslInspection.state === "unpacked") {
      const diskFile = path.join(`${target}.unpacked`, ASAR_WSL_FILE);
      if (!fs.existsSync(diskFile)) {
        // The apply path prints guidance for a missing unpacked file; keep
        // the target patchable so the fonts fix still applies.
        wslPending = true;
        missingUnpacked.push(ASAR_WSL_FILE);
        sites.push({
          note: `${ASAR_WSL_FILE} (app.asar.unpacked) missing — restore the unpacked directory, then re-run`,
          offset: 0,
          original: Buffer.alloc(0),
          replacement: Buffer.alloc(0),
          optional: false,
        });
      } else {
        const diskInspection = inspectWslText(fs.readFileSync(diskFile, "utf8"));
        if (diskInspection.state === "original") {
          wslPending = true;
          wslOriginal = true;
          sites.push({
            note: `${ASAR_WSL_FILE} (app.asar.unpacked) isServerInstalled replacement`,
            offset: 0,
            original: Buffer.alloc(0),
            replacement: Buffer.alloc(0),
            optional: false,
          });
        } else if (diskInspection.state !== "patched") {
          status = "error";
          stateText = `WSL: ${diskInspection.state} — ${diskInspection.detail}`;
          return { tool: ASAR_TOOL, target, status, stateText, detail: "app.asar (Electron image)", sites };
        }
      }
    } else if (wslInspection.state === "original") {
      wslPending = true;
      sites.push({
        note: "dist/wsl.js isServerInstalled replacement",
        offset: 0,
        original: Buffer.alloc(0),
        replacement: Buffer.alloc(0),
        optional: false,
      });
    }
    // Fonts fix: packed hook + module, or unpacked on-disk counterparts.
    let fontsPending = false;
    if (fontsInspection.state === "unpacked") {
      const diskUtils = path.join(`${target}.unpacked`, ASAR_FONTS_FILE);
      if (!fs.existsSync(diskUtils)) {
        // The apply path prints guidance for a missing unpacked file; keep
        // the target patchable so the WSL fix still applies.
        fontsPending = true;
        missingUnpacked.push(ASAR_FONTS_FILE);
        sites.push({
          note: `${ASAR_FONTS_FILE} (app.asar.unpacked) missing — restore the unpacked directory, then re-run`,
          offset: 0,
          original: Buffer.alloc(0),
          replacement: Buffer.alloc(0),
          optional: false,
        });
      } else {
        const diskInspection = inspectFontsText(fs.readFileSync(diskUtils, "utf8"));
        const diskModule = path.join(`${target}.unpacked`, ASAR_FONTS_MODULE);
        const moduleCurrent = fs.existsSync(diskModule) && fs.readFileSync(diskModule).equals(loadFontsModule()) && fontsModuleMatches(data, target);
        const moduleInHeader = fontsModuleInHeader(data);
        if (diskInspection.state === "original") fontsOriginal = true;
        if (diskInspection.state === "patched" && (!moduleCurrent || !moduleInHeader)) fontsModulePending = true;
        if (diskInspection.state === "original" || (diskInspection.state === "patched" && (!moduleCurrent || !moduleInHeader))) {
          fontsPending = true;
          sites.push({
            note: `${ASAR_FONTS_FILE} (app.asar.unpacked) custom fonts hook + ${ASAR_FONTS_MODULE} module`,
            offset: 0,
            original: Buffer.alloc(0),
            replacement: Buffer.alloc(0),
            optional: false,
          });
        } else if (diskInspection.state !== "patched") {
          status = "error";
          stateText = `fonts: ${diskInspection.state} — ${diskInspection.detail}`;
          return { tool: ASAR_TOOL, target, status, stateText, detail: "app.asar (Electron image)", sites };
        }
      }
    } else if (fontsInspection.state === "original" || !fontsModuleMatches(data, target) || !fontsModuleInHeader(data)) {
      fontsPending = true;
      if (fontsInspection.state === "patched") fontsModulePending = true;
      sites.push({
        note: "dist/utils.js custom fonts hook + dist/customFonts.js module",
        offset: 0,
        original: Buffer.alloc(0),
        replacement: Buffer.alloc(0),
        optional: false,
      });
    }
    const hasOriginalWork = wslOriginal || fontsOriginal;
    if (missingUnpacked.length > 0) {
      status = "pending";
      stateText = `pending, missing unpacked ${missingUnpacked.join(" + ")} not found — restore the unpacked directory, then re-run`;
    } else if (wslPending && fontsPending) {
      status = hasOriginalWork ? "original" : "pending";
      stateText = hasOriginalWork ? "original, ready to patch (WSL + fonts)" : "pending, WSL + fonts updates pending";
    } else if (wslPending || fontsPending) {
      if (hasOriginalWork) {
        status = "original";
        stateText = wslPending ? "original, ready to patch (WSL)" : "original, ready to patch (fonts)";
      } else {
        status = "pending";
        stateText = fontsModulePending ? "pending, fonts module/header update pending" : "pending, patch update pending";
      }
    } else {
      status = "patched";
      stateText = "already patched (WSL + fonts)";
    }
    return { tool: ASAR_TOOL, target, status, stateText, detail: "app.asar (Electron image)", sites };
  } catch (error) {
    return { tool: ASAR_TOOL, target, status: "error", stateText: errorMessage(error), detail: target, sites: [] };
  }
}

function showStates(states: ToolState[]): void {
  states.forEach((state, index) => {
    const text = stateColor(state.stateText)(state.stateText);
    console.log(`${index + 1}. ${state.tool.label}: ${state.target} — ${text}`);
  });
}

async function patchTool(state: ToolState, prompter: Prompter): Promise<void> {
  const { tool } = state;
  const target = state.target;
  if (tool.id === "asar") {
    await patchAsarTool(state, prompter);
    return;
  }
  const changed = state.sites.length > 0;
  if (changed) {
    // WSL-share targets live inside the Linux distribution: the Windows app
    // does not lock them and the atomic rename is safe while the server
    // runs, so no stop is required.
    if (tool.needsAppStop && !isWslTarget(target) && appRunning(target)) {
      await stopApp(target, (question, defaultValue) => prompter.confirm(question, defaultValue));
    }
    const backup = backupTarget(target);
    console.log(`Backed up to ${backup}`);
    const result = applySites(target, state.sites);
    for (const change of result.changes) {
      console.log(`Patched 0x${change.offset.toString(16)}: ${change.original} -> ${change.replacement}`);
    }
  } else {
    console.log(`${target}: already patched`);
  }
  const recheck = inspectTool(tool, target);
  if (recheck.status === "error") {
    throw new Error(`Patch verification failed: ${recheck.stateText}`);
  }
  if (tool.id === "gui") {
    signGui(target);
    if (changed) {
      // Ad-hoc re-signing changes the identity macOS TCC keys permissions
      // to; reset stale entries so the next launch re-asks cleanly.
      resetTcc(target);
      // The ad-hoc signature is no longer notarized; drop the quarantine flag
      // so Gatekeeper does not block the next launch with a malware warning.
      clearQuarantine(target);
      // On WSL a language server that survived the stop still runs the old
      // code; offer to restart it so the hub respawns the patched binary.
      await respawnGui(target, (question, defaultValue) => prompter.confirm(question, defaultValue));
    }
  } else {
    signBinary(target);
  }
  console.log(`${tool.label} ready.`);
  if (tool.id === "gui") {
    const launcher = guiLauncher(target);
    if (launcher !== null && (await prompter.confirm("Launch Antigravity?", true))) {
      run(launcher.command, { cwd: launcher.cwd, detach: true });
    }
  }
}

// The app.asar fixes: rebuild the archive image with the patched dist/wsl.js
// and dist/utils.js plus the new dist/customFonts.js module, and replace the
// file atomically. On macOS the containing app bundle is re-signed and its
// TCC/quarantine state is reset after a changed write; Windows and Linux need
// no bundle signing. When dist/wsl.js or dist/utils.js is unpacked, the same
// fixes apply to the on-disk files in <app.asar>.unpacked/ instead.
export async function patchAsarTool(state: ToolState, prompter: Prompter): Promise<void> {
  const target = state.target;
  let changed = false;
  if (state.sites.length > 0) {
    if (appRunning(target)) {
      await stopApp(target, (question, defaultValue) => prompter.confirm(question, defaultValue));
    }
    const data = fs.readFileSync(target);
    const wslInspection = inspectWslFix(data);
    const fontsInspection = inspectFonts(data);
    if (wslInspection.state === "upstream-changed" || wslInspection.state === "ambiguous") {
      throw new Error(`WSL ${wslInspection.state}: ${wslInspection.detail}`);
    }
    if (fontsInspection.state === "upstream-changed" || fontsInspection.state === "ambiguous" || fontsInspection.state === "no-utils-js") {
      throw new Error(`fonts ${fontsInspection.state}: ${fontsInspection.detail}`);
    }

    let packedOut: Buffer | null = null;
    const packedChanges: Array<{ note: string; before: number; after: number }> = [];
    if (wslInspection.state === "original") {
      const result = applyWslFix(data);
      packedOut = result.out;
      packedChanges.push(...result.changes);
    }
    if (fontsInspection.state === "original" || fontsInspection.state === "patched") {
      const result = applyFonts(packedOut ?? data, target);
      packedOut = result.out;
      packedChanges.push(...result.changes);
    }
    if (packedChanges.length > 0 && packedOut !== null) {
      changed = true;
      const backup = backupTarget(target);
      console.log(`Backed up to ${backup}`);
      writeAtomic(target, packedOut);
      if (!fs.readFileSync(target).equals(packedOut)) throw new Error(`Patch verification failed: ${target}`);
      for (const change of packedChanges) {
        console.log(`Patched ${change.note} (${change.before} -> ${change.after} bytes)`);
      }
    }

    const reportUnpacked = (
      result: { file: string; backup?: string; asarBackup?: string; changes: Array<{ note: string; before: number; after: number }> } | null,
      missingFile: string,
    ): boolean => {
      if (result === null) {
        throw new Error(`${missingFile} not found in ${path.basename(target)}.unpacked — restore the unpacked directory from the app install, then re-run`);
      }
      if (result.changes.length === 0) {
        console.log(`${result.file}: already patched`);
        return false;
      }
      if (result.backup !== undefined) console.log(`Backed up to ${result.backup}`);
      if (result.asarBackup !== undefined && result.asarBackup !== result.backup) console.log(`Backed up to ${result.asarBackup}`);
      for (const change of result.changes) {
        console.log(`Patched ${change.note} (${change.before} -> ${change.after} bytes)`);
      }
      return true;
    };
    let unpackedError: unknown;
    const runUnpacked = (apply: () => ReturnType<typeof applyWslFixToUnpacked>, missingFile: string): boolean => {
      try {
        return reportUnpacked(apply(), missingFile);
      } catch (error) {
        unpackedError ??= error;
        return false;
      }
    };
    const wslUnpackedChanged = wslInspection.state === "unpacked"
      ? runUnpacked(() => applyWslFixToUnpacked(target), ASAR_WSL_FILE)
      : false;
    const fontsUnpackedChanged = fontsInspection.state === "unpacked"
      ? runUnpacked(() => applyFontsToUnpacked(target), ASAR_FONTS_FILE)
      : false;
    changed = changed || wslUnpackedChanged || fontsUnpackedChanged;
    const recheck = inspectAsarTarget(target);
    if (unpackedError !== undefined) throw unpackedError;
    if (recheck.status !== "patched") throw new Error(`Patch verification failed: ${recheck.stateText}`);
    if (changed) {
      // Re-sign the bundle after changing a resource, then preserve the same
      // TCC and Gatekeeper behavior as the language-server patch flow.
      signAsar(target);
      resetTcc(target);
      clearQuarantine(target);
    }
  } else {
    console.log(`${target}: already patched`);
  }
  console.log(`${ASAR_TOOL.label} ready.`);
  const launcher = guiLauncher(target);
  if (launcher !== null && (await prompter.confirm("Launch Antigravity?", true))) {
    run(launcher.command, { cwd: launcher.cwd, detach: true });
  }
}

const prompter = new Prompter();

// Runs collect-logs.sh from the repository (it ships next to this file, so
// this also works through `bunx github:...`). Diagnostics only; no patching.
function collectLogs(): number {
  const script = path.join(import.meta.dir, "collect-logs.sh");
  if (!fs.existsSync(script)) {
    console.error(`error: diagnostics script not found: ${script}`);
    return 1;
  }
  const result = spawnSync("bash", [script], { stdio: "inherit" });
  if (result.error) {
    console.error(`error: ${errorMessage(result.error)}`);
    return 1;
  }
  return result.status ?? 1;
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      options: {
        help: { type: "boolean", short: "h" },
        check: { type: "boolean" },
        // Bun's parseArgs does not dash-case option names (unlike Node), so
        // the key must literally be "collect-logs".
        "collect-logs": { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        target: { type: "string" },
      },
    });
  } catch (error) {
    console.error(`error: ${errorMessage(error)}\n\n${USAGE}`);
    return 2;
  }
  const values = parsed.values;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (values["collect-logs"]) {
    return collectLogs();
  }
  prompter.assumeYes = Boolean(values.yes);

  let targets: { cli: string[]; gui: string[]; asar: string[] };
  if (values.target !== undefined) {
    const toolId = inferTool(values.target);
    if (toolId === null) {
      console.error(
        `error: cannot tell whether '${values.target}' is a CLI, GUI or app.asar target ` +
          `(name contains neither 'agy', 'language_server' nor 'app.asar')`,
      );
      return 2;
    }
    if (!fs.existsSync(values.target)) {
      console.error(`error: target is not a file: ${values.target}`);
      return 1;
    }
    targets = {
      cli: toolId === "cli" ? [values.target] : [],
      gui: toolId === "gui" ? [values.target] : [],
      asar: toolId === "asar" ? [values.target] : [],
    };
  } else {
    targets = discover();
  }

  const states: ToolState[] = [];
  const explicitTarget = values.target !== undefined;
  for (const tool of [CLI_TOOL, GUI_TOOL, ASAR_TOOL]) {
    // Discovery offers a tool only on its supported host platforms; an
    // explicit --target bypasses the filter.
    if (!explicitTarget && !toolOfferedOnPlatform(tool, process.platform)) {
      continue;
    }
    for (const target of targets[tool.id]) {
      states.push(tool.id === "asar" ? inspectAsarTarget(target) : inspectTool(tool, target));
    }
  }
  const available = states.filter(isAvailable);

  console.log("agy-patches\n");
  if (values.check) {
    showStates(states);
    return available.length > 0 ? 0 : 1;
  }
  if (available.length === 0) {
    showStates(states);
    console.error("\nNo compatible installed targets found.");
    return 1;
  }

  // With -y every target that still needs work is patched, matching the
  // interactive default: already-patched targets stay out so a repeated run
  // does not re-sign and re-reset TCC for nothing.
  const selected = prompter.assumeYes
    ? states.map((state, index) => (isAvailable(state) && needsPatching(state.status) ? index : -1)).filter((index) => index >= 0)
    : await prompter.selectTools(
        "What to patch:",
        states.map((state) => ({
          label: state.tool.label,
          // The detail already carries the target for error states; printing
          // "target · target" would just duplicate it.
          detail: state.detail === state.target ? state.target : `${state.target} · ${state.detail}`,
          state: state.stateText,
          selectable: isAvailable(state),
          checked: needsPatching(state.status),
        })),
      );
  if (selected === null) {
    return 0;
  }
  if (selected.length === 0) {
    console.log("Nothing selected.");
    return 0;
  }

  let failures = 0;
  for (const index of selected) {
    const state = states[index]!;
    console.log();
    try {
      await patchTool(state, prompter);
    } catch (error) {
      if (error instanceof Cancelled) {
        throw error;
      }
      failures++;
      console.error(color.red(`error: ${state.tool.label}: ${errorMessage(error)}`));
    }
  }
  console.log();
  if (failures > 0) {
    console.error(`${failures} of ${selected.length} target(s) failed.`);
    return 1;
  }
  console.log("Done.");
  return 0;
}

if (import.meta.main) {
  process.on("SIGINT", () => {
    console.error("\nAborted.");
    process.exit(130);
  });
  main()
    .then((code) => {
      prompter.close();
      process.exit(code);
    })
    .catch((error: unknown) => {
      prompter.close();
      if (error instanceof Cancelled) {
        console.error("\nAborted.");
        process.exit(130);
      }
      console.error(`\nerror: ${errorMessage(error)}`);
      process.exit(1);
    });
}