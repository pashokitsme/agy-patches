// ARM64 (AArch64) instruction helpers and gate matchers.
//
// Three gates are recognized, all centered on the inlined proto getter
// `ldrb wN, [x0, #8]` (AuthResult.has_valid_auth — field 1 right after the
// 8-byte protoimpl header):
//
// 1. CLI gate (`handleAuthResult.func1`):
//      cbnz  xErr, error
//      cbz   x0,  success
//      ldrb  wN,  [x0, #8]
//      tbz/tbnz wN, #0, success      <- decision; fallthrough is rejection
//    The patch rewrites the decision into `b success` (computed), keeping the
//    error check intact. The register number and the tbz/tbnz polarity are
//    wildcards: compilers move registers between builds, and forcing success
//    is correct for either polarity because the unconditional branch
//    dominates the conditional one.
//
// 2. GUI primary gate (`ValidateAndOnboardAccount`):
//      b.gt  +8, success
//      cbnz  x0,  rejection          <- only entry into the rejection block
//    The patch rewrites the cbnz into `b +4` (success). Fixed encoding: this
//    gate has been byte-stable across every observed build.
//
// 3. GUI secondary gate (`(*PersonalAuthValidator).Validate`):
//      ldrb  w3,  [x0, #8]
//      tbz   w3,  #0, epilogue       <- early return when the flag is clear
//      <fixed 8-byte tail>
//    The patch forces the flag: `mov w3, #1; strb w3, [x0, #8]`. Identified
//    by a fixed 16-byte signature (the bare ldrb has 81 hits; the tail makes
//    this site unique). Redundant once gate 2 is patched, but insurance for
//    builds where rejection manifests differently.

import type { Container } from "./container.ts";
import { findAll, parseSignature, type Signature } from "./match.ts";

export type PatchState = "original" | "patched";

export interface PatchSite {
  offset: number;
  original: Buffer; // bytes expected at offset in the original state
  replacement: Buffer; // bytes to write
}

export interface Candidate {
  state: PatchState;
  site: PatchSite;
  note: string;
}

export interface GatePattern {
  name: string;
  // Go function-name suffixes that may contain the gate (pclntab narrowing).
  // When pclntab is available and at least one candidate falls inside one of
  // these functions, candidates are narrowed to those; otherwise the raw set
  // is kept and plain uniqueness applies.
  functionNames?: readonly string[];
  // Every occurrence of the gate in either state, inside executable regions.
  find(data: Buffer, container: Container): Candidate[];
}

// JS bitwise & yields a signed int32, so compare through >>> 0 against
// patterns whose bit 31 is set (0xb4..., 0xb5..., ...).
export function matchesWord(word: number, mask: number, expected: number): boolean {
  return ((word & mask) >>> 0) === (expected >>> 0);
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
    throw new Error("branch target out of range");
  }
  return 0x14000000 | ((delta >> 2) & 0x03ffffff);
}

function word(data: Buffer, offset: number): number {
  return data.readUInt32LE(offset);
}

function wordBytes(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value >>> 0);
  return out;
}

const LDRB_WN_X0_8: Signature = parseSignature("?? 20 40 39"); // ldrb wN, [x0, #8]
const LDRB_MASK = 0xffffffe0;
const LDRB_EXPECTED = 0x39402000;
const CBNNZ_X_MASK = 0xff000000; // cbnz (64-bit), any register
const CBNNZ_X_EXPECTED = 0xb5000000;
const CBZ_X0_MASK = 0xff00001f; // cbz x0
const CBZ_X0_EXPECTED = 0xb4000000;
const TBZ_TBNZ_MASK = 0xfe000000; // tbz (0x36) / tbnz (0x37), 32-bit
const TBZ_TBNZ_BIT_MASK = 0x00f80000; // bits 23-19: tested bit number (must be 0)
const B_MASK = 0xfc000000;
const B_EXPECTED = 0x14000000;

function isTbzOrTbnzBit0(value: number): boolean {
  return matchesWord(value, TBZ_TBNZ_MASK, 0x36000000) && matchesWord(value, TBZ_TBNZ_BIT_MASK, 0);
}

