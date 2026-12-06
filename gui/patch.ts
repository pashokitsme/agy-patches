#!/usr/bin/env bun
import * as fs from "node:fs";
import {
  applyPatch as applyPatchAt,
  branchDelta,
  findExactlyOne,
  getState as getStateAt,
  matchesWord,
  runTool,
  unconditionalBranch,
  type FoundPatch,
  type PatchState,
} from "../lib/arm64.ts";

export const DEFAULT_TARGET = "/Applications/Antigravity.app/Contents/Resources/bin/language_server";

const DESCRIPTION = "Patch Antigravity arm64 ineligible-tier rejection";
const BGT_HIGH_BYTE = 0x54;

function locateIn(data: Buffer): FoundPatch[] {
  const matches: FoundPatch[] = [];
  let start = 0;
  for (;;) {
    const highByte = data.indexOf(BGT_HIGH_BYTE, start);
    if (highByte < 0) {
      break;
    }
    start = highByte + 1;
    const site = highByte - 3;
    if (site < 0 || site % 4 !== 0 || site + 8 > data.length) {
      continue;
    }
    const allowedCheck = data.readUInt32LE(site);
    const rejection = data.readUInt32LE(site + 4);
    if (!matchesWord(allowedCheck, 0xff00001f, 0x5400000c)) {
      continue;
    }
    const success = site + 8;
    if (site + branchDelta(allowedCheck, 5, 19) !== success) {
      continue;
    }
    const patchOffset = site + 4;
    const replacement = unconditionalBranch(success - patchOffset);
    let state: PatchState;
    if (matchesWord(rejection, 0xff00001f, 0xb5000000) && patchOffset + branchDelta(rejection, 5, 19) !== success) {
      state = "original";
    } else if (matchesWord(rejection, 0xfc000000, 0x14000000) && patchOffset + branchDelta(rejection, 0, 26) === success) {
      state = "patched";
    } else {
      continue;
    }
    matches.push({ state, patchOffset, original: rejection, replacement });
  }
  return matches;
}

export function locatePatch(target: string): FoundPatch {
  return findExactlyOne(fs.readFileSync(target), "ineligible-tier branch", locateIn);
}

export function getState(target: string): PatchState {
  return getStateAt(target, locatePatch);
}

export function applyPatch(target: string): [number, Buffer, Buffer] {
  return applyPatchAt(target, locatePatch);
}

export function main(): number {
  return runTool({ description: DESCRIPTION, defaultTarget: DEFAULT_TARGET, locate: locatePatch });
}

if (import.meta.main) {
  process.exit(main());
}
