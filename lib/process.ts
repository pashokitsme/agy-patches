// Stopping the running Antigravity app before patching its binary.
//
// macOS: target-specific. A target inside an Antigravity.app bundle is
// matched by its bundle root in the full `ps` command lines, so side-by-side
// installs ("Antigravity.app" next to "Antigravity 2.app") do not interfere;
// quit and relaunch address that bundle directly. The patcher's own process
// and its parent are excluded so a --target argument cannot self-match;
// other targets are matched by their path. Graceful quit via osascript,
// then wait for the process to exit.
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

// The bundle root of a target that lives inside an Antigravity.app bundle:
// "<...>.app/Contents/Resources/bin/<name>" (or the lowercase "resources"
// variant) -> "<...>.app". The match is greedy, so a nested bundle resolves
// to its innermost ".app". Null for any other path (CLI binaries, app.asar).
export function darwinBundleRoot(target: string): string | null {
  const match = /^(.*)\.app\/Contents\/(?:Resources|resources)\/bin\/[^/]+$/.exec(target);
  return match === null ? null : `${match[1]}.app`;
}

export interface DarwinProcess {
  pid: number;
  // The full command line as ps prints it, unquoted, so paths with spaces
  // stay intact for substring matching.
  args: string;
}

// Parses `ps -axww -o pid= -o command=` output: "<pid> <command line>" per
// line. Blank and malformed lines are skipped; the excluded pids (the
// patcher and its parent, whose command lines may carry a --target argument)
// are dropped so the patcher cannot match itself.
export function parsePsOutput(stdout: string, excludePids: readonly number[]): DarwinProcess[] {
  const excluded = new Set(excludePids);
  const procs: DarwinProcess[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\S.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    const pid = Number(match[1]);
    if (excluded.has(pid)) {
      continue;
    }
    procs.push({ pid, args: match[2]! });
  }
  return procs;
}

// Full command lines of every process on the host, excluding the patcher
// itself and its parent.
function darwinProcesses(): DarwinProcess[] {
  const result = spawnSync("ps", ["-axww", "-o", "pid=", "-o", "command="], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0 || result.stdout === null) {
    return [];
  }
  return parsePsOutput(result.stdout.toString("utf8"), [process.pid, process.ppid]);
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

// True for paths on the Windows-side WSL share (\\wsl.localhost\..., \\wsl$\...):
// the Windows app does not lock those files and the write happens inside the
// Linux distribution, so no stop is required before patching them.
export function isWslTarget(target: string): boolean {
  return /^\\\\wsl(\.localhost|\$)[\\/]/.test(target);
}

// PIDs of processes running the target binary. Matching happens through
// /proc (argv[0] plus the /proc/<pid>/exe link) instead of `pgrep -f` over
// the whole command line, so the patcher's own command line — which contains
// the target path when invoked with --target — cannot match itself. The exe
// link catches servers started with a relative or rewritten argv[0]; the
// " (deleted)" suffix appears when an atomic rename replaced the file.
function matchesTarget(candidate: string, target: string, real: string): boolean {
  if (candidate === target || candidate === real) {
    return true;
  }
  // Cheap guard: only resolve candidates with the same basename, so a busy
  // host does not trigger a realpath per process per poll.
  if (path.basename(candidate) !== path.basename(real)) {
    return false;
  }
  return realPath(candidate) === real;
}

function processMatchesTarget(pid: string, target: string, real: string): boolean {
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const argv0 = cmdline.split("\0").find((arg) => arg.length > 0);
    if (argv0 !== undefined && matchesTarget(argv0, target, real)) {
      return true;
    }
  } catch {
    // vanished or unreadable; fall through to the exe check
  }
  try {
    const exe = fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
    return matchesTarget(exe, target, real);
  } catch {
    return false;
  }
}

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
    if (processMatchesTarget(entry, target, real)) {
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
    case "darwin": {
      const procs = darwinProcesses();
      const root = darwinBundleRoot(target);
      if (root !== null) {
        return procs.some((proc) => proc.args.includes(root));
      }
      const real = realPath(target);
      return procs.some((proc) => proc.args.includes(target) || proc.args.includes(real));
    }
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
      const root = darwinBundleRoot(target);
      const script = root === null ? 'tell application "Antigravity" to quit' : `tell application "${root}" to quit`;
      run(["osascript", "-e", script]);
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
      // The atomic rename is safe while the binary runs (no ETXTBSY), and
      // under WSL the Windows hub respawns the server immediately, so a
      // process that will not exit is not fatal — waiting long only burns
      // time; the orchestrator offers a respawn after.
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
      const exited = await waitFor(() => appRunning(target), isWsl() ? 3_000 : 10_000);
      if (!exited && !isWsl()) {
        signalServers(target, "-KILL");
        await waitFor(() => appRunning(target), 5_000);
      }
    }
  }
}

// After patching on WSL the Windows hub owns the language server: a server
// that survived the stop (or was respawned) still runs the old code until it
// restarts, so offer to terminate it and let the hub respawn the patched
// binary. On native Linux there is no hub to respawn it; a surviving server
// simply needs a manual restart, which is reported instead of prompted.
export async function respawnGui(
  target: string,
  confirm: (question: string, defaultValue?: boolean) => Promise<boolean>,
): Promise<void> {
  if (process.platform !== "linux" || !appRunning(target)) {
    return;
  }
  if (isWsl()) {
    if (await confirm("Restart the language server to load the patched binary?", true)) {
      signalServers(target, "-TERM");
    }
    return;
  }
  console.log("note: a language server is still running; restart it to load the patched binary");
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
    case "darwin": {
      const root = darwinBundleRoot(target);
      return root === null ? { command: ["open", "-a", "Antigravity"] } : { command: ["open", root] };
    }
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
      // The exe must live on a Windows mount; without a /mnt/<letter> prefix
      // no Windows path (and no working directory) can be derived.
      const mount = /^\/mnt\/[a-z]/.exec(exe)?.[0];
      if (mount === undefined) {
        return null;
      }
      const winExe = toWindowsPath(exe);
      // Start cmd.exe with the target drive as its working directory:
      // inheriting the WSL UNC path makes cmd.exe warn "UNC paths are not
      // supported". The cwd must be the Linux mount path (/mnt/c); the WSL
      // interop layer translates it back to C:\ for the Windows side. The
      // exe path is quoted for `start`, which splits unquoted arguments on
      // spaces (Program Files, user names with spaces).
      return { command: [cmd, "/c", "start", "", `"${winExe}"`], cwd: mount };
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

// The Windows user name, asked through WSL interop (WSL does not import it).
function windowsUserName(): string | null {
  const cmd = "/mnt/c/Windows/System32/cmd.exe";
  try {
    const result = spawnSync(cmd, ["/c", "echo", "%USERNAME%"], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    if (result.status === 0 && result.stdout !== null) {
      const name = result.stdout.toString("utf8").trim();
      if (name.length > 0 && name !== "%USERNAME%") {
        return name;
      }
    }
  } catch {
    // fall back to the Linux user name below
  }
  return null;
}

// Locates the Windows Antigravity.exe as visible from WSL (/mnt/c/...),
// preferring the current Windows user's install locations.
function windowsAntigravityExe(): string | null {
  const usersDir = "/mnt/c/Users";
  const user = windowsUserName() ?? process.env.USER ?? "";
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