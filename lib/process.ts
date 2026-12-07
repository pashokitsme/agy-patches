// Stopping the running Antigravity app before patching its binary.
//
// macOS: graceful quit via osascript, then wait for the process to exit.
// Windows: taskkill /F /IM for both Antigravity.exe and language_server.exe
// (the language server is a child of the hub), then wait.
// Linux: TERM to processes whose argv[0] is the target (matched through
// /proc, so the patcher's own command line cannot trigger a false positive),
// KILL as a fallback. On Linux the patch is an atomic rename, which is safe
// while the binary runs (no ETXTBSY, no file locks), so stopping is best
// effort; under WSL the Windows hub may respawn the language server at any
// moment.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { run } from "./sign.ts";

// True when running inside WSL (the Windows app owns the GUI; the language
// server runs in the WSL distribution).
export function isWsl(): boolean {
  if (process.env.WSLENV !== undefined) {
    return true;
  }
  try {
    return /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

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

function realPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

// PIDs of processes whose argv[0] is the target binary. Matching argv[0]
// through /proc (instead of `pgrep -f` over the whole command line) avoids
// false positives from the patcher's own command line, which contains the
// target path when invoked with --target — a plain pkill -f would then kill
// the patcher's own shell.
function serverPids(target: string): number[] {
  const real = realPath(target);
  const pids: number[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return pids;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    let argv0: string | undefined;
    try {
      const cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, "latin1");
      argv0 = cmdline.split("\0").find((arg) => arg.length > 0);
    } catch {
      continue; // vanished or unreadable
    }
    if (argv0 === undefined) {
      continue;
    }
    if (argv0 === target || argv0 === real || realPath(argv0) === real) {
      pids.push(Number(entry));
    }
  }
  return pids;
}

function signalServers(target: string, signal: string): void {
  const pids = serverPids(target);
  if (pids.length > 0) {
    spawnSync("kill", [signal, ...pids.map(String)], { stdio: "ignore" });
  }
}

// Windows-side interop executables, when running under WSL with /mnt/c mounted.
function windowsInteropExe(name: string): string | null {
  const candidate = `/mnt/c/Windows/System32/${name}`;
  return fs.existsSync(candidate) ? candidate : null;
}

function windowsAntigravityRunning(): boolean {
  const tasklist = windowsInteropExe("tasklist.exe");
  if (tasklist === null) {
    return false;
  }
  const result = spawnSync(tasklist, ["/FI", "IMAGENAME eq Antigravity.exe", "/NH"], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  return (result.stdout?.toString() ?? "").toLowerCase().includes("antigravity.exe");
}

export function appRunning(target: string): boolean {
  switch (process.platform) {
    case "darwin":
      return pgrepRunning("Antigravity", true) || pgrepRunning(target, false);
    case "win32":
      return tasklistRunning("Antigravity.exe") || tasklistRunning("language_server.exe");
    default: {
      if (serverPids(target).length > 0) {
        return true;
      }
      // An app.asar under /mnt/c is held open by the Windows-side Antigravity
      // app, which is invisible in /proc; ask tasklist through interop.
      return path.basename(target).toLowerCase() === "app.asar" && windowsAntigravityRunning();
    }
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
      // Best effort: ask processes running the target binary to terminate.
      // Under WSL the Windows hub may respawn the server, and on Linux the
      // atomic rename is safe while the binary runs, so a process that will
      // not exit is not fatal — the orchestrator offers a respawn after.
      // An app.asar under /mnt/c is held by the Windows-side app; kill that
      // through interop as well.
      if (path.basename(target).toLowerCase() === "app.asar") {
        const taskkill = windowsInteropExe("taskkill.exe");
        if (taskkill !== null) {
          for (const image of ["Antigravity.exe", "language_server.exe"]) {
            spawnSync(taskkill, ["/F", "/IM", image], { stdio: "ignore" });
          }
        }
      }
      signalServers(target, "-TERM");
      const exited = await waitFor(() => appRunning(target), 10_000);
      if (!exited) {
        signalServers(target, "-KILL");
        await waitFor(() => appRunning(target), 5_000);
      }
    }
  }
}

// After patching on Linux/WSL: a language server that survived the stop (or
// was respawned by the Windows hub) still runs the old code until it restarts.
// Offer to terminate it so the hub respawns it from the patched file.
export async function respawnGui(
  target: string,
  confirm: (question: string, defaultValue?: boolean) => Promise<boolean>,
): Promise<void> {
  if (process.platform !== "linux" || !appRunning(target)) {
    return;
  }
  if (!(await confirm("Restart the language server to load the patched binary?", true))) {
    return;
  }
  signalServers(target, "-TERM");
}

// Platform-specific way to relaunch the app after patching, derived from the
// patched language server path. Null when there is no sensible launcher.
export interface GuiLaunch {
  command: readonly string[];
  // Working directory for the command, when inheriting the caller's directory
  // confuses the spawned program (cmd.exe rejects WSL UNC paths).
  cwd?: string;
}

export function guiLauncher(target: string): GuiLaunch | null {
  switch (process.platform) {
    case "darwin":
      return { command: ["open", "-a", "Antigravity"] };
    case "win32": {
      // <app>\resources\bin\language_server*.exe or <app>\resources\app.asar
      // -> <app>\Antigravity.exe
      const up = path.basename(target).toLowerCase() === "app.asar" ? ".." : path.join("..", "..");
      const appDir = path.resolve(path.dirname(target), up);
      const exe = path.join(appDir, "Antigravity.exe");
      return fs.existsSync(exe) ? { command: [exe] } : null;
    }
    default: {
      // WSL: the Antigravity app itself runs on the Windows host; relaunch
      // it through Windows interop so it respawns the patched WSL server.
      if (!isWsl()) {
        return null;
      }
      const exe = windowsAntigravityExe();
      if (exe === null) {
        return null;
      }
      const cmd = "/mnt/c/Windows/System32/cmd.exe";
      if (!fs.existsSync(cmd)) {
        return null;
      }
      const winExe = toWindowsPath(exe);
      // Start cmd.exe with the target drive as its working directory:
      // inheriting the WSL UNC path makes cmd.exe warn "UNC paths are not
      // supported". The cwd must be the Linux mount path (/mnt/c); the WSL
      // interop layer translates it back to C:\ for the Windows side.
      const mount = /^\/mnt\/[a-z]/.exec(exe)?.[0] ?? "/mnt/c";
      return { command: [cmd, "/c", "start", "", winExe], cwd: mount };
    }
  }
}

// Converts a WSL mount path (/mnt/c/Users/...) to the Windows path
// (C:\Users\...) that cmd.exe understands.
function toWindowsPath(mounted: string): string {
  const match = /^\/mnt\/([a-z])\/(.*)$/.exec(mounted);
  if (match !== null) {
    return `${match[1]!.toUpperCase()}:\\${match[2]!.replaceAll("/", "\\")}`;
  }
  return mounted.replaceAll("/", "\\");
}

// Locates the Windows Antigravity.exe as visible from WSL (/mnt/c/...),
// preferring the current Windows user's install locations.
function windowsAntigravityExe(): string | null {
  const usersDir = "/mnt/c/Users";
  const user = process.env.USER ?? "";
  let userDirs: string[] = [];
  try {
    if (user.length > 0 && fs.statSync(path.join(usersDir, user)).isDirectory()) {
      userDirs = [user];
    } else {
      userDirs = fs
        .readdirSync(usersDir, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            !["Public", "Default", "Default User", "All Users"].includes(entry.name),
        )
        .map((entry) => entry.name);
    }
  } catch {
    return null;
  }
  const candidates: string[] = [];
  for (const dir of userDirs) {
    const home = path.join(usersDir, dir);
    candidates.push(
      path.join(home, "scoop", "apps", "antigravity", "current", "Antigravity.exe"),
      path.join(home, "AppData", "Local", "Programs", "Antigravity", "Antigravity.exe"),
    );
  }
  candidates.push(
    "/mnt/c/Program Files/Antigravity/Antigravity.exe",
    "/mnt/c/Program Files (x86)/Antigravity/Antigravity.exe",
  );
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // keep looking
    }
  }
  return null;
}