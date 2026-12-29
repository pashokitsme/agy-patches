// The Antigravity app.asar target: the Windows Electron hub re-downloads the
// ~240 MB WSL language server on every launch when its installed-check
// (`dist/wsl.js` -> `isServerInstalled`) mistakes a transient wsl.exe failure
// for a missing file, overwriting our patched binary. The fix replaces that
// function body with a version that distinguishes a clean `test -x` miss
// (exit 1, empty stderr) from wsl.exe-level errors (exit 255), retries once,
// and falls back to a UNC stat over \\wsl.localhost.
//
// The fix is stored as an OLD -> NEW snippet pair (fixes/), not a whole-file
// replacement, so it survives app updates that touch other parts of wsl.js.
// Repacking mirrors the asar format: pickle header (4-byte prefix, header
// size, payload size, JSON length), concatenated file blobs, and per-file
// SHA256 integrity (hash + 4 MiB blocks) recomputed for replaced files.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { backupTarget, writeAtomic } from "./atomic.ts";
import type { GatePattern } from "./arm64.ts";
import type { ToolDefinition } from "./tool.ts";

export const ASAR_WSL_FILE = "dist/wsl.js";
export const ASAR_FONTS_FILE = "dist/utils.js";
export const ASAR_FONTS_MODULE = "dist/customFonts.js";
// The hook is inserted immediately after the loadURL anchor in dist/utils.js.
export const ASAR_FONTS_ANCHOR = "        await win.loadURL(url);";
export const ASAR_FONTS_HOOK = '        try { require("./customFonts").applyToWindow(win); } catch { /* custom fonts are best-effort */ }';
export const ASAR_FONTS_REGISTER_HOOK = 'try { require("./customFonts").register(); } catch { /* custom fonts are best-effort */ }';
export const ASAR_FONTS_REGISTER_ANCHOR = 'const customWindowControls_1 = require("./customWindowControls");';
const LEGACY_FONTS_MARKERS = ["global-font-fallback", "__customFontsHooked", "span.truncate"];
const LEGACY_FONTS_START_RE = /(?:^|\n)([ \t]*)try \{\r?\n\1 {4}const wc = win\.webContents;\r?\n\1 {4}wc\.executeJavaScript\((?:`var s=|`const s=|"var s=|"const s=)/g;
const LEGACY_FONTS_OUTER_END_RE = /^ {4}\}\r?\n {4}catch \(err\)/m;

const FIXES_DIR = path.join(import.meta.dir, "..", "fixes");

export interface AsarIntegrity {
  algorithm?: string;
  hash?: string;
  blockSize?: number;
  blocks?: string[];
}

interface AsarNode {
  files?: Record<string, AsarNode>;
  size?: number;
  offset?: string;
  unpacked?: boolean;
  integrity?: AsarIntegrity;
}

interface PackedFile {
  node: AsarNode;
  path: string;
}

export interface ParsedAsar {
  header: AsarNode;
  dataStart: number;
}

export function parseAsar(data: Buffer): ParsedAsar {
  if (data.length < 16 || data.readUInt32LE(0) !== 4) {
    throw new Error("asar: bad pickle header");
  }
  const headerSize = data.readUInt32LE(4);
  const jsonLen = data.readUInt32LE(12);
  const dataStart = 8 + headerSize;
  if (jsonLen === 0 || jsonLen > 64 * 1024 * 1024 || 16 + jsonLen > dataStart) {
    throw new Error("asar: malformed header lengths");
  }
  if (dataStart > data.length) {
    throw new Error(`asar: truncated image (header ends at ${dataStart}, data holds ${data.length} bytes)`);
  }
  const header = JSON.parse(data.subarray(16, 16 + jsonLen).toString("utf8")) as AsarNode;
  // Every packed file must fit inside the data section: subarray clamps
  // silently otherwise, and repackAsar would rewrite node.size with the
  // clamped length, "successfully" producing a corrupt image.
  for (const { node, path: filePath } of collectPacked(header)) {
    const start = dataStart + Number(node.offset);
    if (!Number.isFinite(start) || start + node.size! > data.length) {
      throw new Error(
        `asar: truncated image (file '${filePath}' claims offset ${node.offset} + size ${node.size}, ` +
          `data holds ${data.length} bytes)`,
      );
    }
  }
  return { header, dataStart };
}

function collectPacked(header: AsarNode): PackedFile[] {
  const packed: PackedFile[] = [];
  const walk = (node: AsarNode, prefix: string): void => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      const childPath = prefix ? `${prefix}/${name}` : name;
      if (child.files) {
        walk(child, childPath);
      } else if (!child.unpacked && typeof child.size === "number" && child.offset !== undefined) {
        packed.push({ node: child, path: childPath });
      }
    }
  };
  walk(header, "");
  return packed;
}

