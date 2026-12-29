// Synthetic container fixtures for tests: minimal but valid Mach-O (arm64),
// PE (x64), ELF (x64/arm64) files with code at a known offset, plus a
// synthetic Go pclntab. Enough structure for the detectors and the pattern
// engine without shipping 200 MB real binaries.

export interface Fixture {
  data: Buffer;
  codeOffset: number; // file offset where the code section starts
}

// ---------------------------------------------------------------------------
// Mach-O arm64: mach_header_64 + one LC_SEGMENT_64 (__TEXT) + one section_64.

export function machoArm64(code: Buffer, codeOffset = 0x100): Fixture {
  const headerSize = 32;
  const segCmdSize = 72;
  const secSize = 80;
  const data = Buffer.alloc(codeOffset + code.length);
  data.writeUInt32LE(0xfeedfacf, 0); // magic
  data.writeUInt32LE(0x0100000c, 4); // cputype CPU_TYPE_ARM64
  data.writeUInt32LE(0, 8); // cpusubtype
  data.writeUInt32LE(2, 12); // filetype MH_EXECUTE
  data.writeUInt32LE(1, 16); // ncmds
  data.writeUInt32LE(segCmdSize + secSize, 20); // sizeofcmds
  data.writeUInt32LE(0, 24); // flags
  data.writeUInt32LE(0, 28); // reserved
  let off = headerSize;
  data.writeUInt32LE(0x19, off); // LC_SEGMENT_64
  data.writeUInt32LE(segCmdSize + secSize, off + 4); // cmdsize
  data.write("__TEXT\0\0\0\0\0\0\0\0\0\0\0\0\0", off + 8, "latin1"); // segname
  data.writeBigUInt64LE(0x100000000n, off + 24); // vmaddr
  data.writeBigUInt64LE(BigInt(codeOffset + code.length), off + 32); // vmsize
  data.writeBigUInt64LE(0n, off + 40); // fileoff
  data.writeBigUInt64LE(BigInt(codeOffset + code.length), off + 48); // filesize
  data.writeInt32LE(5, off + 56); // maxprot r-x
  data.writeInt32LE(5, off + 60); // minprot r-x
  data.writeUInt32LE(1, off + 64); // nsects
  data.writeUInt32LE(0x8000000, off + 68); // flags
  off = headerSize + segCmdSize;
  data.write("__text\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0", off, "latin1"); // sectname
  data.write("__TEXT\0\0\0\0\0\0\0\0\0\0\0\0\0", off + 16, "latin1"); // segname
  data.writeBigUInt64LE(0x100000000n, off + 32); // addr
  data.writeBigUInt64LE(BigInt(code.length), off + 40); // size
  data.writeUInt32LE(codeOffset, off + 48); // offset
  code.copy(data, codeOffset);
  return { data, codeOffset };
}

// ---------------------------------------------------------------------------
// PE x64: MZ + PE header + one optional header + one .text section.

export function peX64(code: Buffer, codeOffset = 0x200): Fixture {
  const peOffset = 0x80;
  const optSize = 240;
  const data = Buffer.alloc(codeOffset + code.length);
  data.write("MZ", 0, "latin1");
  data.writeUInt32LE(peOffset, 0x3c); // e_lfanew
  data.write("PE\0\0", peOffset, "latin1");
  data.writeUInt16LE(0x8664, peOffset + 4); // machine AMD64
  data.writeUInt16LE(1, peOffset + 6); // sections
  data.writeUInt16LE(optSize, peOffset + 20); // SizeOfOptionalHeader
  const opt = peOffset + 24;
  data.writeUInt16LE(0x20b, opt); // magic PE32+
  data.writeBigUInt64LE(0x140000000n, opt + 24); // ImageBase
  const section = opt + optSize;
  data.write(".text\0\0\0", section, "latin1");
  data.writeUInt32LE(code.length, section + 8); // VirtualSize
  data.writeUInt32LE(0x1000, section + 12); // VirtualAddress
  data.writeUInt32LE(code.length, section + 16); // SizeOfRawData
  data.writeUInt32LE(codeOffset, section + 20); // PointerToRawData
  data.writeUInt32LE(0x60000020, section + 36); // MEM_READ|MEM_EXECUTE|CNT_INITIALIZED_DATA
  code.copy(data, codeOffset);
  return { data, codeOffset };
}