export function findCliGate(data: Buffer, container: Container): Candidate[] {
  const candidates: Candidate[] = [];
  for (const ldrb of findAll(data, LDRB_WN_X0_8, container.execRegions)) {
    if (ldrb % 4 !== 0 || ldrb < 8 || ldrb + 16 > data.length) {
      continue;
    }
    if (!matchesWord(word(data, ldrb), LDRB_MASK, LDRB_EXPECTED)) {
      continue;
    }
    const site = ldrb - 8;
    const errorCheck = word(data, site);
    const successCheck = word(data, site + 4);
    if (!matchesWord(errorCheck, CBNNZ_X_MASK, CBNNZ_X_EXPECTED)) {
      continue;
    }
    if (!matchesWord(successCheck, CBZ_X0_MASK, CBZ_X0_EXPECTED)) {
      continue;
    }
    const success = site + 4 + branchDelta(successCheck, 5, 19);
    if (site + branchDelta(errorCheck, 5, 19) === success) {
      continue; // error and success targets coincide: not the gate
    }
    const patchOffset = site + 12;
    const decision = word(data, patchOffset);
    const replacement = unconditionalBranch(success - patchOffset);
    const note = "CLI eligibility branch";
    if (isTbzOrTbnzBit0(decision) && patchOffset + branchDelta(decision, 5, 14) === success) {
      candidates.push({
        state: "original",
        site: { offset: patchOffset, original: wordBytes(decision), replacement: wordBytes(replacement) },
        note,
      });
    } else if (matchesWord(decision, B_MASK, B_EXPECTED) && patchOffset + branchDelta(decision, 0, 26) === success) {
      candidates.push({
        state: "patched",
        site: { offset: patchOffset, original: wordBytes(decision), replacement: wordBytes(replacement) },
        note,
      });
    }
  }
  return candidates;
}

const BGT_PLUS_8: Signature = parseSignature("4c 00 00 54"); // b.gt +8
const CBNNZ_X0_MASK = 0xff00001f; // cbnz x0
const CBNNZ_X0_EXPECTED = 0xb5000000;

export function findGuiGate(data: Buffer, container: Container): Candidate[] {
  const candidates: Candidate[] = [];
  for (const site of findAll(data, BGT_PLUS_8, container.execRegions)) {
    if (site % 4 !== 0 || site + 8 > data.length) {
      continue;
    }
    const allowedCheck = word(data, site);
    if (!matchesWord(allowedCheck, 0xff00001f, 0x5400000c)) {
      continue;
    }
    const success = site + 8;
    if (site + branchDelta(allowedCheck, 5, 19) !== success) {
      continue;
    }
    const patchOffset = site + 4;
    const rejection = word(data, patchOffset);
    const replacement = unconditionalBranch(success - patchOffset);
    const note = "ineligible-tier rejection branch";
    if (
      matchesWord(rejection, CBNNZ_X0_MASK, CBNNZ_X0_EXPECTED) &&
      patchOffset + branchDelta(rejection, 5, 19) !== success
    ) {
      candidates.push({
        state: "original",
        site: { offset: patchOffset, original: wordBytes(rejection), replacement: wordBytes(replacement) },
        note,
      });
    } else if (matchesWord(rejection, B_MASK, B_EXPECTED) && patchOffset + branchDelta(rejection, 0, 26) === success) {
      candidates.push({
        state: "patched",
        site: { offset: patchOffset, original: wordBytes(rejection), replacement: wordBytes(replacement) },
        note,
      });
    }
  }
  return candidates;
}

// GUI secondary gate: ldrb w3,[x0,#8]; tbz w3,#0; <tail>. Force the flag.
const VALIDATE_ORIGINAL: Signature = parseSignature(
  "03 20 40 39 a3 01 00 36 e3 13 48 a9 03 10 06 a9",
);
const VALIDATE_PATCHED: Signature = parseSignature(
  "23 00 80 52 03 20 00 39 e3 13 48 a9 03 10 06 a9",
);
const VALIDATE_REPLACEMENT = Buffer.from("2300805203200039", "hex"); // mov w3,#1; strb w3,[x0,#8]

export function findGuiSecondaryGate(data: Buffer, container: Container): Candidate[] {
  const candidates: Candidate[] = [];
  const note = "PersonalAuthValidator.Validate gate";
  for (const offset of findAll(data, VALIDATE_ORIGINAL, container.execRegions)) {
    candidates.push({
      state: "original",
      site: { offset, original: Buffer.from(VALIDATE_ORIGINAL.bytes.subarray(0, 8)), replacement: VALIDATE_REPLACEMENT },
      note,
    });
  }
  for (const offset of findAll(data, VALIDATE_PATCHED, container.execRegions)) {
    candidates.push({
      state: "patched",
      site: { offset, original: Buffer.from(VALIDATE_REPLACEMENT), replacement: VALIDATE_REPLACEMENT },
      note,
    });
  }
  return candidates;
}

export const CLI_GATE: GatePattern = {
  name: "CLI eligibility gate",
  functionNames: ["handleAuthResult.func1"],
  find: findCliGate,
};
export const GUI_GATE: GatePattern = {
  name: "GUI eligibility gate",
  functionNames: ["authclient.ValidateAndOnboardAccount"],
  find: findGuiGate,
};
export const GUI_SECONDARY_GATE: GatePattern = {
  name: "GUI Validate gate",
  functionNames: ["authclient.(*PersonalAuthValidator).Validate"],
  find: findGuiSecondaryGate,
};