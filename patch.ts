#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import {
  applyPatch as cliApplyPatch,
  DEFAULT_TARGET as cliDefaultTarget,
  getState as cliGetState,
} from "./cli/patch.ts";
import {
  applyPatch as guiApplyPatch,
  DEFAULT_TARGET as guiDefaultTarget,
  getState as guiGetState,
} from "./gui/patch.ts";
import { errorMessage, type PatchState } from "./lib/arm64.ts";

interface Tool {
  name: "cli" | "gui";
  target: string;
  getState: (target: string) => PatchState;
  applyPatch: (target: string) => [number, Buffer, Buffer];
}

const CLI: Tool = { name: "cli", target: cliDefaultTarget, getState: cliGetState, applyPatch: cliApplyPatch };
const GUI: Tool = { name: "gui", target: guiDefaultTarget, getState: guiGetState, applyPatch: guiApplyPatch };
const BACKUPS = path.join(os.homedir(), ".agy-patches", "backups");
const PROG = path.basename(process.argv[1] ?? "patch");
const USAGE = `Usage: ${PROG} [options]

Patch agy and Antigravity binaries for macOS arm64.

Options:
  -h, --help   show this help
      --check  report state only, change nothing
  -y, --yes    assume defaults for all prompts`;

const LABELS: Record<string, string> = {
  original: "original, ready to patch",
  patched: "already patched, ready to re-sign",
  "not found": "not found",
};

class Cancelled extends Error {}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let assumeYes = false;

async function ask(text: string): Promise<string | null> {
  return new Promise((resolve) => {
    const onClose = () => resolve(null);
    rl.once("close", onClose);
    rl.question(text).then(
      (answer) => {
        rl.removeListener("close", onClose);
        resolve(answer);
      },
      () => resolve(null),
    );
  });
}

async function confirm(question: string, defaultValue = true): Promise<boolean> {
  if (assumeYes) {
    return defaultValue;
  }
  const suffix = defaultValue ? "[Y/n]" : "[y/N]";
  const answer = (await ask(`${question} ${suffix} `))?.trim().toLowerCase();
  if (answer === null) {
    throw new Cancelled();
  }
  if (!answer) {
    return defaultValue;
  }
  return ["y", "yes", "д", "да"].includes(answer);
}

// Matches Python's shlex.join quoting: quote everything outside [\w@%+=:,./-].
const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,.\/-]+$/;