// ---------------------------------------------------------------------------
// ELF: 64-bit header + one PT_LOAD (+ optional .text section header).

export function elf(code: Buffer, arch: "x64" | "arm64", codeOffset = 0x100): Fixture {
  const data = Buffer.alloc(codeOffset + code.length);
  data[0] = 0x7f;
  data.write("ELF\0\0\0\0\0\0\0", 1, "latin1"); // e_ident[1..16]
  data[4] = 2; // ELFCLASS64
  data[5] = 1; // ELFDATA2LSB
  data[6] = 1; // EV_CURRENT
  data.writeUInt16LE(2, 0x10); // e_type ET_EXEC
  data.writeUInt16LE(arch === "x64" ? 0x3e : 0xb7, 0x12); // e_machine
  data.writeUInt32LE(1, 0x14); // e_version
  data.writeBigUInt64LE(0x100000000n + BigInt(codeOffset), 0x18); // e_entry
  data.writeBigUInt64LE(64n, 0x20); // e_phoff (right after the header)
  data.writeUInt16LE(64, 0x34); // e_ehsize
  data.writeUInt16LE(56, 0x36); // e_phentsize
  data.writeUInt16LE(1, 0x38); // e_phnum
  data.writeBigUInt64LE(120n, 0x28); // e_shoff (after the program header)
  data.writeUInt16LE(64, 0x3a); // e_shentsize
  data.writeUInt16LE(1, 0x3c); // e_shnum
  data.writeUInt16LE(0, 0x3e); // e_shstrndx
  // One PT_LOAD, r-x, covering the whole file.
  const ph = 64;
  data.writeUInt32LE(1, ph); // p_type PT_LOAD
  data.writeUInt32LE(5, ph + 4); // p_flags PF_R|PF_X
  data.writeBigUInt64LE(0n, ph + 8); // p_offset
  data.writeBigUInt64LE(0x100000000n, ph + 16); // p_vaddr
  data.writeBigUInt64LE(BigInt(codeOffset + code.length), ph + 32); // p_filesz
  // One .text section header (SHF_ALLOC|SHF_EXECINSTR).
  const sh = 120;
  data.writeUInt32LE(0, sh); // sh_name (no shstrtab; detector reads flags only)
  data.writeUInt32LE(1, sh + 4); // sh_type SHT_PROGBITS
  data.writeBigUInt64LE(0x6n, sh + 8); // sh_flags ALLOC|EXECINSTR
  data.writeBigUInt64LE(0x100000000n + BigInt(codeOffset), sh + 16); // sh_addr
  data.writeBigUInt64LE(BigInt(codeOffset), sh + 24); // sh_offset
  data.writeBigUInt64LE(BigInt(code.length), sh + 32); // sh_size
  code.copy(data, codeOffset);
  return { data, codeOffset };
}

// ---------------------------------------------------------------------------
// Go gate byte sequences (original and patched states).

export const ARM64_WORDS = {
  // cbnz x1, +0x100 (error branch far away)
  cbnzX1: (imm: number) => 0xb5000001 | ((imm & 0x7ffff) << 5),
  // cbz x0, imm
  cbzX0: (imm: number) => 0xb4000000 | ((imm & 0x7ffff) << 5),
  // ldrb w2, [x0, #8]
  ldrbW2: 0x39402002,
  // ldrb w3, [x0, #8]
  ldrbW3: 0x39402003,
  // tbnz w2, #0, imm
  tbnzW2: (imm: number) => 0x37000002 | ((imm & 0x3fff) << 5),
  // tbz w3, #0, imm
  tbzW3: (imm: number) => 0x36000003 | ((imm & 0x3fff) << 5),
  // b, imm
  b: (imm: number) => 0x14000000 | (imm & 0x3ffffff),
  // b.gt, +8
  bgt8: 0x5400004c,
  // cbnz x0, imm
  cbnzX0: (imm: number) => 0xb5000000 | ((imm & 0x7ffff) << 5),
  nop: 0xd503201f,
};

export function wordsToBuffer(words: number[]): Buffer {
  const data = Buffer.alloc(words.length * 4);
  words.forEach((word, index) => data.writeUInt32LE(word >>> 0, index * 4));
  return data;
}

