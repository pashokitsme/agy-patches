// x86-64 gate matchers. No full decoder: gates are identified by byte
// signatures with a wildcarded register byte plus a targeted semantic check.
//
// 1. GUI primary gate (`authclient.ValidateAndOnboardAccount`, Windows
//    language_server.exe): the same gate as the macOS GUI one, compiled to
//    x64. A unique 25-byte anchor (cmpq + 4x movl $0 + jle) sits 0x29 bytes
//    before the decision `0f 85 rel32` (jne into the rejection block). The
//    patch replaces the jne with 6 nops; the merge point then falls through
//    to the success block. The bare 6-byte jne sequence has 107 hits in the
//    2.38.0 binary, hence the anchor. The jne target is verified to start the
//    rejection block (`48 89 44 24 60`) through the section mapping.
//
// 2. CLI gate (agy.exe / agy ELF x64, `handleAuthResult`-equivalent):
//      test reg, reg
//      je   null_path
//      cmp  byte [reg+8], 0      <- hasValidAuth
//      jne  eligible_path
//    The patch replaces the 4-byte cmp with `test reg, reg; nop`: for a
//    non-null pointer ZF=0, so the jne always takes the eligible branch. The
//    register is a build artifact (rcx in one known build, rax in another),
//    so its modrm byte is wildcarded and consistency is checked explicitly.

import { offsetToVa, vaToOffset, type Container } from "./container.ts";
import { findAll, parseSignature, type Signature } from "./match.ts";
import type { Candidate, GatePattern } from "./arm64.ts";

function bytes(hex: string): Buffer {
  return Buffer.from(hex.replaceAll(" ", ""), "hex");
}

// ---------------------------------------------------------------------------
// GUI primary gate (x64)

// Assumption (unverified: no x64 2.39.0 build available for inspection): the
// tier check is still inlined in the caller, so this fixed anchor matches. If
// an out-of-line restructure moves the check into a helper the way the arm64
// 2.39.0 build did, the anchor stops matching and a pclntab-narrowed
// call-site matcher (bl/call + conditional-branch verification, as in
// lib/arm64.ts findGuiGateFreeTier) would be required instead.
const GUI_X64_ANCHOR: Signature = parseSignature(
  "4d 39 da b8 00 00 00 00 b9 00 00 00 00 ba 00 00 00 00 bb 00 00 00 00 7e 0d",
);
const GUI_X64_ANCHOR_TO_SITE = 0x29;
const GUI_X64_JNE_LENGTH = 6;
const GUI_X64_REJECTION_HEAD = bytes("48 89 44 24 60");
const GUI_X64_NOP6 = Buffer.alloc(6, 0x90);

