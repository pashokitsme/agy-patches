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

// Rebuilds an app.asar image with `replacements` swapped in. Offsets are
// rebuilt for every packed file; the integrity (SHA256 hash + blocks) of
// replaced files that already carry one is recomputed. Unpacked files and
// their on-disk directory are untouched.
export function repackAsar(data: Buffer, replacements: Map<string, Buffer>): Buffer {
  const parsed = parseAsar(data);
  const packed = collectPacked(parsed.header);
  const contents = packed.map(({ node, path: filePath }) => {
    const replacement = replacements.get(filePath);
    if (replacement !== undefined) {
      return replacement;
    }
    const start = parsed.dataStart + Number(node.offset);
    return Buffer.from(data.subarray(start, start + node.size!));
  });

  let cursor = 0;
  const offsets: number[] = [];
  for (const content of contents) {
    offsets.push(cursor);
    cursor += content.length;
  }
  packed.forEach(({ node, path: filePath }, index) => {
    node.offset = String(offsets[index]);
    node.size = contents[index]!.length;
    if (replacements.has(filePath) && node.integrity !== undefined) {
      const content = contents[index]!;
      const blockSize = node.integrity.blockSize ?? 4 * 1024 * 1024;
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
  packed.forEach((_, index) => contents[index]!.copy(out, newDataStart + offsets[index]!));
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
  // Backup path; absent when nothing was changed (already patched).
  backup?: string;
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

const ASAR_PLACEHOLDER_GATE: GatePattern = {
  name: "asar (no binary gate)",
  find: () => [],
};

export const ASAR_TOOL: ToolDefinition = {
  id: "asar",
  label: "App (app.asar WSL fix)",
  // The running Electron hub holds app.asar open; stop it before replacing.
  needsAppStop: true,
  // The fix targets the WSL hub re-download loop, which only exists on
  // Windows/Linux hosts; hide the item on macOS (an explicit --target still
  // reaches an app.asar there).
  platforms: ["linux", "win32"],
  patterns: () => ({ primary: ASAR_PLACEHOLDER_GATE, optional: [] }),
};
