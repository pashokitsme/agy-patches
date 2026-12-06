import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

export type PatchState = "original" | "patched";

export interface FoundPatch {
  state: PatchState;
  patchOffset: number;
  original: number;
  replacement: number;
}

export type Locator = (path: string) => FoundPatch;

// JS bitwise & yields a signed int32, so compare through >>> 0 against
// patterns whose bit 31 is set (0xb4..., 0xb5..., ...).
export function matchesWord(word: number, mask: number, expected: number): boolean {
  return ((word & mask) >>> 0) === expected;
}

export function branchDelta(instruction: number, shift: number, bits: number): number {
  let value = (instruction >>> shift) & ((1 << bits) - 1);
  if (value & (1 << (bits - 1))) {
    value -= 1 << bits;
  }
  return value << 2;
}

export function unconditionalBranch(delta: number): number {
  if (delta % 4 !== 0 || delta < -(1 << 27) || delta >= 1 << 27) {
    throw new Error("Branch target is out of range");
  }
  return 0x14000000 | ((delta >> 2) & 0x03ffffff);
}

export function findExactlyOne(
  data: Buffer,
  what: string,
  scan: (data: Buffer) => FoundPatch[],
): FoundPatch {
  const matches = scan(data);
  if (matches.length !== 1) {
    const offsets = matches.map((match) => `0x${match.patchOffset.toString(16)}`).join(", ") || "none";
    throw new Error(`Expected one ${what}, found ${matches.length}: ${offsets}`);
  }
  return matches[0]!;
}

export function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

export function getState(target: string, locate: Locator): PatchState {
  if (!isFile(target)) {
    throw new Error(`Target is not a file: ${target}`);
  }
  return locate(target).state;
}

function uniqueTemporary(target: string): string {
  const directory = path.dirname(target);
  const prefix = `.${path.basename(target)}.patch-`;
  for (;;) {
    const candidate = path.join(directory, `${prefix}${randomBytes(6).toString("hex")}`);
    try {
      fs.closeSync(fs.openSync(candidate, "wx"));
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
}

export function applyPatch(target: string, locate: Locator): [number, Buffer, Buffer] {
  const found = locate(target);
  if (found.state !== "original") {
    throw new Error(`Cannot patch target in state: ${found.state}`);
  }
  const source = fs.statSync(target);
  const originalBytes = Buffer.alloc(4);
  originalBytes.writeUInt32LE(found.original);
  const replacementBytes = Buffer.alloc(4);
  replacementBytes.writeUInt32LE(found.replacement);
  const temporary = uniqueTemporary(target);
  try {
    fs.copyFileSync(target, temporary);
    fs.chmodSync(temporary, source.mode);
    fs.utimesSync(temporary, source.atime, source.mtime);
    const handle = fs.openSync(temporary, "r+");
    try {
      const actual = Buffer.alloc(4);
      const read = fs.readSync(handle, actual, 0, 4, found.patchOffset);
      if (read !== 4 || !actual.equals(originalBytes)) {
        throw new Error("Target changed while patching");
      }
      fs.writeSync(handle, replacementBytes, 0, 4, found.patchOffset);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return [found.patchOffset, originalBytes, replacementBytes];
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ToolOptions {
  description: string;
  defaultTarget: string;
  locate: Locator;
}

export function runTool(options: ToolOptions): number {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    const prog = path.basename(process.argv[1] ?? "patch");
    console.log(
      `Usage: ${prog} [options]\n\n${options.description}.\n\nOptions:\n` +
        `      --target PATH  target binary (default: ${options.defaultTarget})\n` +
        `      --check        report state only, change nothing\n` +
        `  -h, --help         show this help`,
    );
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({ args, options: { target: { type: "string" }, check: { type: "boolean" } } });
  } catch (error) {
    console.error(`error: ${errorMessage(error)}`);
    return 2;
  }
  const target = parsed.values.target ?? options.defaultTarget;
  try {
    const state = getState(target, options.locate);
    console.log(`${target}: ${state}`);
    if (parsed.values.check || state === "patched") {
      return 0;
    }
    const [offset, original, replacement] = applyPatch(target, options.locate);
    if (getState(target, options.locate) !== "patched") {
      throw new Error("Patch verification failed");
    }
    console.log(`Patched 0x${offset.toString(16)}: ${original.toString("hex")} -> ${replacement.toString("hex")}`);
    return 0;
  } catch (error) {
    console.error(`error: ${errorMessage(error)}`);
    return 1;
  }
}
