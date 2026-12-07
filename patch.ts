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
import { applySites, backupTarget, type SiteWrite } from "./lib/atomic.ts";
import { detect } from "./lib/container.ts";
import { discover, inferTool } from "./lib/discover.ts";
import { parsePclntab } from "./lib/pclntab.ts";
import { locate } from "./lib/pattern.ts";
import { appRunning, guiLauncher, isWslTarget, respawnGui, stopApp } from "./lib/process.ts";
import { resetTcc, run, signBinary, signGui } from "./lib/sign.ts";
import type { ToolDefinition } from "./lib/tool.ts";
import { Cancelled, Prompter, color, stateColor } from "./lib/tui.ts";

const PROG = path.basename(process.argv[1] ?? "patch");
const USAGE = `Usage: ${PROG} [options]

Patch agy (CLI) and Antigravity (GUI) eligibility gates on macOS, Linux,
and Windows. The binary format and architecture are detected from the file
header; installed targets are found automatically.

Options:
  -h, --help          show this help
      --check         report state only, change nothing
      --collect-logs  collect diagnostics (app logs and environment; on
                      macOS also signature and TCC state) into an archive
                      on the Desktop; requires bash
  -y, --yes           assume defaults for all prompts
      --target PATH   patch this binary instead of discovered targets`;

type Status = "original" | "patched" | "pending" | "missing" | "error";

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

function showStates(states: ToolState[]): void {
  states.forEach((state, index) => {
    const text = stateColor(state.stateText)(state.stateText);
    console.log(`${index + 1}. ${state.tool.label}: ${state.target} — ${text}`);
  });
}

async function patchTool(state: ToolState, prompter: Prompter): Promise<void> {
  const { tool } = state;
  const target = state.target;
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
      run(launcher.command, launcher.cwd !== undefined ? { cwd: launcher.cwd } : {});
    }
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

  let targets: { cli: string[]; gui: string[] };
  if (values.target !== undefined) {
    const toolId = inferTool(values.target);
    if (toolId === null) {
      console.error(
        `error: cannot tell whether '${values.target}' is a CLI or GUI binary ` +
          `(name contains neither 'agy' nor 'language_server')`,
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
    };
  } else {
    targets = discover();
  }

  const states: ToolState[] = [];
  for (const tool of [CLI_TOOL, GUI_TOOL]) {
    for (const target of targets[tool.id]) {
      states.push(inspectTool(tool, target));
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
    console.error("\nNo compatible installed binaries found.");
    return 1;
  }

  const selected = prompter.assumeYes
    ? states.map((state, index) => (isAvailable(state) ? index : -1)).filter((index) => index >= 0)
    : await prompter.selectTools(
        "What to patch:",
        states.map((state) => ({
          label: state.tool.label,
          detail: `${state.target} · ${state.detail}`,
          state: state.stateText,
          selectable: isAvailable(state),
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