// Looks up a file node by its asar-internal path; null when absent. Unlike
// collectPacked it also returns unpacked nodes (no offset, content on disk).
function findNode(header: AsarNode, filePath: string): AsarNode | null {
  let node: AsarNode | undefined = header;
  for (const part of filePath.split("/")) {
    node = node.files?.[part];
    if (node === undefined) {
      return null;
    }
  }
  return node;
}

export function readFileFromAsar(data: Buffer, parsed: ParsedAsar, filePath: string): Buffer | null {
  const file = collectPacked(parsed.header).find((entry) => entry.path === filePath);
  if (file === undefined) {
    return null;
  }
  return Buffer.from(data.subarray(parsed.dataStart + Number(file.node.offset), parsed.dataStart + Number(file.node.offset) + file.node.size!));
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) {
    return 0;
  }
  let count = 0;
  let from = 0;
  for (;;) {
    const found = haystack.indexOf(needle, from);
    if (found < 0) {
      return count;
    }
    count++;
    from = found + needle.length;
  }
}

export function loadFixSnippets(): { oldText: string; newText: string } {
  const oldText = fs.readFileSync(path.join(FIXES_DIR, "isServerInstalled.old.js"), "utf8");
  const newText = fs.readFileSync(path.join(FIXES_DIR, "isServerInstalled.new.js"), "utf8");
  return { oldText, newText };
}

export type WslFixState = "original" | "patched" | "upstream-changed" | "ambiguous" | "unpacked" | "no-wsl-js";

export interface WslFixInspection {
  state: WslFixState;
  detail: string;
}

// Classifies the isServerInstalled snippet state inside wsl.js text. Shared
// by the asar inspection (packed content) and the unpacked on-disk file.
export function inspectWslText(text: string): WslFixInspection {
  const { oldText, newText } = loadFixSnippets();
  const oldCount = countOccurrences(text, oldText);
  const newCount = countOccurrences(text, newText);
  if (newCount === 1 && oldCount === 0) {
    return { state: "patched", detail: "isServerInstalled fix present" };
  }
  if (oldCount === 1 && newCount === 0) {
    return { state: "original", detail: "isServerInstalled fix not applied" };
  }
  if (oldCount === 0 && newCount === 0) {
    return { state: "upstream-changed", detail: "isServerInstalled pattern not found (app updated? re-derive fixes/ snippets)" };
  }
  return {
    state: "ambiguous",
    detail: `multiple matches (old=${oldCount}, new=${newCount}) — restore app.asar from the backup and re-derive the fixes/ snippets`,
  };
}

// Inspects the isServerInstalled fix inside dist/wsl.js of an app.asar image.
export function inspectWslFix(data: Buffer): WslFixInspection {
  const parsed = parseAsar(data);
  const content = readFileFromAsar(data, parsed, ASAR_WSL_FILE);
  if (content === null) {
    // An unpacked header node means the file lives on disk next to the image
    // (app.asar.unpacked/), not inside it: report that, not "not found".
    const node = findNode(parsed.header, ASAR_WSL_FILE);
    if (node !== null && node.unpacked === true) {
      return {
        state: "unpacked",
        detail: `${ASAR_WSL_FILE} is unpacked (app.asar.unpacked/); the fix applies to the on-disk file`,
      };
    }
    return { state: "no-wsl-js", detail: `${ASAR_WSL_FILE} not found in app.asar` };
  }
  return inspectWslText(content.toString("utf8"));
}