// CLI arm64 gate: cbnz x1 / cbz x0 / ldrb w2 / tbnz w2 -> success(+0x20).
// Returns the buffer and the offset of the decision word (index 3).
export function cliGateArm64(patched: boolean): { data: Buffer; decisionOffset: number } {
  const success = 0x20; // success block at gate+0x20
  const words = [
    ARM64_WORDS.cbnzX1(0x40), // error branch at +0x100 (imm19 = 0x40 -> +0x100)
    ARM64_WORDS.cbzX0((success - 4) / 4), // cbz x0 -> gate+0x20
    ARM64_WORDS.ldrbW2,
    patched ? ARM64_WORDS.b((success - 12) / 4) : ARM64_WORDS.tbnzW2((success - 12) / 4),
    ARM64_WORDS.nop,
    ARM64_WORDS.nop,
    ARM64_WORDS.nop, // success block at +0x20
    ARM64_WORDS.nop,
  ];
  return { data: wordsToBuffer(words), decisionOffset: 12 };
}

// GUI arm64 gate: b.gt +8 / cbnz x0 -> rejection(+0x40); success at +8.
export function guiGateArm64(patched: boolean): { data: Buffer; decisionOffset: number } {
  const words = [
    ARM64_WORDS.bgt8,
    patched ? ARM64_WORDS.b(1) : ARM64_WORDS.cbnzX0((0x40 - 4) / 4),
    ARM64_WORDS.nop, // success at +8
    ARM64_WORDS.nop,
  ];
  return { data: wordsToBuffer(words), decisionOffset: 4 };
}

// GUI secondary gate (Validate): 16-byte signature, first 8 bytes replaced.
export function guiSecondaryArm64(patched: boolean): Buffer {
  const original = Buffer.from("03204039a3010036e31348a9031006a9", "hex");
  const patchedBytes = Buffer.from("2300805203200039e31348a9031006a9", "hex");
  return patched ? patchedBytes : original;
}

// GUI free-tier gate (2.39.0 style): the caller holds `bl <helper>` +
// `cbnz x0, rejection`; the helper lives 0x100 bytes further on. Laid out so
// that with pclntabFixture(["...ValidateAndOnboardAccount",
// "...checkFreeTierEligibility"]) the caller entry is code[0] (file 0x100,
// VA 0x100000100) and the callee entry is code[0x100] (file 0x200, VA
// 0x100000200). Returns the code buffer and the patch offset (the cbnz).
export function guiGateFreeTier(patched: boolean): { data: Buffer; patchOffset: number } {
  const code = Buffer.alloc(0x108);
  // bl from VA 0x100000100 to VA 0x100000200: delta 0x100, imm26 0x40.
  code.writeUInt32LE(0x94000040, 0x0);
  // cbnz x0 -> +0x40 (rejection, distinct from the fallthrough); patched:
  // b +4 -> the fallthrough (success).
  code.writeUInt32LE(patched ? 0x14000001 : 0xb5000200, 0x4);
  // The helper body (a ret); its content is irrelevant to the matcher.
  code.writeUInt32LE(0xd65f03c0, 0x100);
  return { data: code, patchOffset: 0x4 };
}

// GUI x64 gate: 25-byte anchor, jne at anchor+0x29, rejection head at
// jne+6+0x123 (must start with 48 89 44 24 60).
export function guiGateX64(patched: boolean): { data: Buffer; siteOffset: number } {
  const size = 0x200;
  const data = Buffer.alloc(size);
  const anchor = Buffer.from("4d39dab800000000b900000000ba00000000bb000000007e0d", "hex");
  const anchorOffset = 0x40;
  anchor.copy(data, anchorOffset);
  const site = anchorOffset + 0x29;
  if (patched) {
    for (let i = 0; i < 6; i++) {
      data[site + i] = 0x90;
    }
  } else {
    data[site] = 0x0f;
    data[site + 1] = 0x85;
    data.writeInt32LE(0x123, site + 2);
  }
  // Rejection head at jne target: site + 6 + 0x123.
  const target = site + 6 + 0x123;
  Buffer.from("4889442460", "hex").copy(data, target);
  return { data, siteOffset: site };
}