function shlexJoin(parts: string[]): string {
  return parts.map((part) => (SHELL_SAFE.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`)).join(" ");
}

function run(command: string[]): void {
  console.log(`+ ${shlexJoin(command)}`);
  const result = spawnSync(command[0]!, command.slice(1), { stdio: "inherit" });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = result.status === null ? `signal ${result.signal}` : `exit status ${result.status}`;
    throw new Error(`Command '${shlexJoin(command)}' returned non-zero ${detail}.`);
  }
}

function targetState(tool: Tool): string {
  if (!fs.existsSync(tool.target)) {
    return "not found";
  }
  try {
    return tool.getState(tool.target);
  } catch (error) {
    return errorMessage(error);
  }
}

function showStates(): Record<"cli" | "gui", string> {
  const states = { cli: targetState(CLI), gui: targetState(GUI) };
  console.log(`1. CLI: ${CLI.target} — ${LABELS[states.cli] ?? states.cli}`);
  console.log(`2. GUI: ${GUI.target} — ${LABELS[states.gui] ?? states.gui}`);
  return states;
}

function backupOriginal(tool: Tool): void {
  const target = tool.target;
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const backup = path.join(BACKUPS, path.basename(target), `${stamp}-${process.hrtime.bigint()}.original`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.copyFileSync(target, backup);
  const source = fs.statSync(target);
  fs.chmodSync(backup, source.mode);
  fs.utimesSync(backup, source.atime, source.mtime);
  if (!fs.readFileSync(target).equals(fs.readFileSync(backup))) {
    throw new Error(`Backup verification failed: ${backup}`);
  }
  console.log(`Backed up to ${backup}`);
}

function ensurePatched(tool: Tool): void {
  const state = tool.getState(tool.target);
  if (state === "patched") {
    console.log(`${tool.target}: already patched`);
    return;
  }
  backupOriginal(tool);
  tool.applyPatch(tool.target);
  if (tool.getState(tool.target) !== "patched") {
    throw new Error(`Patch verification failed: ${tool.target}`);
  }
  console.log(`${tool.target}: patched`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function antigravityRunning(): boolean {
  const commands = [
    ["pgrep", "-x", "Antigravity"],
    ["pgrep", "-f", escapeRegExp(GUI.target)],
  ];
  return commands.some((command) => spawnSync(command[0]!, command.slice(1), { stdio: "ignore" }).status === 0);
}

async function stopAntigravity(): Promise<void> {
  if (!antigravityRunning()) {
    return;
  }
  if (!(await confirm("Antigravity is running. Quit it before patching?"))) {
    throw new Error("GUI not patched: Antigravity is still running");
  }
  run(["osascript", "-e", 'tell application "Antigravity" to quit']);
  const deadline = performance.now() + 20_000;
  while (antigravityRunning()) {
    if (performance.now() >= deadline) {
      throw new Error("Antigravity did not quit within 20 seconds; GUI not patched");
    }
    await Bun.sleep(500);
  }
}

async function patchCli(): Promise<void> {
  ensurePatched(CLI);
  run(["codesign", "--force", "--sign", "-", CLI.target]);
  run(["codesign", "--verify", "--strict", CLI.target]);
  console.log("CLI ready.");
}

async function patchGui(): Promise<void> {
  await stopAntigravity();
  ensurePatched(GUI);
  const app = "/Applications/Antigravity.app";
  run(["codesign", "--force", "--sign", "-", "--preserve-metadata=entitlements", GUI.target]);
  run(["codesign", "--force", "--deep", "--sign", "-", "--preserve-metadata=entitlements", app]);
  run(["codesign", "--verify", "--deep", "--strict", app]);
  console.log("GUI ready.");
  if (await confirm("Launch Antigravity?")) {
    run(["open", "-a", "Antigravity"]);
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  if (args.includes("--yes") || args.includes("-y")) {
    assumeYes = true;
  }
  const rest = args.filter((arg) => arg !== "--yes" && arg !== "-y");
  if (rest.length === 1 && rest[0] === "--check") {
    console.log("agy-patches\n");
    const states = showStates();
    const available = [CLI, GUI].some((tool) => states[tool.name] === "original" || states[tool.name] === "patched");
    return available ? 0 : 1;
  }
  if (rest.length > 0) {
    console.error(`error: unexpected argument '${rest[0]}'\n\n${USAGE}`);
    return 2;
  }

  console.log("agy-patches\n");
  const states = showStates();
  const available = [CLI, GUI].filter((tool) => states[tool.name] === "original" || states[tool.name] === "patched");
  if (available.length === 0) {
    console.error("\nNo compatible installed binaries found.");
    return 1;
  }

  const answer = assumeYes ? "" : await ask("\nWhat to patch: 1) CLI, 2) GUI, 3) both, q) quit (Enter — all available): ");
  if (answer === null) {
    throw new Cancelled();
  }
  const choice = answer.trim().toLowerCase();
  if (choice === "q") {
    return 0;
  }
  let selected: Tool[];
  if (!choice) {
    selected = available;
  } else if (choice === "3" && available.length === 2) {
    selected = [CLI, GUI];
  } else if (choice === "1" && available.includes(CLI)) {
    selected = [CLI];
  } else if (choice === "2" && available.includes(GUI)) {
    selected = [GUI];
  } else {
    console.error("error: that option is not available.");
    return 1;
  }

  for (const tool of selected) {
    console.log();
    if (tool === CLI) {
      await patchCli();
    } else {
      await patchGui();
    }
  }
  console.log("\nDone.");
  return 0;
}

if (import.meta.main) {
  process.on("SIGINT", () => {
    console.error("\nAborted.");
    process.exit(130);
  });
  main()
    .then((code) => {
      rl.close();
      process.exit(code);
    })
    .catch((error: unknown) => {
      rl.close();
      if (error instanceof Cancelled) {
        console.error("\nAborted.");
        process.exit(130);
      }
      console.error(`\nerror: ${errorMessage(error)}`);
      process.exit(1);
    });
}
