import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  applyWslFix,
  applyFonts,
  inspectFonts,
  ASAR_FONTS_FILE,
  ASAR_FONTS_ANCHOR,
  ASAR_FONTS_HOOK,
  ASAR_FONTS_REGISTER_HOOK,
  fontsModuleMatches,
  inspectWslFix,
  loadFixSnippets,
  loadFontsModule,
  parseAsar,
  readFileFromAsar,
  repackAsar,
  applyWslFixToUnpacked,
  applyFontsToUnpacked,
  fontsModuleInHeader,

} from "../lib/asar.ts";

function sha256(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

interface AsarFileSpec {
  path: string;
  content: Buffer;
  integrity?: boolean;
  unpacked?: boolean;
}

// Builds a synthetic app.asar image in the same layout the repacker produces:
// pickle header (4, headerSize, payloadSize, jsonLen) + JSON + zero padding
// + concatenated file blobs.
export function buildAsar(files: AsarFileSpec[]): Buffer {
  const header: { files: Record<string, unknown> } = { files: {} };
  const entries: Array<{ node: Record<string, unknown>; content: Buffer }> = [];
  for (const spec of files) {
    const parts = spec.path.split("/");
    let node = header as Record<string, unknown>;
    for (let i = 0; i < parts.length - 1; i++) {
      node.files = (node.files ?? {}) as Record<string, unknown>;
      const dirKey = parts[i]!;
      node.files[dirKey] = node.files[dirKey] ?? { files: {} };
      node = node.files[dirKey] as Record<string, unknown>;
    }
    const fileNode: Record<string, unknown> = { size: spec.content.length };
    if (spec.unpacked) {
      fileNode.unpacked = true;
    }
    if (spec.integrity) {
      const blockSize = 4 * 1024 * 1024;
      fileNode.integrity = { algorithm: "SHA256", hash: sha256(spec.content), blockSize, blocks: [sha256(spec.content)] };
    }
    (node.files as Record<string, unknown>)[parts[parts.length - 1]!] = fileNode;
    entries.push({ node: fileNode, content: spec.content });
  }
  let cursor = 0;
  for (const entry of entries) {
    if (entry.node.unpacked === true) {
      // Unpacked files carry no offset and no blob inside the image.
      continue;
    }
    entry.node.offset = String(cursor);
    cursor += entry.content.length;
  }
  const json = JSON.stringify(header);
  const jsonLen = Buffer.byteLength(json, "utf8");
  const payloadSize = Math.ceil((4 + jsonLen) / 4) * 4;
  const headerSize = payloadSize + 4;
  const dataStart = 8 + headerSize;
  const out = Buffer.alloc(dataStart + cursor);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerSize, 4);
  out.writeUInt32LE(payloadSize, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.write(json, 16, jsonLen, "utf8");
  let offset = 0;
  for (const entry of entries) {
    if (entry.node.unpacked === true) {
      // Unpacked files carry no blob inside the image.
      continue;
    }
    entry.content.copy(out, dataStart + offset);
    offset += entry.content.length;
  }
  return out;
}

export function wslJsAround(snippet: string): Buffer {
  return Buffer.from(
    `// some module preamble\n${snippet}\n// trailing module code\nfunction other() { return 1; }\n`,
    "utf8",
  );
}

describe("asar WSL fix", () => {
  const { oldText, newText } = loadFixSnippets();

  function syntheticAsar(wslContent: Buffer): Buffer {
    return buildAsar([
      { path: "dist/wsl.js", content: wslContent, integrity: true },
      { path: "dist/other.js", content: Buffer.from("// untouched\n", "utf8"), integrity: true },
      { path: "package.json", content: Buffer.from('{"name":"antigravity"}\n', "utf8") },
    ]);
  }

  test("inspect: original, patched, upstream-changed, ambiguous, missing file", () => {
    expect(inspectWslFix(syntheticAsar(wslJsAround(oldText))).state).toBe("original");
    expect(inspectWslFix(syntheticAsar(wslJsAround(newText))).state).toBe("patched");
    expect(inspectWslFix(syntheticAsar(Buffer.from("function unrelated() {}\n", "utf8"))).state).toBe("upstream-changed");
    expect(inspectWslFix(syntheticAsar(wslJsAround(oldText + "\n" + oldText))).state).toBe("ambiguous");
    expect(inspectWslFix(buildAsar([{ path: "dist/other.js", content: Buffer.from("x\n", "utf8") }])).state).toBe("no-wsl-js");
  });

  test("apply: replaces the snippet, keeps other files, recomputes integrity", () => {
    const original = syntheticAsar(wslJsAround(oldText));
    const result = applyWslFix(original);
    const parsed = parseAsar(result.out);

    const wsl = readFileFromAsar(result.out, parsed, "dist/wsl.js")!;
    expect(wsl.toString("utf8")).toContain(newText);
    expect(wsl.toString("utf8")).not.toContain(oldText);
    // Surrounding module content survived.
    expect(wsl.toString("utf8")).toContain("// some module preamble");
    expect(wsl.toString("utf8")).toContain("function other() { return 1; }");

    const other = readFileFromAsar(result.out, parsed, "dist/other.js")!;
    expect(other.toString("utf8")).toBe("// untouched\n");
    const pkg = readFileFromAsar(result.out, parsed, "package.json")!;
    expect(pkg.toString("utf8")).toBe('{"name":"antigravity"}\n');

    // Integrity recomputed for the replaced file and still valid.
    const header = JSON.parse(JSON.stringify(parsed.header)) as {
      files: { dist: { files: { "wsl.js": { integrity: { hash: string; blocks: string[]; blockSize: number } } } } };
    };
    const wslIntegrity = header.files.dist.files["wsl.js"].integrity;
    expect(wslIntegrity.hash).toBe(sha256(wsl));
    expect(wslIntegrity.blocks[0]).toBe(sha256(wsl));

    // Idempotent: the fixed image inspects as patched, and applying again fails loudly.
    expect(inspectWslFix(result.out).state).toBe("patched");
    expect(() => applyWslFix(result.out)).toThrow(/patched/);
  });

  test("apply: refuses when the upstream pattern is gone", () => {
    const original = syntheticAsar(Buffer.from("function isServerInstalled(distro, version) { return true; }\n", "utf8"));
    expect(() => applyWslFix(original)).toThrow(/upstream-changed/);
  });

  test("parse: rejects garbage", () => {
    expect(() => parseAsar(Buffer.alloc(8))).toThrow(/pickle|too small|malformed/);
    const bad = Buffer.alloc(64);
    bad.writeUInt32LE(4, 0);
    bad.writeUInt32LE(999999, 4); // header size beyond the buffer
    expect(() => parseAsar(bad)).toThrow(/malformed/);
  });

  // F2 red-first: a truncated image must throw, not clamp silently and let
  // repackAsar rewrite node.size with the clamped length (corrupt repack).
  test("parse: rejects a truncated image (file larger than the data)", () => {
    const full = syntheticAsar(wslJsAround(oldText));
    const truncated = full.subarray(0, full.length - 64);
    expect(() => parseAsar(truncated)).toThrow(/truncated|past the end/);
    expect(() => repackAsar(truncated, new Map())).toThrow(/truncated|past the end/);
  });

  // F1 red-first: an unpacked dist/wsl.js node must report "unpacked"
  // (not "no-wsl-js"), and the fix must apply to the on-disk file.
  test("inspect: an unpacked dist/wsl.js reports the unpacked state", () => {
    const unpackedAsar = buildAsar([
      { path: "dist/wsl.js", content: wslJsAround(oldText), unpacked: true },
      { path: "dist/other.js", content: Buffer.from("// untouched\n", "utf8") },
    ]);
    const inspection = inspectWslFix(unpackedAsar);
    expect(inspection.state).toBe("unpacked");
    expect(inspection.detail).toContain("app.asar.unpacked");
  });

  test("unpacked: applies the fix to the on-disk file and backs it up", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-asar-")));
    const asarPath = path.join(root, "app.asar");
    fs.writeFileSync(asarPath, buildAsar([{ path: "dist/wsl.js", content: wslJsAround(oldText), unpacked: true }]));
    const diskFile = path.join(`${asarPath}.unpacked`, "dist", "wsl.js");
    fs.mkdirSync(path.dirname(diskFile), { recursive: true });
    fs.writeFileSync(diskFile, wslJsAround(oldText));

    const result = applyWslFixToUnpacked(asarPath);
    expect(result).not.toBeNull();
    expect(result!.backup).toBeTruthy();
    expect(fs.existsSync(result!.backup)).toBe(true);
    const text = fs.readFileSync(diskFile, "utf8");
    expect(text).toContain(newText);
    expect(text).not.toContain(oldText);
    // Surrounding module content survived.
    expect(text).toContain("// some module preamble");
    expect(text).toContain("function other() { return 1; }");

    // Idempotent: a second application changes nothing.
    const again = applyWslFixToUnpacked(asarPath);
    expect(again!.changes).toHaveLength(0);
  });

  test("unpacked: a missing on-disk file reports null instead of throwing", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-asar-")));
    const asarPath = path.join(root, "app.asar");
    fs.writeFileSync(asarPath, buildAsar([{ path: "dist/wsl.js", content: wslJsAround(oldText), unpacked: true }]));
    expect(applyWslFixToUnpacked(asarPath)).toBeNull();
  });
});

