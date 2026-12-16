// Locates installed agy / Antigravity binaries per operating system.
// Discovery returns every existing candidate for each tool (deduplicated,
// PATH-derived native installs first, WSL ones last); --target overrides it.
// Symlinks are resolved so that atomic rename replaces the real file instead
// of the link.
//
// On Windows the WSL filesystem is scanned too (\\wsl.localhost\<distro>\...):
// the Antigravity Windows app installs a Linux language server into the
// distribution, and a Windows run should be able to patch it alongside the
// native binaries. Inside WSL the same installs are local paths.

import { spawnSync } from "node:child_process";
import { semver } from "bun";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface DiscoveredTargets {
  cli: string[];
  gui: string[];
  asar: string[];
}

const GUI_BINARY_NAMES: Record<string, readonly string[]> = {
  darwin: ["language_server"],
  linux: ["language_server"],
  win32: ["language_server.exe", "language_server_windows_x64.exe", "language_server_windows_arm64.exe"],
};

const CLI_BINARY_NAMES: Record<string, readonly string[]> = {
  darwin: ["agy"],
  linux: ["agy"],
  win32: ["agy.exe"],
};

// Windows-side view of the WSL filesystem; every subdirectory is a distro.
const WSL_SHARE_ROOT = String.raw`\\wsl.localhost`;
// Windows 10 (pre-22H2) exposes the share only as \\wsl$.
const WSL_SHARE_ROOT_LEGACY = String.raw`\\wsl$`;

// Returns the share root that actually enumerates. The legacy root is tried
// only when the modern one is absent and the host is Windows; an injected
// (test) root is used as-is.
function resolveWslShareRoot(shareRoot: string): string {
  if (subDirs(shareRoot).length > 0) {
    return shareRoot;
  }
  if (process.platform === "win32" && shareRoot === WSL_SHARE_ROOT && subDirs(WSL_SHARE_ROOT_LEGACY).length > 0) {
    return WSL_SHARE_ROOT_LEGACY;
  }
  return shareRoot;
}

function existingAll(...candidates: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const found: string[] = [];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      if (fs.statSync(candidate).isFile()) {
        const real = resolve(candidate);
        if (!seen.has(real)) {
          seen.add(real);
          found.push(real);
        }
      }
    } catch {
      // keep looking
    }
  }
  return found;
}

