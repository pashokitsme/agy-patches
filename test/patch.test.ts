import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CLI_TOOL } from "../cli/patch.ts";
import { GUI_TOOL } from "../gui/patch.ts";
import { ASAR_TOOL, loadFixSnippets } from "../lib/asar.ts";
import { toolOfferedOnPlatform } from "../lib/tool.ts";
import { inspectAsarTarget, needsPatching } from "../patch.ts";
import { buildAsar, wslJsAround } from "./asar.test.ts";

// G1 red-first: an unpacked target must reflect the real state of the
// on-disk dist/wsl.js in app.asar.unpacked/, not always "original, ready
// to patch" (the apply path already prints "already patched" correctly).
describe("inspectAsarTarget: unpacked targets", () => {
  const { oldText, newText } = loadFixSnippets();

  // Builds <tmp>/app.asar with an unpacked dist/wsl.js node plus the real
  // on-disk file (null: no app.asar.unpacked directory at all).
  function unpackedFixture(diskContent: Buffer | null): string {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-patch-")));
    const asarPath = path.join(root, "app.asar");
    fs.writeFileSync(
      asarPath,
      buildAsar([{ path: "dist/wsl.js", content: Buffer.from("// placeholder\n", "utf8"), unpacked: true }]),
    );
    if (diskContent !== null) {
      const diskFile = path.join(`${asarPath}.unpacked`, "dist", "wsl.js");
      fs.mkdirSync(path.dirname(diskFile), { recursive: true });
      fs.writeFileSync(diskFile, diskContent);
    }
    return asarPath;
  }

  test("an unpacked fixture with a patched disk file reports already patched", () => {
    const state = inspectAsarTarget(unpackedFixture(wslJsAround(newText)));
    expect(state.status).toBe("patched");
    expect(state.stateText).toBe("already patched");
    expect(state.sites).toHaveLength(0);
  });

  test("an unpacked fixture with an original disk file stays patchable", () => {
    const state = inspectAsarTarget(unpackedFixture(wslJsAround(oldText)));
    expect(state.status).toBe("original");
    expect(state.stateText).toBe("original, ready to patch");
    expect(state.sites).toHaveLength(1);
  });

  test("an unpacked fixture with a missing disk file reports guidance", () => {
    const state = inspectAsarTarget(unpackedFixture(null));
    expect(state.status).toBe("error");
    expect(state.stateText).toContain("app.asar.unpacked");
  });
});

// The default selection pre-checks only targets that still need work, so a
// repeated run does not re-patch already-patched targets.
describe("needsPatching (default selection)", () => {
  test("original and pending targets need patching", () => {
    expect(needsPatching("original")).toBe(true);
    expect(needsPatching("pending")).toBe(true);
  });

  test("already patched, missing and error targets do not", () => {
    expect(needsPatching("patched")).toBe(false);
    expect(needsPatching("missing")).toBe(false);
    expect(needsPatching("error")).toBe(false);
  });
});

// The x64 CLI keeps the legacy handleAuthResult gate as primary; 1.6.1 adds
// the out-of-line checkFreeTierEligibility gate as an optional companion
// (older builds without it skip the optional silently).
describe("CLI tool pattern sets", () => {
  const baseContainer = { format: "elf" as const, execRegions: [], mappings: [], text: null };

  test("x64: legacy gate primary, free-tier gate optional", () => {
    const { primary, optional } = CLI_TOOL.patterns({ ...baseContainer, arch: "x64" });
    expect(primary.name).toBe("CLI eligibility gate (x64)");
    expect(optional.map((pattern) => pattern.name)).toEqual(["Free-tier eligibility gate (x64)"]);
  });

  test("arm64: legacy gate primary, nothing optional", () => {
    const { primary, optional } = CLI_TOOL.patterns({ ...baseContainer, arch: "arm64" });
    expect(primary.name).toBe("CLI eligibility gate");
    expect(optional).toHaveLength(0);
  });
});

// The app.asar WSL fix is hidden on macOS hosts only.
describe("toolOfferedOnPlatform (WSL fix hidden on macOS)", () => {
  test("the asar tool is hidden on darwin but kept on linux and win32", () => {
    expect(toolOfferedOnPlatform(ASAR_TOOL, "darwin")).toBe(false);
    expect(toolOfferedOnPlatform(ASAR_TOOL, "linux")).toBe(true);
    expect(toolOfferedOnPlatform(ASAR_TOOL, "win32")).toBe(true);
  });

  test("cli and gui tools are offered on every platform", () => {
    for (const tool of [CLI_TOOL, GUI_TOOL]) {
      expect(tool.platforms).toBeUndefined();
      expect(toolOfferedOnPlatform(tool, "darwin")).toBe(true);
      expect(toolOfferedOnPlatform(tool, "linux")).toBe(true);
      expect(toolOfferedOnPlatform(tool, "win32")).toBe(true);
    }
  });
});