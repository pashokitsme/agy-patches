import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compareVersionsDesc, discover, inferTool, parseWslList } from "../lib/discover.ts";

const createdRoots: string[] = [];

function tmpRoot(prefix: string): string {
  // Discovery resolves symlinks; on macOS os.tmpdir() sits under a symlinked
  // /var, so expected paths must be compared against the real path.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  createdRoots.push(root);
  return root;
}

afterEach(() => {
  while (createdRoots.length > 0) {
    fs.rmSync(createdRoots.pop()!, { recursive: true, force: true });
  }
});

// Builds a fake HOME containing WSL server installs at the given versions
// plus an optional standard Linux install, and returns its root.
function fakeHome(versions: string[], standard = false): string {
  const home = tmpRoot("agy-discover-");
  for (const version of versions) {
    const dir = path.join(home, ".antigravity-server", "bin", version);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "language_server"), "#!/bin/sh\n");
  }
  if (standard) {
    const dir = path.join(home, ".local", "share", "Antigravity", "resources", "bin");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "language_server"), "#!/bin/sh\n");
  }
  return home;
}

// Runs discover with an empty PATH and without the Windows environment
// overrides, so only the fake roots can match. On a real Windows machine
// USERPROFILE/LOCALAPPDATA/ProgramFiles point at actual installs and would
// leak into the assertions.
const STUBBED_ENV = ["PATH", "USERPROFILE", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "SystemRoot"] as const;

function discoverIsolated(platform: string, home: string, wslShareRoot?: string) {
  const saved = new Map<string, string | undefined>();
  for (const name of STUBBED_ENV) {
    saved.set(name, process.env[name]);
    // Assigning undefined does not delete the key under Bun (it stores the
    // string "undefined"), so remove the override explicitly instead.
    if (name === "PATH") {
      process.env[name] = "";
    } else {
      delete process.env[name];
    }
  }
  try {
    return wslShareRoot === undefined ? discover(platform, home) : discover(platform, home, wslShareRoot);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

describe("WSL server discovery (linux)", () => {
  test("picks the newest version directory", () => {
    const home = fakeHome(["2.38.0", "2.9.0", "2.10.0"]);
    // Numeric, not lexicographic: 2.38.0 > 2.10.0 > 2.9.0.
    const targets = discoverIsolated("linux", home);
    expect(targets.gui).toEqual([path.join(home, ".antigravity-server", "bin", "2.38.0", "language_server")]);
  });

  test("handles single-digit version components numerically", () => {
    const home = fakeHome(["1.9.0", "1.10.0"]);
    const targets = discoverIsolated("linux", home);
    expect(targets.gui).toEqual([path.join(home, ".antigravity-server", "bin", "1.10.0", "language_server")]);
  });

  test("returns both the WSL server and a standard install when both exist", () => {
    const home = fakeHome(["2.38.0"], true);
    const targets = discoverIsolated("linux", home);
    // Different install locations are all offered, WSL server first.
    expect(targets.gui).toEqual([
      path.join(home, ".antigravity-server", "bin", "2.38.0", "language_server"),
      path.join(home, ".local", "share", "Antigravity", "resources", "bin", "language_server"),
    ]);
  });

  test("falls back to the standard install when no WSL server exists", () => {
    const home = fakeHome([], true);
    const targets = discoverIsolated("linux", home);
    expect(targets.gui).toEqual([path.join(home, ".local", "share", "Antigravity", "resources", "bin", "language_server")]);
  });

  test("skips a version directory left without the binary", () => {
    // An interrupted update can leave a newer version directory empty; the
    // newest complete install must win, not the newest directory.
    const home = tmpRoot("agy-discover-");
    fs.mkdirSync(path.join(home, ".antigravity-server", "bin", "2.39.0"), { recursive: true });
    fs.mkdirSync(path.join(home, ".antigravity-server", "bin", "2.38.0"), { recursive: true });
    fs.writeFileSync(path.join(home, ".antigravity-server", "bin", "2.38.0", "language_server"), "#!/bin/sh\n");
    const targets = discoverIsolated("linux", home);
    expect(targets.gui).toEqual([path.join(home, ".antigravity-server", "bin", "2.38.0", "language_server")]);
  });

  test("returns empty lists when nothing is installed", () => {
    const home = fakeHome([]);
    const targets = discoverIsolated("linux", home);
    expect(targets.gui).toEqual([]);
    // System-wide locations (/opt/homebrew/bin, /usr/local/bin, ...) may
    // legitimately hold an agy on the test machine; only the fake home must
    // stay empty.
    expect(targets.cli.filter((found) => found.startsWith(home))).toEqual([]);
  });
});

describe("WSL discovery from Windows (win32)", () => {
  // Builds a fake \\wsl.localhost share: <share>/<distro>/home/<user>/...
  function fakeWslShare(specs: Array<{ distro: string; user: string; versions: string[]; agy?: boolean }>): string {
    const share = tmpRoot("agy-wsl-");
    for (const spec of specs) {
      for (const version of spec.versions) {
        const dir = path.join(share, spec.distro, "home", spec.user, ".antigravity-server", "bin", version);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "language_server"), "#!/bin/sh\n");
      }
      if (spec.agy) {
        const dir = path.join(share, spec.distro, "home", spec.user, ".local", "bin");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "agy"), "#!/bin/sh\n");
      }
    }
    return share;
  }

  test("finds WSL language servers and agy through the share root", () => {
    const home = tmpRoot("agy-discover-");
    const share = fakeWslShare([{ distro: "Debian", user: "me", versions: ["2.38.0"], agy: true }]);
    const targets = discoverIsolated("win32", home, share);
    expect(targets.gui).toEqual([path.join(share, "Debian", "home", "me", ".antigravity-server", "bin", "2.38.0", "language_server")]);
    expect(targets.cli).toEqual([path.join(share, "Debian", "home", "me", ".local", "bin", "agy")]);
  });

  test("newest version wins across distro version dirs", () => {
    const home = tmpRoot("agy-discover-");
    const share = fakeWslShare([{ distro: "Debian", user: "me", versions: ["2.9.0", "2.38.0", "2.10.0"] }]);
    const targets = discoverIsolated("win32", home, share);
    expect(targets.gui).toEqual([path.join(share, "Debian", "home", "me", ".antigravity-server", "bin", "2.38.0", "language_server")]);
  });

  test("several distros and users are all offered", () => {
    const home = tmpRoot("agy-discover-");
    const share = fakeWslShare([
      { distro: "Debian", user: "me", versions: ["2.38.0"] },
      { distro: "Ubuntu", user: "anna", versions: ["2.38.0"], agy: true },
    ]);
    const targets = discoverIsolated("win32", home, share);
    expect(targets.gui).toHaveLength(2);
    expect(targets.cli).toHaveLength(1);
  });

  test("empty when the share root does not exist", () => {
    const home = tmpRoot("agy-discover-");
    const targets = discoverIsolated("win32", home, path.join(home, "no-such-share"));
    expect(targets.gui).toEqual([]);
    expect(targets.cli).toEqual([]);
  });
});