function sha256(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

// Rebuilds an app.asar image with replacements and optional additions. Existing
// entries keep their positions; new entries are appended with fresh integrity.
// Unpacked files and their on-disk directory are left untouched.
export function repackAsar(
  data: Buffer,
  replacements: Map<string, Buffer>,
  additions: Map<string, Buffer> = new Map(),
  mutateHeader?: (header: AsarNode) => void,
): Buffer {
  const parsed = parseAsar(data);
  mutateHeader?.(parsed.header);
  const packed = collectPacked(parsed.header);
  const packedPaths = new Set(packed.map((entry) => entry.path));
  interface Entry {
    node: AsarNode;
    content: Buffer;
    changed: boolean;
    newFile: boolean;
  }
  const entries: Entry[] = packed.map(({ node, path: filePath }) => {
    const replacement = replacements.get(filePath) ?? additions.get(filePath);
    const start = parsed.dataStart + Number(node.offset);
    const original = Buffer.from(data.subarray(start, start + node.size!));
    return {
      node,
      content: replacement ?? original,
      changed: replacements.has(filePath) || additions.has(filePath),
      newFile: false,
    };
  });

  for (const [filePath, addition] of additions) {
    if (packedPaths.has(filePath)) continue;
    const parts = filePath.split("/");
    if (parts.some((part) => part.length === 0 || part === "." || part === "..")) {
      throw new Error(`asar: unsafe addition path '${filePath}'`);
    }
    let node: AsarNode = parsed.header;
    for (const part of parts.slice(0, -1)) {
      const existing = node.files?.[part];
      if (existing !== undefined && !existing.files) {
        throw new Error(`asar: addition '${filePath}' crosses a file node`);
      }
      node.files = node.files ?? {};
      node = node.files[part] ??= { files: {} };
    }
    const name = parts[parts.length - 1]!;
    const existing = node.files?.[name];
    if (existing !== undefined) {
      if (existing.files !== undefined) {
        throw new Error(`asar: addition '${filePath}' already exists as a directory`);
      }
      if (existing.unpacked === true) {
        // The content belongs to app.asar.unpacked, not to the packed blob.
        existing.size = addition.length;
        delete existing.offset;
        delete existing.integrity;
        continue;
      }
      throw new Error(`asar: addition '${filePath}' already exists as a file`);
    }
    const newNode: AsarNode = { size: addition.length };
    node.files = node.files ?? {};
    node.files[name] = newNode;
    entries.push({ node: newNode, content: replacements.get(filePath) ?? addition, changed: true, newFile: true });
  }

  let cursor = 0;
  const offsets: number[] = [];
  for (const { content } of entries) {
    offsets.push(cursor);
    cursor += content.length;
  }
  entries.forEach(({ node, content, changed, newFile }, index) => {
    node.offset = String(offsets[index]);
    node.size = content.length;
    if (changed && (newFile || node.integrity !== undefined)) {
      const blockSize = node.integrity?.blockSize ?? 4 * 1024 * 1024;
      const blocks: string[] = [];
      for (let offset = 0; offset < content.length; offset += blockSize) {
        blocks.push(sha256(content.subarray(offset, Math.min(offset + blockSize, content.length))));
      }
      node.integrity = { algorithm: "SHA256", hash: sha256(content), blockSize, blocks };
    }
  });

  const newJson = JSON.stringify(parsed.header);
  const newJsonLen = Buffer.byteLength(newJson, "utf8");
  const align4 = (value: number): number => Math.ceil(value / 4) * 4;
  const payloadSize = align4(4 + newJsonLen);
  const newHeaderSize = payloadSize + 4;
  const newDataStart = 8 + newHeaderSize;
  const out = Buffer.alloc(newDataStart + cursor);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(newHeaderSize, 4);
  out.writeUInt32LE(payloadSize, 8);
  out.writeUInt32LE(newJsonLen, 12);
  out.write(newJson, 16, newJsonLen, "utf8");
  entries.forEach(({ content }, index) => content.copy(out, newDataStart + offsets[index]!));
  return out;
}

export interface AsarFixResult {
  out: Buffer;
  changes: Array<{ note: string; before: number; after: number }>;
}

// Applies the isServerInstalled fix to an app.asar image. Throws when the
// snippet is absent, ambiguous, or the file is missing (safe stop).
export function applyWslFix(data: Buffer): AsarFixResult {
  const inspection = inspectWslFix(data);
  if (inspection.state !== "original") {
    throw new Error(`asar fix: ${inspection.state} — ${inspection.detail}`);
  }
  const parsed = parseAsar(data);
  const current = readFileFromAsar(data, parsed, ASAR_WSL_FILE)!;
  const { oldText, newText } = loadFixSnippets();
  const fixedText = current.toString("utf8").replace(oldText, newText);
  const out = repackAsar(data, new Map([[ASAR_WSL_FILE, Buffer.from(fixedText, "utf8")]]));
  return {
    out,
    changes: [{ note: `${ASAR_WSL_FILE}: isServerInstalled hardened against transient wsl.exe errors`, before: current.length, after: Buffer.byteLength(fixedText, "utf8") }],
  };
}

export interface UnpackedFixResult {
  file: string;
  // Backup paths; absent when nothing was changed (already patched).
  backup?: string;
  asarBackup?: string;
  changes: Array<{ note: string; before: number; after: number }>;
}

// Applies the isServerInstalled fix to the on-disk dist/wsl.js of an unpacked
// app.asar (<asarPath>.unpacked/dist/wsl.js): backup, snippet replacement,
// atomic write, and a read-back verification. Returns null when the on-disk
// file is missing (the caller reports the guidance state); throws when the
// snippet is upstream-changed or ambiguous (safe stop).
export function applyWslFixToUnpacked(asarPath: string): UnpackedFixResult | null {
  const file = path.join(`${asarPath}.unpacked`, ASAR_WSL_FILE);
  if (!fs.existsSync(file)) {
    return null;
  }
  const current = fs.readFileSync(file);
  const inspection = inspectWslText(current.toString("utf8"));
  if (inspection.state === "patched") {
    return { file, changes: [] };
  }
  if (inspection.state !== "original") {
    throw new Error(`asar fix: ${inspection.state} — ${inspection.detail}`);
  }
  const { oldText, newText } = loadFixSnippets();
  const fixed = Buffer.from(current.toString("utf8").replace(oldText, newText), "utf8");
  const backup = backupTarget(file);
  writeAtomic(file, fixed);
  if (!fs.readFileSync(file).equals(fixed)) {
    throw new Error(`Patch verification failed: ${file}`);
  }
  return {
    file,
    backup,
    changes: [{ note: `${ASAR_WSL_FILE}: isServerInstalled hardened against transient wsl.exe errors`, before: current.length, after: fixed.length }],
  };
}

export type FontsFixState = "original" | "patched" | "upstream-changed" | "ambiguous" | "unpacked" | "no-utils-js";

export interface FontsFixInspection {
  state: FontsFixState;
  detail: string;
}

// Classifies the custom-fonts hook state inside dist/utils.js text. Shared by
// the packed inspection and the unpacked on-disk file.
export function inspectFontsText(text: string): FontsFixInspection {
  const anchorCount = countOccurrences(text, ASAR_FONTS_ANCHOR);
  const hookCount = countOccurrences(text, ASAR_FONTS_HOOK);
  const registerCount = countOccurrences(text, ASAR_FONTS_REGISTER_HOOK);
  const legacy = text.includes("global-font-fallback") || text.includes("__customFontsHooked") || text.includes("span.truncate");
  if (anchorCount === 0) {
    return { state: "upstream-changed", detail: "loadURL anchor not found in dist/utils.js (app updated? re-derive the hook)" };
  }
  if (anchorCount > 1 || hookCount > 1 || registerCount > 1 || (legacy && hookCount > 1)) {
    return {
      state: "ambiguous",
      detail: `multiple matches (anchor=${anchorCount}, hook=${hookCount}, register=${registerCount}) — restore app.asar from the backup and re-derive the hook`,
    };
  }
  if (legacy) {
    return { state: "original", detail: "legacy global-font-fallback hook requires migration" };
  }
  if (hookCount === 1 && registerCount === 1) {
    return { state: "patched", detail: "custom fonts hooks present" };
  }
  return { state: "original", detail: "custom fonts hook not applied" };
}

// Inspects the custom-fonts hook inside dist/utils.js of an app.asar image.
export function inspectFonts(data: Buffer): FontsFixInspection {
  const parsed = parseAsar(data);
  const content = readFileFromAsar(data, parsed, ASAR_FONTS_FILE);
  if (content === null) {
    const node = findNode(parsed.header, ASAR_FONTS_FILE);
    if (node !== null && node.unpacked === true) {
      return {
        state: "unpacked",
        detail: `${ASAR_FONTS_FILE} is unpacked (app.asar.unpacked/); the fonts fix applies to the on-disk file`,
      };
    }
    return { state: "no-utils-js", detail: `${ASAR_FONTS_FILE} not found in app.asar` };
  }
  return inspectFontsText(content.toString("utf8"));
}

// The hook and its runtime module are separate asar entries. Report a stale or
// missing module as pending even when an earlier hook insertion is present.
export function fontsModuleMatches(data: Buffer, asarPath?: string): boolean {
  const parsed = parseAsar(data);
  const node = findNode(parsed.header, ASAR_FONTS_MODULE);
  if (node === null || node.files !== undefined) return false;
  const moduleSource = loadFontsModule();
  if (node.unpacked === true) {
    if (asarPath === undefined || node.size !== moduleSource.length) return false;
    const moduleFile = path.join(`${asarPath}.unpacked`, ASAR_FONTS_MODULE);
    return fs.existsSync(moduleFile) && fs.readFileSync(moduleFile).equals(moduleSource);
  }
  const content = readFileFromAsar(data, parsed, ASAR_FONTS_MODULE);
  return content !== null && content.equals(moduleSource);
}

export function fontsModuleInHeader(data: Buffer): boolean {
  const parsed = parseAsar(data);
  const node = findNode(parsed.header, ASAR_FONTS_MODULE);
  return node !== null && node.files === undefined;
}

export function loadFontsModule(): Buffer {
  return fs.readFileSync(path.join(FIXES_DIR, "customFonts.js"));
}

function migrateLegacyFontsHook(text: string): string {
  LEGACY_FONTS_START_RE.lastIndex = 0;
  const legacyStarts = [...text.matchAll(LEGACY_FONTS_START_RE)];
  const hasLegacyMarker = LEGACY_FONTS_MARKERS.some((marker) => text.includes(marker));
  if (legacyStarts.length === 0) {
    if (hasLegacyMarker) {
      throw new Error("asar fonts fix: upstream-changed — legacy global-font-fallback block not found");
    }
    return text;
  }
  if (legacyStarts.length > 1) {
    throw new Error("asar fonts fix: ambiguous — multiple legacy global-font-fallback blocks");
  }
  const match = legacyStarts[0]!;
  const start = match.index! + match[0].indexOf("try {");
  const outerEnd = LEGACY_FONTS_OUTER_END_RE.exec(text.slice(start));
  if (outerEnd === null) {
    throw new Error("asar fonts fix: upstream-changed — legacy hook has no enclosing loadURL catch");
  }
  const end = start + outerEnd.index;
  // Remove the complete legacy block, including its second did-finish-load
  // listener, while retaining the enclosing loadURL try/catch. The normal hook
  // insertion below adds the apply and register hooks after the loadURL anchor.
  const fixed = text.slice(0, start) + text.slice(end);
  if (LEGACY_FONTS_MARKERS.some((marker) => fixed.includes(marker))) {
    throw new Error("asar fonts fix: upstream-changed — incomplete legacy global-font-fallback block");
  }
  return fixed;
}

function insertRegisterHook(text: string): string {
  const count = countOccurrences(text, ASAR_FONTS_REGISTER_HOOK);
  if (count > 1) throw new Error("asar fonts fix: ambiguous — multiple custom-fonts register hooks");
  if (count === 1) return text;
  const anchors = [ASAR_FONTS_REGISTER_ANCHOR, '"use strict";'];
  for (const anchor of anchors) {
    const anchorCount = countOccurrences(text, anchor);
    if (anchorCount > 1) throw new Error(`asar fonts fix: ambiguous — multiple ${anchor} anchors`);
    const anchorIndex = text.indexOf(anchor);
    if (anchorIndex < 0) continue;
    const newline = text.indexOf("\n", anchorIndex);
    const lineEnd = newline < 0 ? text.length : newline + 1;
    return text.slice(0, lineEnd) + ASAR_FONTS_REGISTER_HOOK + "\n" + text.slice(lineEnd);
  }
  return ASAR_FONTS_REGISTER_HOOK + "\n" + text;
}

function insertFontsHook(text: string): string {
  let fixed = migrateLegacyFontsHook(text);
  const hookCount = countOccurrences(fixed, ASAR_FONTS_HOOK);
  if (hookCount > 1) throw new Error("asar fonts fix: ambiguous — multiple custom-fonts apply hooks");
  if (hookCount === 0) {
    const anchorIndex = fixed.indexOf(ASAR_FONTS_ANCHOR);
    if (anchorIndex < 0 || fixed.indexOf(ASAR_FONTS_ANCHOR, anchorIndex + 1) >= 0) {
      throw new Error("asar fonts fix: upstream-changed or ambiguous — loadURL anchor");
    }
    const newline = fixed.indexOf("\n", anchorIndex);
    const lineEnd = newline < 0 ? fixed.length : newline + 1;
    fixed = fixed.slice(0, lineEnd) + ASAR_FONTS_HOOK + "\n" + fixed.slice(lineEnd);
  }
  return insertRegisterHook(fixed);
}

// Applies the custom-fonts fix to an app.asar image: inserts the hook after
// the loadURL anchor in dist/utils.js and adds dist/customFonts.js. Throws
// when the anchor is absent, ambiguous, or already patched (safe stop).
export function applyFonts(data: Buffer, asarPath?: string): AsarFixResult {
  const inspection = inspectFonts(data);
  if (inspection.state !== "original" && inspection.state !== "patched") {
    throw new Error(`asar fonts fix: ${inspection.state} — ${inspection.detail}`);
  }
  const parsed = parseAsar(data);
  const current = readFileFromAsar(data, parsed, ASAR_FONTS_FILE)!;
  const fixed = Buffer.from(insertFontsHook(current.toString("utf8")), "utf8");
  const moduleSource = loadFontsModule();
  const moduleNode = findNode(parsed.header, ASAR_FONTS_MODULE);
  const currentModule = readFileFromAsar(data, parsed, ASAR_FONTS_MODULE);
  const unpackedModule = moduleNode?.unpacked === true;
  const utilsChanged = !current.equals(fixed);
  const moduleChanged = unpackedModule
    ? asarPath === undefined
      ? moduleNode!.size !== moduleSource.length
      : !fontsModuleMatches(data, asarPath)
    : currentModule === null || !currentModule.equals(moduleSource);
  if (!utilsChanged && !moduleChanged) return { out: data, changes: [] };

  const replacements = new Map<string, Buffer>();
  const additions = new Map<string, Buffer>();
  let mutateHeader: ((header: AsarNode) => void) | undefined;
  if (utilsChanged) replacements.set(ASAR_FONTS_FILE, fixed);
  if (moduleChanged) {
    if (unpackedModule) {
      if (asarPath !== undefined) {
        const moduleFile = path.join(`${asarPath}.unpacked`, ASAR_FONTS_MODULE);
        fs.mkdirSync(path.dirname(moduleFile), { recursive: true });
        const moduleExists = fs.existsSync(moduleFile);
        if (!moduleExists) fs.writeFileSync(moduleFile, Buffer.alloc(0), { flag: "wx" });
        else backupTarget(moduleFile);
        writeAtomic(moduleFile, moduleSource);
        if (!fs.readFileSync(moduleFile).equals(moduleSource)) throw new Error(`Patch verification failed: ${moduleFile}`);
      }
      mutateHeader = (header) => {
        const node = findNode(header, ASAR_FONTS_MODULE);
        if (node === null || node.unpacked !== true) throw new Error("asar fonts fix: unpacked module header changed");
        node.size = moduleSource.length;
        delete node.offset;
        delete node.integrity;
      };
    } else if (moduleNode === null) {
      additions.set(ASAR_FONTS_MODULE, moduleSource);
    } else {
      replacements.set(ASAR_FONTS_MODULE, moduleSource);
    }
  }
  const out = repackAsar(data, replacements, additions, mutateHeader);
  const changes: AsarFixResult["changes"] = [];
  if (utilsChanged) {
    changes.push({ note: `${ASAR_FONTS_FILE}: custom fonts hook and startup registration installed`, before: current.length, after: fixed.length });
  }
  if (moduleChanged) {
    changes.push({
      note: `${ASAR_FONTS_MODULE}: runtime font injector ${currentModule === null && !unpackedModule ? "added" : "updated"}`,
      before: currentModule?.length ?? 0,
      after: moduleSource.length,
    });
  }
  return { out, changes };
}

// Returns a rebuilt image when the module header is missing or a packed module
// is stale. An on-disk module is represented by an unpacked node, not duplicated
// as a packed blob. Existing unpacked nodes remain untouched.
function ensureFontsModuleHeader(asarData: Buffer, moduleSource: Buffer): Buffer | null {
  const parsed = parseAsar(asarData);
  const moduleNode = findNode(parsed.header, ASAR_FONTS_MODULE);
  if (moduleNode?.files !== undefined) {
    throw new Error(`asar fonts fix: ${ASAR_FONTS_MODULE} header node is a directory`);
  }
  if (moduleNode?.unpacked === true) {
    if (moduleNode.size === moduleSource.length) return null;
    return repackAsar(asarData, new Map(), new Map(), (header) => {
      const node = findNode(header, ASAR_FONTS_MODULE);
      if (node === null || node.unpacked !== true) throw new Error("asar fonts fix: unpacked module header changed");
      node.size = moduleSource.length;
      delete node.offset;
      delete node.integrity;
    });
  }
  if (moduleNode !== null) {
    const current = readFileFromAsar(asarData, parsed, ASAR_FONTS_MODULE);
    if (current !== null && current.equals(moduleSource)) return null;
    return repackAsar(asarData, new Map([[ASAR_FONTS_MODULE, moduleSource]]));
  }
  return repackAsar(asarData, new Map(), new Map(), (header) => {
    const parts = ASAR_FONTS_MODULE.split("/");
    let node = header;
    for (const part of parts.slice(0, -1)) {
      const existing = node.files?.[part];
      if (existing !== undefined && existing.files === undefined) {
        throw new Error(`asar fonts fix: ${ASAR_FONTS_MODULE} header crosses a file node`);
      }
      node.files ??= {};
      node = node.files[part] ??= { files: {} };
    }
    const name = parts[parts.length - 1]!;
    if (node.files?.[name] !== undefined) {
      throw new Error(`asar fonts fix: ${ASAR_FONTS_MODULE} header already exists`);
    }
    node.files ??= {};
    node.files[name] = { unpacked: true, size: moduleSource.length };
  });
}

// Applies the custom-fonts fix to the on-disk dist/utils.js of an unpacked
// app.asar and writes dist/customFonts.js next to it. The app.asar header is
// updated atomically so the on-disk module is discoverable by Electron.
// Returns null when the on-disk utils.js is missing; throws on unsafe states.
export function applyFontsToUnpacked(asarPath: string): UnpackedFixResult | null {
  const utilsFile = path.join(`${asarPath}.unpacked`, ASAR_FONTS_FILE);
  const moduleFile = path.join(`${asarPath}.unpacked`, ASAR_FONTS_MODULE);
  if (!fs.existsSync(utilsFile)) return null;
  const asarData = fs.readFileSync(asarPath);
  const current = fs.readFileSync(utilsFile);
  const inspection = inspectFontsText(current.toString("utf8"));
  if (inspection.state !== "original" && inspection.state !== "patched") {
    throw new Error(`asar fonts fix: ${inspection.state} — ${inspection.detail}`);
  }
  const fixed = Buffer.from(insertFontsHook(current.toString("utf8")), "utf8");
  const moduleSource = loadFontsModule();
  const moduleExists = fs.existsSync(moduleFile);
  const currentModule = moduleExists ? fs.readFileSync(moduleFile) : null;
  const utilsChanged = !current.equals(fixed);
  const moduleChanged = currentModule === null || !currentModule.equals(moduleSource);
  const headerOut = ensureFontsModuleHeader(asarData, moduleSource);
  const headerChanged = headerOut !== null && !headerOut.equals(asarData);
  if (!utilsChanged && !moduleChanged && !headerChanged) return { file: utilsFile, changes: [] };

  let backup: string | undefined;
  let asarBackup: string | undefined;
  if (utilsChanged) {
    backup = backupTarget(utilsFile);
    writeAtomic(utilsFile, fixed);
    if (!fs.readFileSync(utilsFile).equals(fixed)) throw new Error(`Patch verification failed: ${utilsFile}`);
  }
  if (moduleChanged) {
    if (!moduleExists) fs.writeFileSync(moduleFile, Buffer.alloc(0), { flag: "wx" });
    const moduleBackup = moduleExists ? backupTarget(moduleFile) : undefined;
    backup ??= moduleBackup;
    writeAtomic(moduleFile, moduleSource);
    if (!fs.readFileSync(moduleFile).equals(moduleSource)) throw new Error(`Patch verification failed: ${moduleFile}`);
  }
  if (headerChanged) {
    asarBackup = backupTarget(asarPath);
    writeAtomic(asarPath, headerOut);
    if (!fs.readFileSync(asarPath).equals(headerOut)) throw new Error(`Patch verification failed: ${asarPath}`);
    backup ??= asarBackup;
  }
  const changes: UnpackedFixResult["changes"] = [];
  if (utilsChanged) {
    changes.push({ note: `${ASAR_FONTS_FILE}: custom fonts hook and startup registration installed`, before: current.length, after: fixed.length });
  }
  if (moduleChanged) {
    changes.push({
      note: `${ASAR_FONTS_MODULE}: runtime font injector ${moduleExists ? "updated" : "added"}`,
      before: currentModule?.length ?? 0,
      after: moduleSource.length,
    });
  }
  if (headerChanged) {
    changes.push({
      note: `${ASAR_FONTS_MODULE}: app.asar header entry ${headerOut === null ? "updated" : "added"}`,
      before: asarData.length,
      after: headerOut.length,
    });
  }
  return { file: utilsFile, backup, asarBackup, changes };
}

const ASAR_PLACEHOLDER_GATE: GatePattern = {
  name: "asar (no binary gate)",
  find: () => [],
};

export const ASAR_TOOL: ToolDefinition = {
  id: "asar",
  label: "App (app.asar WSL + fonts fixes)",
  // The running Electron hub holds app.asar open; stop it before replacing.
  needsAppStop: true,
  // The fonts fix targets the Hub UI, which runs on every platform, so the
  // App item is offered everywhere (the WSL fix itself only applies where
  // dist/wsl.js exists).
  patterns: () => ({ primary: ASAR_PLACEHOLDER_GATE, optional: [] }),
};
