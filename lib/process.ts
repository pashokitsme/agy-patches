// Stopping the running Antigravity app before patching its binary.
//
// macOS: graceful quit via osascript, then wait for the process to exit.
// Windows: taskkill /F /IM for both Antigravity.exe and language_server.exe
// (the language server is a child of the hub), then wait.
// Linux: TERM to processes matching the target path, KILL as a fallback.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { run } from "./sign.ts";

function spawnStatus(command: readonly string[]): number | null {
  return spawnSync(command[0]!, command.slice(1), { stdio: "ignore" }).status;
}

function pgrepRunning(pattern: string, exact: boolean): boolean {
  const args = exact ? ["-x", pattern] : ["-f", pattern];
  return spawnStatus(["pgrep", ...args]) === 0;
}

function tasklistRunning(imageName: string): boolean {
  const result = spawnSync("tasklist", ["/FI", `IMAGENAME eq ${imageName}`, "/NH"], {
    stdio: ["ignore", "pipe", "ignore"],
    shell: true,
  });
  const output = result.stdout?.toString() ?? "";
  return output.toLowerCase().includes(imageName.toLowerCase());
}

export function appRunning(target: string): boolean {
  switch (process.platform) {
    case "darwin":
      return pgrepRunning("Antigravity", true) || pgrepRunning(target, false);
    case "win32":
      return tasklistRunning("Antigravity.exe") || tasklistRunning("language_server.exe");
    default:
      return pgrepRunning(target, false);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number, intervalMs = 500): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (predicate()) {
    if (performance.now() >= deadline) {
      return false;
    }
    await Bun.sleep(intervalMs);
  }
  return true;
}

export async function stopApp(
  target: string,
  confirm: (question: string, defaultValue?: boolean) => Promise<boolean>,
): Promise<void> {
  if (!appRunning(target)) {
    return;
  }
  if (!(await confirm("Antigravity is running. Quit it before patching?"))) {
    throw new Error("GUI not patched: Antigravity is still running");
  }
  switch (process.platform) {
    case "darwin": {
      run(["osascript", "-e", 'tell application "Antigravity" to quit']);
      const exited = await waitFor(() => appRunning(target), 20_000);
      if (!exited) {
        throw new Error("Antigravity did not quit within 20 seconds; GUI not patched");
      }
      return;
    }
    case "win32": {
      for (const image of ["Antigravity.exe", "language_server.exe"]) {
        spawnSync("taskkill", ["/F", "/IM", image], { stdio: "ignore", shell: true });
      }
      const exited = await waitFor(() => appRunning(target), 20_000);
      if (!exited) {
        throw new Error("Antigravity did not quit within 20 seconds; GUI not patched");
      }
      return;
    }
    default: {
      // Best effort: ask processes matching the binary path to terminate.
      spawnSync("pkill", ["-TERM", "-f", target], { stdio: "ignore" });
      const exited = await waitFor(() => appRunning(target), 10_000);
      if (!exited) {
        spawnSync("pkill", ["-KILL", "-f", target], { stdio: "ignore" });
        const forceExited = await waitFor(() => appRunning(target), 5_000);
        if (!forceExited) {
          throw new Error("Antigravity did not quit within 15 seconds; GUI not patched");
        }
      }
    }
  }
}

// Platform-specific way to relaunch the app after patching, derived from the
// patched language server path. Null when there is no sensible launcher.
export function guiLauncher(target: string): string[] | null {
  switch (process.platform) {
    case "darwin":
      return ["open", "-a", "Antigravity"];
    case "win32": {
      // <app>\resources\bin\language_server*.exe -> <app>\Antigravity.exe
      const appDir = path.resolve(path.dirname(target), "..", "..");
      const exe = path.join(appDir, "Antigravity.exe");
      return fs.existsSync(exe) ? [exe] : null;
    }
    default:
      return null;
  }
}