describe("compareVersionsDesc", () => {
  test("orders numeric versions descending", () => {
    const sorted = [...["2.9.0", "2.10.0", "2.38.0"]].sort(compareVersionsDesc);
    expect(sorted).toEqual(["2.38.0", "2.10.0", "2.9.0"]);
  });

  test("ranks a pre-release suffix below the plain release", () => {
    const sorted = [...["2.38.0-hotfix", "2.38.0"]].sort(compareVersionsDesc);
    expect(sorted).toEqual(["2.38.0", "2.38.0-hotfix"]);
  });

  test("falls back to lenient ordering for non-semver names", () => {
    // Bun.semver.order throws on names that are not valid semver; the
    // lenient fallback must still put the numeric version first.
    const sorted = [...["latest", "1.0.0"]].sort(compareVersionsDesc);
    expect(sorted).toEqual(["1.0.0", "latest"]);
  });
});

describe("parseWslList", () => {
  test("decodes UTF-16LE output and strips the default-distribution marker", () => {
    const stdout = Buffer.from("* Ubuntu\r\nDebian\r\n", "utf16le");
    expect(parseWslList(stdout)).toEqual(["Ubuntu", "Debian"]);
  });

  test("handles empty and marker-only output", () => {
    expect(parseWslList(Buffer.from("", "utf16le"))).toEqual([]);
    expect(parseWslList(Buffer.from("* \r\n\r\n", "utf16le"))).toEqual([]);
  });
});

describe("asar discovery", () => {
  test("win32: finds app.asar under the scoop install", () => {
    const home = tmpRoot("agy-discover-");
    const dir = path.join(home, "scoop", "apps", "antigravity", "current", "resources");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "app.asar"), "asar");
    const targets = discoverIsolated("win32", home);
    expect(targets.asar).toEqual([path.join(dir, "app.asar")]);
  });

  test("linux: finds the native install layout", () => {
    const home = tmpRoot("agy-discover-");
    const dir = path.join(home, ".local", "share", "Antigravity", "resources");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "app.asar"), "asar");
    const targets = discoverIsolated("linux", home);
    // Native installs come first; a WSL-mounted Windows install (/mnt/c) may
    // add further candidates on the host running the tests.
    expect(targets.asar[0]).toBe(path.join(dir, "app.asar"));
  });

  test("linux: finds the Windows-side app.asar through /mnt/c when present", () => {
    const home = tmpRoot("agy-discover-");
    const windowsSide = "/mnt/c/Users/me/scoop/apps/antigravity/current/resources/app.asar";
    if (!fs.existsSync(windowsSide)) {
      return; // no WSL-mounted Windows install on this host
    }
    const targets = discoverIsolated("linux", home);
    // The scoop "current" junction resolves to the versioned directory.
    expect(targets.asar).toContain(fs.realpathSync(windowsSide));
  });
});

describe("inferTool", () => {
  test("classifies by file name", () => {
    expect(inferTool("/x/y/language_server")).toBe("gui");
    expect(inferTool("/x/y/language_server.exe")).toBe("gui");
    expect(inferTool("/home/me/.local/bin/agy")).toBe("cli");
    expect(inferTool("C:\\Users\\me\\.local\\bin\\agy.exe")).toBe("cli");
    expect(inferTool("C:\\Users\\me\\scoop\\apps\\antigravity\\2.38.0\\resources\\app.asar")).toBe("asar");
    expect(inferTool("/x/y/something_else")).toBeNull();
  });
});
