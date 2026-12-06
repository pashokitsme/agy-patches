// Locates installed agy / Antigravity binaries per operating system.
// Discovery returns the first existing candidate for each tool; --target
// overrides it. Symlinks are resolved so that atomic rename replaces the
// real file instead of the link.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface DiscoveredTargets {
  cli: string | null;
  gui: string | null;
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

function existing(...candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      if (fs.statSync(candidate).isFile()) {
        return resolve(candidate);
      }
    } catch {
      // keep looking
    }
  }
  return null;
}

function resolve(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return target;
  }
}

function pathDirectories(): string[] {
  return (process.env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0);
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

function guiCandidates(platform: string): string[] {
  const home = os.homedir();
  const names = GUI_BINARY_NAMES[platform] ?? GUI_BINARY_NAMES.linux!;
  const binDirs = (root: string): string[] => names.map((name) => path.join(root, "resources", "bin", name));
  switch (platform) {
    case "darwin":
      return [
        ...binDirs("/Applications/Antigravity.app/Contents"),
        ...binDirs(path.join(home, "Applications", "Antigravity.app", "Contents")),
      ];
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
      ];
    }
    default:
      return [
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

function cliCandidates(platform: string): string[] {
  const home = os.homedir();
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
      ];
    }
  }
}

export function discover(platform: string = process.platform): DiscoveredTargets {
  const cliNames = CLI_BINARY_NAMES[platform] ?? CLI_BINARY_NAMES.linux!;
  const guiNames = GUI_BINARY_NAMES[platform] ?? GUI_BINARY_NAMES.linux!;
  return {
    cli: existing(...cliCandidates(platform), fromPath(cliNames)),
    gui: existing(...guiCandidates(platform), fromPath(guiNames)),
  };
}

// Infers which tool a --target path refers to, based on the file name.
export function inferTool(target: string): "cli" | "gui" | null {
  const base = path.basename(target).toLowerCase();
  if (base.includes("language_server")) {
    return "gui";
  }
  if (base.includes("agy")) {
    return "cli";
  }
  return null;
}