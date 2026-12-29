import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CLI_TOOL } from "../cli/patch.ts";
import { GUI_TOOL } from "../gui/patch.ts";
import { ASAR_TOOL, ASAR_FONTS_ANCHOR, ASAR_FONTS_HOOK, ASAR_FONTS_REGISTER_HOOK, applyFontsToUnpacked, fontsModuleInHeader, loadFixSnippets, loadFontsModule } from "../lib/asar.ts";
import { toolOfferedOnPlatform } from "../lib/tool.ts";
import { inspectAsarTarget, needsPatching, patchAsarTool } from "../patch.ts";
import { buildAsar, wslJsAround } from "./asar.test.ts";

// The app.asar target combines the WSL fix and the custom-fonts fix; an
// unpacked dist/wsl.js reflects the real state of the on-disk file, while
// the fonts fix applies to the packed dist/utils.js.
describe("inspectAsarTarget: unpacked targets", () => {
  const { oldText, newText } = loadFixSnippets();

  // Builds <tmp>/app.asar with an unpacked dist/wsl.js node plus the real
  // on-disk file (null: no app.asar.unpacked directory at all) and a packed
  // dist/utils.js in the requested fonts state.
  function unpackedFixture(diskContent: Buffer | null, fontsState: "original" | "patched"): string {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-patch-")));
    const asarPath = path.join(root, "app.asar");
    const utilsText = fontsState === "patched"
      ? `async function invokeWindowLoadUrl(url) {\n  ${ASAR_FONTS_ANCHOR}\n  ${ASAR_FONTS_HOOK}\n  ${ASAR_FONTS_REGISTER_HOOK}\n}\n`
      : `async function invokeWindowLoadUrl(url) {\n  ${ASAR_FONTS_ANCHOR}\n}\n`;
    const files = [
      { path: "dist/wsl.js", content: Buffer.from("// placeholder\n", "utf8"), unpacked: true },
      { path: "dist/utils.js", content: Buffer.from(utilsText, "utf8") },
    ];
    if (fontsState === "patched") {
      files.push({ path: "dist/customFonts.js", content: loadFontsModule() });
    }
    fs.writeFileSync(asarPath, buildAsar(files));
    if (diskContent !== null) {
      const diskFile = path.join(`${asarPath}.unpacked`, "dist", "wsl.js");
      fs.mkdirSync(path.dirname(diskFile), { recursive: true });
      fs.writeFileSync(diskFile, diskContent);
    }
    return asarPath;
  }

  function bothUnpackedFixture(wslContent: Buffer | null, utilsContent: Buffer | null | undefined) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-patch-both-")));
    const asarPath = path.join(root, "app.asar");
    const originalUtils = `async function invokeWindowLoadUrl(url) {\n  ${ASAR_FONTS_ANCHOR}\n}\n`;
    fs.writeFileSync(asarPath, buildAsar([
      { path: "dist/wsl.js", content: Buffer.from("placeholder\n"), unpacked: true },
      { path: "dist/utils.js", content: Buffer.from(originalUtils), unpacked: true },
    ]));
    const diskWsl = path.join(`${asarPath}.unpacked`, "dist", "wsl.js");
    const diskUtils = path.join(`${asarPath}.unpacked`, "dist", "utils.js");
    const diskModule = path.join(`${asarPath}.unpacked`, "dist", "customFonts.js");
    for (const [file, content] of [[diskWsl, wslContent], [diskUtils, utilsContent === undefined ? Buffer.from(originalUtils) : utilsContent]] as const) {
      if (content === null) continue;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    return { asarPath, diskWsl, diskUtils, diskModule };
  }

  test("an unpacked fixture with a patched disk file and packed fonts reports already patched", () => {
    const state = inspectAsarTarget(unpackedFixture(wslJsAround(newText), "patched"));
    expect(state.status).toBe("patched");
    expect(state.stateText).toBe("already patched (WSL + fonts)");
    expect(state.sites).toHaveLength(0);
  });

  test("an unpacked fixture with an original disk file stays patchable (both fixes pending)", () => {
    const state = inspectAsarTarget(unpackedFixture(wslJsAround(oldText), "original"));
    expect(state.status).toBe("original");
    expect(state.stateText).toBe("original, ready to patch (WSL + fonts)");
    expect(state.sites).toHaveLength(2);
  });

  test("an unpacked fixture with a missing disk file remains pending", () => {
    const state = inspectAsarTarget(unpackedFixture(null, "original"));
    expect(state.status).toBe("pending");
    expect(state.stateText).toContain("not found");
    expect(state.sites).toHaveLength(2);
  });
  test("missing unpacked files fail instead of reporting ready", async () => {
    const asarPath = unpackedFixture(null, "original");
    const state = inspectAsarTarget(asarPath);
    await expect(patchAsarTool(state, { confirm: async () => true } as any)).rejects.toThrow(/not found/);
  });

  test("both unpacked apply calls run and converge", async () => {
    const fixture = bothUnpackedFixture(wslJsAround(oldText), undefined);
    const state = inspectAsarTarget(fixture.asarPath);
    expect(state.status).toBe("original");
    await patchAsarTool(state, { confirm: async () => true } as any);
    expect(fs.readFileSync(fixture.diskWsl, "utf8")).toContain(newText);
    const utils = fs.readFileSync(fixture.diskUtils, "utf8");
    expect(utils).toContain(ASAR_FONTS_HOOK);
    expect(utils).toContain(ASAR_FONTS_REGISTER_HOOK);
    expect(fs.readFileSync(fixture.diskModule).equals(loadFontsModule())).toBe(true);
    expect(fontsModuleInHeader(fs.readFileSync(fixture.asarPath))).toBe(true);
    expect(inspectAsarTarget(fixture.asarPath).status).toBe("patched");
  });

  test("a missing unpacked WSL file does not skip the fonts apply", async () => {
    const fixture = bothUnpackedFixture(null, undefined);
    const state = inspectAsarTarget(fixture.asarPath);
    expect(state.status).toBe("pending");
    await expect(patchAsarTool(state, { confirm: async () => true } as any)).rejects.toThrow(/wsl\.js.*not found/);
    const utils = fs.readFileSync(fixture.diskUtils, "utf8");
    expect(utils).toContain(ASAR_FONTS_HOOK);
    expect(utils).toContain(ASAR_FONTS_REGISTER_HOOK);
    expect(fs.readFileSync(fixture.diskModule).equals(loadFontsModule())).toBe(true);
    expect(fontsModuleInHeader(fs.readFileSync(fixture.asarPath))).toBe(true);
    expect(inspectAsarTarget(fixture.asarPath).status).toBe("pending");
  });

  test("a missing unpacked utils file fails after the WSL apply", async () => {
    const fixture = bothUnpackedFixture(wslJsAround(oldText), null);
    const state = inspectAsarTarget(fixture.asarPath);
    expect(state.status).toBe("pending");
    await expect(patchAsarTool(state, { confirm: async () => true } as any)).rejects.toThrow(/utils\.js.*not found/);
    expect(fs.readFileSync(fixture.diskWsl, "utf8")).toContain(newText);
    expect(fs.existsSync(fixture.diskUtils)).toBe(false);
    expect(inspectAsarTarget(fixture.asarPath).status).toBe("pending");
  });

  test("an unpacked module missing from the header stays pending until apply", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-patch-header-")));
    const asarPath = path.join(root, "app.asar");
    const utilsText = `async function invokeWindowLoadUrl(url) {\n  ${ASAR_FONTS_ANCHOR}\n  ${ASAR_FONTS_HOOK}\n  ${ASAR_FONTS_REGISTER_HOOK}\n}\n`;
    fs.writeFileSync(asarPath, buildAsar([
      { path: "dist/wsl.js", content: Buffer.from(wslJsAround(newText), "utf8") },
      { path: "dist/utils.js", content: Buffer.from(utilsText, "utf8"), unpacked: true },
    ]));
    const diskUtils = path.join(`${asarPath}.unpacked`, "dist", "utils.js");
    fs.mkdirSync(path.dirname(diskUtils), { recursive: true });
    fs.writeFileSync(diskUtils, utilsText);
    const diskModule = path.join(`${asarPath}.unpacked`, "dist", "customFonts.js");
    fs.writeFileSync(diskModule, loadFontsModule());

    const pending = inspectAsarTarget(asarPath);
    expect(pending.status).toBe("pending");
    expect(pending.sites).toHaveLength(1);
    expect(applyFontsToUnpacked(asarPath)).not.toBeNull();
    expect(inspectAsarTarget(asarPath).status).toBe("patched");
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

// The app.asar target is offered on every platform: the WSL fix only applies
// where dist/wsl.js exists, the fonts fix applies everywhere.
describe("toolOfferedOnPlatform (app.asar offered everywhere)", () => {
  test("the asar tool is offered on darwin, linux and win32", () => {
    expect(toolOfferedOnPlatform(ASAR_TOOL, "darwin")).toBe(true);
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