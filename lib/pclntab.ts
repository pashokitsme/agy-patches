// Go pclntab parser (Go 1.18+ formats: magic 0xfffffff0 / 0xfffffff1).
//
// Used as a stable discriminator for gates: function names come from source
// and survive binary rebuilds even when offsets, registers and instruction
// encodings move around. The parser locates the pclntab by scanning for the
// magic (symbol tables are stripped), reads the function table, and answers
// two questions: which function contains a given program counter, and which
// functions carry a given name suffix.
//
// Layout (ver118/ver120, ptrSize=8), offsets relative to the pclntab start:
//   +0  magic (4) | pad (2) | quantum (1) | ptrSize (1)
//   +8  nfunc (u64)
//   +16 nfiletab (u64, unused here)
//   +32 funcnametab offset (u64)
//   +64 functab/funcdata offset (u64)
// functab: (nfunc*2+1) u32 pairs; entry i holds [pcDelta u32][funcOff u32].
// Absolute entry = pcDelta + textStart, where textStart is the vmaddr of the
// primary code section. The _func struct for entry i lives at
// region[funcOff]; its second u32 field is the name offset into funcnametab.

import { offsetToVa, type Container } from "./container.ts";

export interface GoFunc {
  name: string;
  entry: number; // absolute program counter (file-based VA)
  end: number;
}

export interface Pclntab {
  nfunc: number;
  functionAt(pc: number): GoFunc | null;
  functionsNamed(suffix: string): GoFunc[];
  // Absolute program counter for a file offset, or null when the offset is
  // outside every mapping.
  pcOfFile(container: Container, fileOffset: number): number | null;
}

const MAGIC_120 = Buffer.from([0xf1, 0xff, 0xff, 0xff, 0x00, 0x00]);
const MAGIC_118 = Buffer.from([0xf0, 0xff, 0xff, 0xff, 0x00, 0x00]);

interface RawTable {
  data: Buffer;
  mag: number;
  nfunc: number;
  funcnameOff: number;
  functabOff: number;
  textStart: number;
}

function scanPclntab(data: Buffer, textStart: number): RawTable | null {
  let best: RawTable | null = null;
  for (const magic of [MAGIC_120, MAGIC_118]) {
    let searchFrom = 0;
    for (;;) {
      const found = data.indexOf(magic, searchFrom);
      if (found < 0) {
        break;
      }
      searchFrom = found + 1;
      const quantum = data[found + 6]!;
      const ptrSize = data[found + 7]!;
      if (quantum !== 1 && quantum !== 2 && quantum !== 4) {
        continue;
      }
      if (ptrSize !== 8) {
        continue; // 32-bit targets are out of scope
      }
      if (found + 72 > data.length) {
        continue;
      }
      const nfunc = Number(data.readBigUInt64LE(found + 8));
      if (nfunc < 2 || nfunc > 4_000_000) {
        continue;
      }
      const funcnameOff = Number(data.readBigUInt64LE(found + 32));
      const functabOff = Number(data.readBigUInt64LE(found + 64));
      if (
        funcnameOff === 0 ||
        functabOff === 0 ||
        found + funcnameOff > data.length ||
        found + functabOff + (nfunc * 2 + 1) * 4 > data.length
      ) {
        continue;
      }
      if (best === null || nfunc > best.nfunc) {
        best = { data, mag: found, nfunc, funcnameOff, functabOff, textStart };
      }
    }
  }
  return best;
}

function cstring(data: Buffer, offset: number): string {
  const end = data.indexOf(0x00, offset);
  if (end < 0) {
    return data.subarray(offset).toString("utf8");
  }
  return data.subarray(offset, end).toString("utf8");
}

export function parsePclntab(data: Buffer, container: Container): Pclntab | null {
  if (container.text === null) {
    return null;
  }
  const textStart = container.text.vaddr;
  const raw = scanPclntab(data, textStart);
  if (raw === null) {
    return null;
  }
  const { functabOff, funcnameOff, nfunc } = raw;
  const functab = raw.mag + functabOff;

  const entryAt = (index: number): number => {
    // Absolute entry = pcDelta + textStart.
    return data.readUInt32LE(functab + index * 8) + textStart;
  };
  const funcAt = (index: number): GoFunc => ({
    name: "",
    entry: entryAt(index),
    end: index + 1 < nfunc ? entryAt(index + 1) : Number.MAX_SAFE_INTEGER,
  });
  const nameOf = (index: number): string => {
    const funcOff = data.readUInt32LE(functab + index * 8 + 4);
    const nameOff = data.readUInt32LE(functab + funcOff + 4);
    return cstring(data, raw.mag + funcnameOff + nameOff);
  };

  const functionAt = (pc: number): GoFunc | null => {
    if (nfunc === 0) {
      return null;
    }
    const first = entryAt(0);
    const last = entryAt(nfunc - 1);
    if (pc < first || pc > last) {
      return null;
    }
    // Binary search for the greatest index with entryAt(index) <= pc.
    let low = 0;
    let high = nfunc - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (entryAt(mid) <= pc) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    const func = funcAt(low);
    func.name = nameOf(low);
    return func;
  };

  const functionsNamed = (suffix: string): GoFunc[] => {
    const result: GoFunc[] = [];
    for (let index = 0; index < nfunc; index++) {
      const name = nameOf(index);
      if (!name.endsWith(suffix)) {
        continue;
      }
      // Require a package/receiver boundary before the suffix so that
      // "handleAuthResult.func1" does not match "...func1.1" style names
      // only by accident (it matches at the boundary, which is intended).
      const boundary = name.length === suffix.length ? "" : name[name.length - suffix.length - 1]!;
      if (boundary !== "." && boundary !== "/") {
        continue;
      }
      const func = funcAt(index);
      func.name = name;
      result.push(func);
    }
    return result;
  };

  return {
    nfunc,
    functionAt,
    functionsNamed,
    pcOfFile: (c: Container, fileOffset: number) => offsetToVa(c, fileOffset),
  };
}