describe("asar fonts fix", () => {
  function utilsJs(hooked: boolean): string {
    const base = `async function invokeWindowLoadUrl(url) {\n  if (!url) return;\n${ASAR_FONTS_ANCHOR}\n  await hubWcv.webContents.executeJavaScript("console.log('loaded')");\n}\n`;
    return hooked ? base.replace(ASAR_FONTS_ANCHOR, `${ASAR_FONTS_ANCHOR}\n${ASAR_FONTS_HOOK}\n${ASAR_FONTS_REGISTER_HOOK}`) : base;
  }

  function syntheticAsar(utilsText: string, withFontsModule: boolean): Buffer {
    const files: AsarFileSpec[] = [
      { path: "dist/utils.js", content: Buffer.from(utilsText, "utf8"), integrity: true },
      { path: "dist/wsl.js", content: Buffer.from("function isServerInstalled() { return true; }\n", "utf8") },
    ];
    if (withFontsModule) {
      files.push({ path: "dist/customFonts.js", content: Buffer.from("// fonts module\n", "utf8") });
    }
    return buildAsar(files);
  }

  test("inspect: original, patched, upstream-changed, ambiguous", () => {
    expect(inspectFonts(syntheticAsar(utilsJs(false), false)).state).toBe("original");
    expect(inspectFonts(syntheticAsar(utilsJs(true), true)).state).toBe("patched");
    expect(inspectFonts(syntheticAsar("async function invokeWindowLoadUrl(url) { await loadURL(url); }\n", false)).state).toBe("upstream-changed");
    const doubleHook = utilsJs(false).replace(ASAR_FONTS_ANCHOR, `${ASAR_FONTS_ANCHOR}\n${ASAR_FONTS_HOOK}\n${ASAR_FONTS_ANCHOR}`);
    expect(inspectFonts(syntheticAsar(doubleHook, true)).state).toBe("ambiguous");
  });

  test("inspect: apply-only and register-only hooks remain pending", () => {
    const applyOnly = utilsJs(false).replace(ASAR_FONTS_ANCHOR, `${ASAR_FONTS_ANCHOR}\n${ASAR_FONTS_HOOK}`);
    const registerOnly = utilsJs(false).replace(ASAR_FONTS_ANCHOR, `${ASAR_FONTS_ANCHOR}\n${ASAR_FONTS_REGISTER_HOOK}`);
    expect(inspectFonts(syntheticAsar(applyOnly, true)).state).toBe("original");
    expect(inspectFonts(syntheticAsar(registerOnly, true)).state).toBe("original");
    expect(inspectFonts(syntheticAsar(utilsJs(true), true)).state).toBe("patched");
    const result = applyFonts(syntheticAsar(applyOnly, true));
    const utils = readFileFromAsar(result.out, parseAsar(result.out), ASAR_FONTS_FILE)!.toString("utf8");
    expect(utils.split(ASAR_FONTS_HOOK)).toHaveLength(2);
    expect(utils.split(ASAR_FONTS_REGISTER_HOOK)).toHaveLength(2);
    expect(inspectFonts(result.out).state).toBe("patched");
    const again = applyFonts(result.out);
    expect(again.changes).toHaveLength(0);
    expect(again.out.equals(result.out)).toBe(true);
  });

  test("apply: inserts the hook exactly once and adds dist/customFonts.js", () => {
    const original = syntheticAsar(utilsJs(false), false);
    const result = applyFonts(original);
    const parsed = parseAsar(result.out);
    const utils = readFileFromAsar(result.out, parsed, "dist/utils.js")!.toString("utf8");
    expect(utils.split(ASAR_FONTS_HOOK).length - 1).toBe(1);
    expect(utils).toContain(ASAR_FONTS_ANCHOR);
    const fontsModule = readFileFromAsar(result.out, parsed, "dist/customFonts.js");
    expect(fontsModule).not.toBeNull();
    // Idempotent: a second application has no changes and preserves the image.
    expect(inspectFonts(result.out).state).toBe("patched");
    expect(fontsModuleMatches(result.out)).toBe(true);
    expect(utils).toContain(ASAR_FONTS_REGISTER_HOOK);
    const again = applyFonts(result.out);
    expect(again.changes).toHaveLength(0);
    expect(again.out.equals(result.out)).toBe(true);
  });

  test("apply: migrates the legacy global-style block without stale hooks", () => {
    const legacy = `async function invokeWindowLoadUrl(win, url) {\n    try {\n${ASAR_FONTS_ANCHOR}\n        try {\n            const wc = win.webContents;\n            wc.executeJavaScript(\`var s=document.createElement('style');s.id='global-font-fallback';\`);\n        } catch {}\n    }\n    catch (err) {}\n}\n`;
    const result = applyFonts(syntheticAsar(legacy, false));
    const parsed = parseAsar(result.out);
    const utils = readFileFromAsar(result.out, parsed, ASAR_FONTS_FILE)!.toString("utf8");
    expect(utils).not.toContain("global-font-fallback");
    expect(utils).not.toContain("__customFontsHooked");
    expect(utils).not.toContain("span.truncate");
    expect(utils.split(ASAR_FONTS_HOOK)).toHaveLength(2);
    expect(utils.split(ASAR_FONTS_REGISTER_HOOK)).toHaveLength(2);
    expect(() => new Function(utils)).not.toThrow();
  });

  test("apply: migrates quoted var and const legacy hooks", () => {
    const calls = [
      'wc.executeJavaScript("var s=document.createElement(\\"style\\");s.id=\\"global-font-fallback\\";");',
      'wc.executeJavaScript("const s=document.createElement(\\"style\\");s.id=\\"global-font-fallback\\";");',
    ];
    for (const call of calls) {
      const legacy = `async function invokeWindowLoadUrl(win, url) {\n    try {\n${ASAR_FONTS_ANCHOR}\n        try {\n            const wc = win.webContents;\n            ${call}\n        } catch {}\n    }\n    catch (err) {}\n}\n`;
      const result = applyFonts(syntheticAsar(legacy, false));
      const utils = readFileFromAsar(result.out, parseAsar(result.out), ASAR_FONTS_FILE)!.toString("utf8");
      expect(utils).not.toContain("global-font-fallback");
      expect(utils.split(ASAR_FONTS_HOOK)).toHaveLength(2);
      expect(utils.split(ASAR_FONTS_REGISTER_HOOK)).toHaveLength(2);
      expect(() => new Function(utils)).not.toThrow();
    }
  });

  test("apply: migrates every legacy spelling and preserves the loadURL catch", () => {
    const calls = [
      "wc.executeJavaScript(`var s=document.createElement('style');s.id='global-font-fallback';`);",
      'wc.executeJavaScript("var s=document.createElement(\\"style\\");s.id=\\"global-font-fallback\\";");',
      'wc.executeJavaScript("const s=document.createElement(\\"style\\");s.id=\\"global-font-fallback\\";");',
    ];
    for (const call of calls) {
      const legacy = `async function invokeWindowLoadUrl(win, url) {\n    try {\n${ASAR_FONTS_ANCHOR}\n        try {\n            const wc = win.webContents;\n            ${call}\n        } catch {}\n        try {\n            const wc = win.webContents;\n            if (wc && !wc.__customFontsHooked) {\n                wc.__customFontsHooked = true;\n                wc.on("did-finish-load", () => { require("./customFonts").applyToWindow(win); });\n            }\n        } catch {}\n    }\n    catch (err) {\n        console.warn("preserved loadURL catch");\n    }\n}\n`;
      const result = applyFonts(syntheticAsar(legacy, false));
      const utils = readFileFromAsar(result.out, parseAsar(result.out), ASAR_FONTS_FILE)!.toString("utf8");
      expect(utils).toContain("catch (err)");
      expect(utils).toContain('console.warn("preserved loadURL catch")');
      expect(utils).not.toContain("did-finish-load");
      expect(utils).not.toContain("__customFontsHooked");
      expect(utils).not.toContain("global-font-fallback");
      expect(utils.split(ASAR_FONTS_HOOK)).toHaveLength(2);
      expect(utils.split(ASAR_FONTS_REGISTER_HOOK)).toHaveLength(2);
      expect(() => new Function(utils)).not.toThrow();
      expect(applyFonts(result.out).changes).toHaveLength(0);
    }
  });

  test("apply: rejects ambiguous and incomplete legacy blocks", () => {
    const block = (declaration: string) => `        try {\n            const wc = win.webContents;\n            wc.executeJavaScript(\`${declaration} s=document.createElement('style');s.id='global-font-fallback';\`);\n        } catch {}`;
    const ambiguous = `async function invokeWindowLoadUrl(win, url) {\n    try {\n${ASAR_FONTS_ANCHOR}\n${block("var")}\n${block("const")}\n    }\n    catch (err) {}\n}\n`;
    expect(() => applyFonts(syntheticAsar(ambiguous, false))).toThrow(/ambiguous/);
    const missing = `async function invokeWindowLoadUrl(win, url) {\n    try {\n${ASAR_FONTS_ANCHOR}\n        // global-font-fallback\n    }\n    catch (err) {}\n}\n`;
    expect(() => applyFonts(syntheticAsar(missing, false))).toThrow(/upstream-changed/);
    const noCatch = `async function invokeWindowLoadUrl(win, url) {\n    try {\n${ASAR_FONTS_ANCHOR}\n${block("var")}\n}\n`;
    expect(() => applyFonts(syntheticAsar(noCatch, false))).toThrow(/upstream-changed/);
  });

  test("apply: refuses when the loadURL anchor is gone", () => {
    const original = syntheticAsar("async function invokeWindowLoadUrl(url) { await loadURL(url); }\n", false);
    expect(() => applyFonts(original)).toThrow(/upstream-changed/);
  });

  test("unpacked: adds a missing customFonts module to the asar header", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-asar-header-")));
    const asarPath = path.join(root, "app.asar");
    const utilsText = utilsJs(false);
    fs.writeFileSync(asarPath, buildAsar([
      { path: "dist/utils.js", content: Buffer.from(utilsText, "utf8"), unpacked: true },
      { path: "dist/wsl.js", content: Buffer.from("function isServerInstalled() { return true; }\n", "utf8") },
    ]));
    const diskUtils = path.join(`${asarPath}.unpacked`, "dist", "utils.js");
    fs.mkdirSync(path.dirname(diskUtils), { recursive: true });
    fs.writeFileSync(diskUtils, utilsText);
    expect(fontsModuleInHeader(fs.readFileSync(asarPath))).toBe(false);

    const result = applyFontsToUnpacked(asarPath);
    expect(result).not.toBeNull();
    expect(result!.asarBackup).toBeTruthy();
    expect(fs.existsSync(result!.asarBackup!)).toBe(true);
    expect(fontsModuleInHeader(fs.readFileSync(asarPath))).toBe(true);
    const parsed = parseAsar(fs.readFileSync(asarPath));
    const node = parsed.header.files!.dist!.files!["customFonts.js"]!;
    expect(node.unpacked).toBe(true);
    expect(node.size).toBe(loadFontsModule().length);
    expect(node.offset).toBeUndefined();
    expect(fontsModuleMatches(fs.readFileSync(asarPath), asarPath)).toBe(true);
    const diskModule = path.join(`${asarPath}.unpacked`, "dist", "customFonts.js");
    expect(fs.readFileSync(diskModule).equals(loadFontsModule())).toBe(true);
    expect(applyFontsToUnpacked(asarPath)!.changes).toHaveLength(0);
  });

  test("unpacked: preserves an existing unpacked module header", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-asar-existing-")));
    const asarPath = path.join(root, "app.asar");
    const utilsText = utilsJs(true);
    const moduleSource = loadFontsModule();
    fs.writeFileSync(asarPath, buildAsar([
      { path: "dist/utils.js", content: Buffer.from(utilsText), unpacked: true },
      { path: "dist/customFonts.js", content: moduleSource, unpacked: true },
    ]));
    const diskUtils = path.join(`${asarPath}.unpacked`, "dist", "utils.js");
    const diskModule = path.join(`${asarPath}.unpacked`, "dist", "customFonts.js");
    fs.mkdirSync(path.dirname(diskUtils), { recursive: true });
    fs.writeFileSync(diskUtils, utilsText);
    fs.writeFileSync(diskModule, moduleSource);
    const before = fs.readFileSync(asarPath);
    expect(applyFontsToUnpacked(asarPath)!.changes).toHaveLength(0);
    expect(fs.readFileSync(asarPath).equals(before)).toBe(true);
  });

  test("apply: packed utils preserves an unpacked module node", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-asar-packed-utils-")));
    const asarPath = path.join(root, "app.asar");
    const moduleSource = loadFontsModule();
    fs.writeFileSync(asarPath, buildAsar([
      { path: "dist/utils.js", content: Buffer.from(utilsJs(false)), integrity: true },
      { path: "dist/customFonts.js", content: moduleSource, unpacked: true },
    ]));
    const diskModule = path.join(`${asarPath}.unpacked`, "dist", "customFonts.js");
    fs.mkdirSync(path.dirname(diskModule), { recursive: true });
    fs.writeFileSync(diskModule, moduleSource);
    const result = applyFonts(fs.readFileSync(asarPath), asarPath);
    const parsed = parseAsar(result.out);
    const node = parsed.header.files!.dist!.files!["customFonts.js"]!;
    expect(node.unpacked).toBe(true);
    expect(node.offset).toBeUndefined();
    expect(fontsModuleMatches(result.out, asarPath)).toBe(true);
    const utils = readFileFromAsar(result.out, parsed, ASAR_FONTS_FILE)!.toString("utf8");
    expect(utils.split(ASAR_FONTS_HOOK)).toHaveLength(2);
    expect(utils.split(ASAR_FONTS_REGISTER_HOOK)).toHaveLength(2);
    expect(applyFonts(result.out, asarPath).changes).toHaveLength(0);
  });
});

