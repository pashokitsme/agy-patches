#!/usr/bin/env bun
import * as fs from "node:fs";
import * as os from "node:os";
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

export const DEFAULT_TARGET = `${os.homedir()}/.local/bin/agy`;

const DESCRIPTION = "Patch agy arm64 local eligibility rejection";
const LDRB_W2_X0_8 = Buffer.from("02204039", "hex");

function locateIn(data: Buffer): FoundPatch[] {
  const matches: FoundPatch[] = [];
  let start = 0;
  for (;;) {
    const ldrb = data.indexOf(LDRB_W2_X0_8, start);
    if (ldrb < 0) {
      break;
    }
    start = ldrb + 1;
    const site = ldrb - 8;
    if (site < 0 || site % 4 !== 0 || site + 16 > data.length) {
      continue;
    }
    const errorCheck = data.readUInt32LE(site);
    const successCheck = data.readUInt32LE(site + 4);
    const decision = data.readUInt32LE(site + 12);
    if (!matchesWord(errorCheck, 0xff00001f, 0xb5000001)) {
      continue;
    }
    if (!matchesWord(successCheck, 0xff00001f, 0xb4000000)) {
      continue;
    }
    const success = site + 4 + branchDelta(successCheck, 5, 19);
    if (site + branchDelta(errorCheck, 5, 19) === success) {
      continue;
    }
    const patchOffset = site + 12;
    const replacement = unconditionalBranch(success - patchOffset);
    let state: PatchState;
    if (matchesWord(decision, 0xfff8001f, 0x37000002) && patchOffset + branchDelta(decision, 5, 14) === success) {
      state = "original";
    } else if (matchesWord(decision, 0xfc000000, 0x14000000) && patchOffset + branchDelta(decision, 0, 26) === success) {
      state = "patched";
    } else {
      continue;
    }
    matches.push({ state, patchOffset, original: decision, replacement });
  }
  return matches;
}

export function locatePatch(target: string): FoundPatch {
  return findExactlyOne(fs.readFileSync(target), "agy eligibility branch", locateIn);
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