function findGuiGateX64(data: Buffer, container: Container): Candidate[] {
  const candidates: Candidate[] = [];
  const note = "GUI eligibility branch (x64)";
  for (const anchor of findAll(data, GUI_X64_ANCHOR, container.execRegions)) {
    const site = anchor + GUI_X64_ANCHOR_TO_SITE;
    if (site + GUI_X64_JNE_LENGTH > data.length) {
      continue;
    }
    const current = Buffer.from(data.subarray(site, site + GUI_X64_JNE_LENGTH));
    if (current.equals(GUI_X64_NOP6)) {
      candidates.push({
        state: "patched",
        site: { offset: site, original: GUI_X64_NOP6, replacement: GUI_X64_NOP6 },
        note,
      });
      continue;
    }
    // Expect jne rel32: 0f 85 xx xx xx xx. Verify the target block starts the
    // rejection block.
    if (current[0] !== 0x0f || current[1] !== 0x85) {
      continue;
    }
    const rel32 = current.readInt32LE(2);
    const siteVa = offsetToVa(container, site);
    if (siteVa === null) {
      continue;
    }
    const targetOffset = vaToOffset(container, siteVa + GUI_X64_JNE_LENGTH + rel32);
    if (targetOffset === null || targetOffset + GUI_X64_REJECTION_HEAD.length > data.length) {
      continue;
    }
    if (!data.subarray(targetOffset, targetOffset + GUI_X64_REJECTION_HEAD.length).equals(GUI_X64_REJECTION_HEAD)) {
      continue;
    }
    candidates.push({
      state: "original",
      site: { offset: site, original: current, replacement: Buffer.from(GUI_X64_NOP6) },
      note,
    });
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// CLI gate (x64)

// Layout of the 19-byte context (offsets relative to the match):
//   +0  48 85 xx   test reg, reg
//   +3  0f 84 xx xx xx xx   je  null_path
//   +9  80 xx 08 00         cmp byte [reg+8], 0     <- patch site
//   +13 0f 85 xx xx xx xx   jne eligible_path
const CLI_X64_ORIGINAL: Signature = parseSignature(
  "48 85 ?? 0f 84 ?? ?? ?? ?? 80 ?? 08 00 0f 85 ?? ?? ?? ??",
);
const CLI_X64_PATCHED: Signature = parseSignature(
  "48 85 ?? 0f 84 ?? ?? ?? ?? 48 85 ?? 90 0f 85 ?? ?? ?? ??",
);
const CLI_X64_PATCH_OFFSET = 9;
const CLI_X64_PATCH_LENGTH = 4;

function isTestRegReg(modrm: number): boolean {
  return (modrm & 0xc0) === 0xc0 && ((modrm >> 3) & 7) === (modrm & 7);
}

function isCmpByteRegDisp8(modrm: number): boolean {
  // mod=01 (disp8), reg=111 (cmp /7); rm is the register.
  return (modrm & 0xc0) === 0x40 && ((modrm >> 3) & 7) === 7;
}

function findCliGateX64(data: Buffer, container: Container): Candidate[] {
  const candidates: Candidate[] = [];
  const note = "CLI eligibility check (x64)";
  for (const site of findAll(data, CLI_X64_ORIGINAL, container.execRegions)) {
    const testModrm = data[site + 2]!;
    const cmpModrm = data[site + 10]!;
    if (!isTestRegReg(testModrm) || !isCmpByteRegDisp8(cmpModrm)) {
      continue;
    }
    if ((testModrm & 7) !== (cmpModrm & 7)) {
      continue; // different registers: not the gate
    }
    const cmpBytes = Buffer.from(data.subarray(site + CLI_X64_PATCH_OFFSET, site + CLI_X64_PATCH_OFFSET + CLI_X64_PATCH_LENGTH));
    if (cmpBytes[0] !== 0x80 || cmpBytes[2] !== 0x08 || cmpBytes[3] !== 0x00) {
      continue;
    }
    const replacement = testNopFor(testModrm & 7);
    candidates.push({
      state: "original",
      site: { offset: site + CLI_X64_PATCH_OFFSET, original: cmpBytes, replacement },
      note,
    });
  }
  for (const site of findAll(data, CLI_X64_PATCHED, container.execRegions)) {
    const firstModrm = data[site + 2]!;
    const secondModrm = data[site + 11]!;
    if (!isTestRegReg(firstModrm) || !isTestRegReg(secondModrm)) {
      continue;
    }
    if ((firstModrm & 7) !== (secondModrm & 7)) {
      continue;
    }
    const current = Buffer.from(data.subarray(site + CLI_X64_PATCH_OFFSET, site + CLI_X64_PATCH_OFFSET + CLI_X64_PATCH_LENGTH));
    candidates.push({
      state: "patched",
      site: { offset: site + CLI_X64_PATCH_OFFSET, original: current, replacement: testNopFor(firstModrm & 7) },
      note,
    });
  }
  return candidates;
}

function testNopFor(reg: number): Buffer {
  // test reg, reg (REX.W + 85 /r, mod=11) followed by nop.
  return Buffer.from([0x48, 0x85, 0xc0 | (reg << 3) | reg, 0x90]);
}

export const GUI_GATE_X64: GatePattern = {
  name: "GUI eligibility gate (x64)",
  functionNames: ["authclient.ValidateAndOnboardAccount"],
  find: findGuiGateX64,
};
export const CLI_GATE_X64: GatePattern = {
  name: "CLI eligibility gate (x64)",
  functionNames: ["handleAuthResult.func1"],
  find: findCliGateX64,
};