describe("repackAsar additions", () => {
  test("replaces an existing addition without duplicating its header node", () => {
    const original = buildAsar([
      { path: "dist/customFonts.js", content: Buffer.from("// old\n"), integrity: true },
      { path: "package.json", content: Buffer.from("{}\n") },
    ]);
    const replacement = Buffer.from("// new module\n");
    const out = repackAsar(original, new Map(), new Map([["dist/customFonts.js", replacement]]));
    const parsed = parseAsar(out);
    expect(readFileFromAsar(out, parsed, "dist/customFonts.js")!.equals(replacement)).toBe(true);
    const node = parsed.header.files!.dist!.files!["customFonts.js"]!;
    expect(node.integrity!.hash).toBe(sha256(replacement));
    expect(Object.keys(parsed.header.files!.dist!.files!)).toContain("customFonts.js");
  });

  test("keeps an existing unpacked addition unpacked", () => {
    const original = buildAsar([
      { path: "dist/customFonts.js", content: Buffer.from("old"), unpacked: true },
      { path: "package.json", content: Buffer.from("{}\n") },
    ]);
    const replacement = Buffer.from("new module");
    const out = repackAsar(original, new Map(), new Map([["dist/customFonts.js", replacement]]));
    const parsed = parseAsar(out);
    const node = parsed.header.files!.dist!.files!["customFonts.js"]!;
    expect(node.unpacked).toBe(true);
    expect(node.size).toBe(replacement.length);
    expect(node.offset).toBeUndefined();
    expect(readFileFromAsar(out, parsed, "dist/customFonts.js")).toBeNull();
  });

  test("adds new files with integrity and leaves existing files untouched", () => {
    const original = buildAsar([
      { path: "dist/utils.js", content: Buffer.from("const x = 1;\n", "utf8"), integrity: true },
      { path: "package.json", content: Buffer.from('{"name":"app"}\n', "utf8") },
    ]);
    const additions = new Map([["dist/customFonts.js", Buffer.from("// new module\n", "utf8")]]);
    const out = repackAsar(original, new Map(), additions);
    const parsed = parseAsar(out);
    const utils = readFileFromAsar(out, parsed, "dist/utils.js")!;
    expect(utils.toString("utf8")).toBe("const x = 1;\n");
    const added = readFileFromAsar(out, parsed, "dist/customFonts.js")!;
    expect(added.toString("utf8")).toBe("// new module\n");
    const header = JSON.parse(JSON.stringify(parsed.header)) as {
      files: { dist: { files: Record<string, { integrity?: { hash: string } }> } };
    };
    expect(header.files.dist.files["customFonts.js"].integrity!.hash).toBe(sha256(added));
  });
});