// CLI x64 gate: test reg,reg / je / cmp byte [reg+8],0 / jne.
// Register: 0 = rax, 1 = rcx.
export function cliGateX64(patched: boolean, reg: 0 | 1 = 0): { data: Buffer; patchOffset: number } {
  const regByte = reg === 0 ? 0xc0 : 0xc9;
  const cmpModrm = reg === 0 ? 0x78 : 0x79;
  const data = Buffer.alloc(0x80);
  const words = Buffer.from([
    0x48, 0x85, regByte, // test reg, reg
    0x0f, 0x84, 0x10, 0x00, 0x00, 0x00, // je +0x10
  ]);
  words.copy(data, 0);
  const cmp = patched
    ? Buffer.from([0x48, 0x85, regByte, 0x90]) // test reg, reg; nop
    : Buffer.from([0x80, cmpModrm, 0x08, 0x00]); // cmp byte [reg+8], 0
  cmp.copy(data, 9);
  Buffer.from([0x0f, 0x85, 0x20, 0x00, 0x00, 0x00]).copy(data, 13); // jne +0x20
  return { data, patchOffset: 9 };
}

// CLI x64 free-tier gate (1.6.1 out-of-line style): the body of
// checkFreeTierEligibility opens with the stack-check prologue
// (lea rsp / cmp stack bound / jbe morestack / push rbp); the patch
// replaces the first three bytes with `xor eax, eax; ret`, the tail stays
// as dead code.
export function cliFreeTierX64(patched: boolean): { data: Buffer; siteOffset: number } {
  const data = Buffer.alloc(0x40);
  const prologue = Buffer.from("4c8da42468ffffff4d3b66100f86f906000055", "hex");
  const site = 0x10;
  prologue.copy(data, site);
  if (patched) {
    Buffer.from("31c0c3", "hex").copy(data, site);
  }
  return { data, siteOffset: site };
}

// ---------------------------------------------------------------------------
// Go pclntab (magic 0xfffffff1) with the given function names. Function i
// gets entry textStart + 0x100*(i+1). Returns the blob and the entries.

export interface PclnFixture {
  data: Buffer;
  entries: number[];
}

export function pclntabFixture(names: string[], textStart = 0x100000000n): PclnFixture {
  const count = names.length;
  const headerSize = 72;
  const functabSize = (count * 2 + 1) * 4;
  const funcdataSize = count * 8;
  const nameTable = Buffer.concat(
    names.map((name) => Buffer.concat([Buffer.from(name, "utf8"), Buffer.from([0])])),
  );
  const funcnameOff = headerSize + functabSize + funcdataSize;
  const data = Buffer.alloc(funcnameOff + nameTable.length);
  data.writeUInt32LE(0xfffffff1, 0); // magic
  data[6] = 1; // quantum
  data[7] = 8; // ptrSize
  data.writeBigUInt64LE(BigInt(count), 8); // nfunc
  data.writeBigUInt64LE(0n, 16); // nfiletab
  data.writeBigUInt64LE(BigInt(funcnameOff), 32); // funcnametab offset
  data.writeBigUInt64LE(BigInt(funcnameOff), 40); // cu (unused)
  data.writeBigUInt64LE(BigInt(funcnameOff), 48); // filetab (unused)
  data.writeBigUInt64LE(BigInt(funcnameOff), 56); // pctab (unused)
  data.writeBigUInt64LE(BigInt(headerSize), 64); // functab offset
  const entries: number[] = [];
  for (let i = 0; i < count; i++) {
    const delta = 0x100 * (i + 1);
    data.writeUInt32LE(delta, headerSize + i * 8); // pc delta
    data.writeUInt32LE(functabSize + i * 8, headerSize + i * 8 + 4); // funcdata offset
    entries.push(Number(textStart) + delta);
    const nameOff = names.slice(0, i).reduce((sum, name) => sum + name.length + 1, 0);
    data.writeUInt32LE(delta, headerSize + functabSize + i * 8); // _func entryOff
    data.writeUInt32LE(nameOff, headerSize + functabSize + i * 8 + 4); // _func nameOff
  }
  nameTable.copy(data, funcnameOff);
  return { data, entries };
}