function resolve(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

function subDirs(root: string): string[] {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function pathDirectories(): string[] {
  return (process.env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0);
}

// Antigravity app bundles in a directory: entries named "Antigravity*.app"
// that are directories. Side-by-side installs ("Antigravity.app" next to
// "Antigravity 2.app") share the bundle id and process name, so every bundle
// must be offered. The canonical "Antigravity.app" comes first, the rest
// sorted by name; empty when the directory cannot be read.
function antigravityBundles(dir: string): string[] {
  let names: string[];
  try {
    names = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => /^Antigravity.*\.app$/.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  return names
    .filter((name) => {
      try {
        return fs.statSync(path.join(dir, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort((a, b) => {
      if ((a === "Antigravity.app") !== (b === "Antigravity.app")) {
        return a === "Antigravity.app" ? -1 : 1;
      }
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map((name) => path.join(dir, name));
}

function fromPath(names: readonly string[]): string | null {
  for (const dir of pathDirectories()) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          return resolve(candidate);
        }
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

// The Antigravity Windows app installs a Linux language server into WSL at
// ~/.antigravity-server/bin/<version>/language_server. Several versions may
// linger next to the current one after updates; the newest complete install
// is the one the app actually runs, so just that one is offered. An
// interrupted update can leave a version directory without the binary, so
// walk newest-first to the first version that actually contains it.
function wslServerBinaries(home: string, names: readonly string[]): string[] {
  const binRoot = path.join(home, ".antigravity-server", "bin");
  const complete = subDirs(binRoot)
    .sort(compareVersionsDesc)
    .filter((dir) => names.some((name) => fs.existsSync(path.join(binRoot, dir, name))));
  const latest = complete[0];
  if (latest === undefined) {
    return [];
  }
  return names.map((name) => path.join(binRoot, latest, name));
}

// Compares version directory names, newest first. Valid semver goes through
// Bun's native comparator (node-semver compatible: numeric components,
// pre-release ranked below the plain release); anything else falls back to a
// lenient numeric parse so unexpected directory names still order sanely.
export function compareVersionsDesc(a: string, b: string): number {
  try {
    return -semver.order(a, b);
  } catch {
    return lenientCompareDesc(a, b);
  }
}

function lenientCompareDesc(a: string, b: string): number {
  const [coreA, preA] = a.split("-");
  const [coreB, preB] = b.split("-");
  const partsA = (coreA ?? "").split(".").map((part) => Number.parseInt(part, 10));
  const partsB = (coreB ?? "").split(".").map((part) => Number.parseInt(part, 10));
  const length = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < length; i++) {
    const valueA = Number.isFinite(partsA[i]) ? partsA[i]! : -1;
    const valueB = Number.isFinite(partsB[i]) ? partsB[i]! : -1;
    if (valueB !== valueA) {
      return valueB - valueA;
    }
  }
  const hasPreA = preA !== undefined;
  const hasPreB = preB !== undefined;
  if (hasPreA !== hasPreB) {
    return hasPreA ? 1 : -1;
  }
  return a < b ? 1 : a > b ? -1 : 0;
}

// Distributions installed in WSL. The \\wsl.localhost share root itself is
// not enumerable through readdir on real Windows (ENOENT), so fall back to
// `wsl.exe -l -q`, which lists registered distributions (UTF-16LE output).
// A fake/injected share root (tests) enumerates normally and skips wsl.exe.
// Parses `wsl.exe -l -q` output: UTF-16LE, one distribution per line, the
// default distribution marked with a leading "* ".
export function parseWslList(stdout: Buffer): string[] {
  return stdout
    .toString("utf16le")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^\*\s*/, ""))
    .filter((name) => name.length > 0);
}

function wslDistros(shareRoot: string): string[] {
  const dirs = subDirs(shareRoot);
  if (dirs.length > 0) {
    return dirs;
  }
  if (process.platform !== "win32") {
    return [];
  }
  const wsl = path.join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "wsl.exe");
  try {
    const result = spawnSync(wsl, ["-l", "-q"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    if (result.status !== 0 || result.stdout === null) {
      return [];
    }
    return parseWslList(result.stdout);
  } catch {
    return [];
  }
}

// Linux installs inside WSL as seen from Windows: every distro under the
// share root, every user home (/home/<user> plus /root), with the Linux
// binary names — the payloads inside WSL are ELF, never .exe. Mirrors the
// local Linux discovery layouts; empty when WSL is absent.
function wslLinuxCandidates(names: readonly string[], shareRoot: string): string[] {
  const root = resolveWslShareRoot(shareRoot);
  const out: string[] = [];
  for (const distro of wslDistros(root)) {
    const distroRoot = path.join(root, distro);
    const homes = subDirs(path.join(distroRoot, "home")).map((user) => path.join(distroRoot, "home", user));
    try {
      if (fs.statSync(path.join(distroRoot, "root")).isDirectory()) {
        homes.push(path.join(distroRoot, "root"));
      }
    } catch {
      // no /root visible
    }
    for (const home of homes) {
      out.push(...wslServerBinaries(home, names));
      out.push(...names.map((name) => path.join(home, ".local", "share", "Antigravity", "resources", "bin", name)));
      out.push(...names.map((name) => path.join(home, ".local", "share", "antigravity", "resources", "bin", name)));
      out.push(...names.map((name) => path.join(home, ".local", "bin", name)));
      out.push(...names.map((name) => path.join(home, "bin", name)));
    }
  }
  return out;
}

function guiCandidates(platform: string, home: string, wslShareRoot: string): string[] {
  const names = GUI_BINARY_NAMES[platform] ?? GUI_BINARY_NAMES.linux!;
  const binDirs = (root: string): string[] => names.map((name) => path.join(root, "resources", "bin", name));
  switch (platform) {
    case "darwin": {
      const bundles = [
        ...antigravityBundles("/Applications"),
        ...antigravityBundles(path.join(home, "Applications")),
      ];
      return bundles.flatMap((bundle) => binDirs(path.join(bundle, "Contents")));
    }
    case "win32": {
      const userProfile = process.env.USERPROFILE ?? home;
      const localAppData = process.env.LOCALAPPDATA ?? path.join(userProfile, "AppData", "Local");
      const programFiles = process.env.ProgramFiles ?? String.raw`C:\Program Files`;
      const programFilesX86 = process.env["ProgramFiles(x86)"] ?? String.raw`C:\Program Files (x86)`;
      return [
        ...binDirs(path.join(userProfile, "scoop", "apps", "antigravity", "current")),
        ...binDirs(path.join(localAppData, "Programs", "Antigravity")),
        ...binDirs(path.join(programFiles, "Antigravity")),
        ...binDirs(path.join(programFilesX86, "Antigravity")),
        // WSL installs (Linux ELFs) come after the native ones.
        ...wslLinuxCandidates(GUI_BINARY_NAMES.linux!, wslShareRoot),
      ];
    }
    default:
      return [
        ...wslServerBinaries(home, names),
        ...binDirs(path.join(home, ".local", "share", "Antigravity")),
        ...binDirs("/opt/Antigravity"),
        ...binDirs("/opt/antigravity"),
        ...binDirs(path.join(home, ".local", "share", "antigravity")),
        ...binDirs("/usr/share/antigravity"),
        ...binDirs("/usr/local/share/antigravity"),
        ...binDirs("/usr/local/share/Antigravity"),
      ];
  }
}

function cliCandidates(platform: string, home: string, wslShareRoot: string): string[] {
  const names = CLI_BINARY_NAMES[platform] ?? CLI_BINARY_NAMES.linux!;
  switch (platform) {
    case "darwin":
    case "linux":
      return [
        ...names.map((name) => path.join(home, ".local", "bin", name)),
        ...names.map((name) => path.join(home, "bin", name)),
        ...names.map((name) => path.join("/usr/local/bin", name)),
        ...names.map((name) => path.join("/opt/homebrew/bin", name)),
        ...names.map((name) => path.join("/usr/bin", name)),
      ];
    default: {
      const userProfile = process.env.USERPROFILE ?? home;
      const localAppData = process.env.LOCALAPPDATA ?? path.join(userProfile, "AppData", "Local");
      const programFiles = process.env.ProgramFiles ?? String.raw`C:\Program Files`;
      return [
        ...names.map((name) => path.join(home, ".local", "bin", name)),
        ...names.map((name) => path.join(localAppData, "agy", "bin", name)),
        ...names.map((name) => path.join(localAppData, "Programs", "agy", name)),
        ...names.map((name) => path.join(userProfile, "scoop", "apps", "agy", "current", name)),
        ...names.map((name) => path.join(programFiles, "agy", name)),
        // WSL installs (Linux ELFs) come after the native ones.
        ...wslLinuxCandidates(CLI_BINARY_NAMES.linux!, wslShareRoot),
      ];
    }
  }
}

// The Electron app image (app.asar) lives next to the app installation, not
// next to the binaries. From WSL the Windows-side installs are visible under
// /mnt/c; a WSL run can fix the Windows app too.
function windowsUserDirs(): string[] {
  const usersDir = "/mnt/c/Users";
  try {
    return fs
      .readdirSync(usersDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !["Public", "Default", "Default User", "All Users"].includes(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function asarCandidates(platform: string, home: string): string[] {
  const asar = (root: string): string => path.join(root, "resources", "app.asar");
  switch (platform) {
    case "darwin": {
      const bundles = [
        ...antigravityBundles("/Applications"),
        ...antigravityBundles(path.join(home, "Applications")),
      ];
      return bundles.map((bundle) => asar(path.join(bundle, "Contents")));
    }
    case "win32": {
      const userProfile = process.env.USERPROFILE ?? home;
      const localAppData = process.env.LOCALAPPDATA ?? path.join(userProfile, "AppData", "Local");
      const programFiles = process.env.ProgramFiles ?? String.raw`C:\Program Files`;
      const programFilesX86 = process.env["ProgramFiles(x86)"] ?? String.raw`C:\Program Files (x86)`;
      return [
        asar(path.join(userProfile, "scoop", "apps", "antigravity", "current")),
        asar(path.join(localAppData, "Programs", "Antigravity")),
        asar(path.join(programFiles, "Antigravity")),
        asar(path.join(programFilesX86, "Antigravity")),
      ];
    }
    default: {
      // Native Linux installs plus the Windows-side installs seen from WSL.
      const native = [
        asar(path.join(home, ".local", "share", "Antigravity")),
        asar(path.join(home, ".local", "share", "antigravity")),
        asar("/opt/Antigravity"),
        asar("/opt/antigravity"),
        asar("/usr/share/antigravity"),
        asar("/usr/local/share/antigravity"),
        asar("/usr/local/share/Antigravity"),
      ];
      const fromWindows: string[] = [];
      for (const user of windowsUserDirs()) {
        const userRoot = path.join("/mnt/c/Users", user);
        fromWindows.push(
          asar(path.join(userRoot, "scoop", "apps", "antigravity", "current")),
          asar(path.join(userRoot, "AppData", "Local", "Programs", "Antigravity")),
        );
      }
      fromWindows.push(
        asar("/mnt/c/Program Files/Antigravity"),
        asar("/mnt/c/Program Files (x86)/Antigravity"),
      );
      return [...native, ...fromWindows];
    }
  }
}

export function discover(
  platform: string = process.platform,
  home: string = os.homedir(),
  wslShareRoot: string = WSL_SHARE_ROOT,
): DiscoveredTargets {
  const cliNames = CLI_BINARY_NAMES[platform] ?? CLI_BINARY_NAMES.linux!;
  const guiNames = GUI_BINARY_NAMES[platform] ?? GUI_BINARY_NAMES.linux!;
  return {
    cli: existingAll(fromPath(cliNames), ...cliCandidates(platform, home, wslShareRoot)),
    gui: existingAll(fromPath(guiNames), ...guiCandidates(platform, home, wslShareRoot)),
    asar: existingAll(...asarCandidates(platform, home)),
  };
}

// Infers which tool a --target path refers to, based on the file name.
export function inferTool(target: string): "cli" | "gui" | "asar" | null {
  // Split on both separators so Windows-style paths work on any host.
  const segments = target.split(/[/\\]/);
  const base = (segments[segments.length - 1] ?? "").toLowerCase();
  if (base === "app.asar") {
    return "asar";
  }
  if (base.includes("language_server")) {
    return "gui";
  }
  if (base.includes("agy")) {
    return "cli";
  }
  return null;
}