// Real-binary round trip: applying the fix to the untouched app.asar backup
// must reproduce the deployed (fixed) app.asar byte-for-byte. Skipped when
// the WSL-mounted Windows install is absent.
const ASAR_ROOT = "/mnt/c/Users/me/scoop/apps/antigravity";

function findRealAsars(): { orig: string; deployed: string } | null {
  try {
    for (const version of fs.readdirSync(ASAR_ROOT)) {
      const orig = path.join(ASAR_ROOT, version, "resources", "app.asar.orig");
      const deployed = path.join(ASAR_ROOT, version, "resources", "app.asar");
      if (fs.existsSync(orig) && fs.existsSync(deployed)) {
        return { orig, deployed };
      }
    }
  } catch {
    // no WSL-mounted Windows install
  }
  return null;
}

const real = findRealAsars();
const maybeReal = real === null ? describe.skip : describe;
maybeReal("real app.asar", () => {
  test("applyWslFix(app.asar.orig) reproduces the deployed app.asar byte-for-byte", () => {
    const origData = fs.readFileSync(real!.orig);
    expect(inspectWslFix(origData).state).toBe("original");
    const result = applyWslFix(origData);
    const deployed = fs.readFileSync(real!.deployed);
    expect(result.out.equals(deployed)).toBe(true);
  });

  test("the deployed app.asar inspects as patched", () => {
    expect(inspectWslFix(fs.readFileSync(real!.deployed)).state).toBe("patched");
  });
});
