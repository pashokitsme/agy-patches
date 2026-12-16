import { describe, expect, test } from "bun:test";
import { darwinBundleRoot, parsePsOutput } from "../lib/process.ts";

describe("darwinBundleRoot", () => {
  test("extracts the bundle root from a bundled binary path", () => {
    expect(darwinBundleRoot("/Applications/Antigravity.app/Contents/Resources/bin/language_server")).toBe(
      "/Applications/Antigravity.app",
    );
  });

  test("keeps side-by-side bundle names with spaces intact", () => {
    expect(darwinBundleRoot("/Applications/Antigravity 2.app/Contents/Resources/bin/language_server")).toBe(
      "/Applications/Antigravity 2.app",
    );
  });

  test("nested bundles resolve to the innermost one", () => {
    expect(darwinBundleRoot("/Applications/A.app/B.app/Contents/Resources/bin/language_server")).toBe(
      "/Applications/A.app/B.app",
    );
  });

  test("accepts the lowercase resources segment", () => {
    expect(darwinBundleRoot("/Applications/Antigravity.app/Contents/resources/bin/language_server")).toBe(
      "/Applications/Antigravity.app",
    );
  });

  test("CLI paths have no bundle root", () => {
    expect(darwinBundleRoot("/Users/x/.local/bin/agy")).toBeNull();
  });

  test("app.asar paths have no bundle root", () => {
    expect(darwinBundleRoot("/Applications/Antigravity.app/Contents/Resources/app.asar")).toBeNull();
  });
});

describe("parsePsOutput", () => {
  test("extracts pid and command line, keeping spaces in paths", () => {
    const procs = parsePsOutput(
      "  1 /sbin/launchd\n4242 /Applications/Antigravity 2.app/Contents/MacOS/Antigravity\n",
      [],
    );
    expect(procs).toEqual([
      { pid: 1, args: "/sbin/launchd" },
      { pid: 4242, args: "/Applications/Antigravity 2.app/Contents/MacOS/Antigravity" },
    ]);
  });

  test("excludes the given pids", () => {
    const procs = parsePsOutput("10 /a\n20 /b\n30 /c\n", [10, 30]);
    expect(procs.map((proc) => proc.pid)).toEqual([20]);
  });

  test("ignores blank and malformed lines", () => {
    const procs = parsePsOutput("\n   \nno-pid line\n1\n20 /b\n", []);
    expect(procs).toEqual([{ pid: 20, args: "/b" }]);
  });

  test("empty output yields no processes", () => {
    expect(parsePsOutput("", [])).toEqual([]);
  });
});