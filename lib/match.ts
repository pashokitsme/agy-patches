// Byte signature matching with wildcard bytes ("??"), restricted to
// executable file regions. Search anchors on the longest literal run of the
// signature (via native Buffer.indexOf) so scanning a 200 MB binary stays
// fast.

import type { ExecRegion } from "./container.ts";

export interface Signature {
  bytes: Uint8Array;
  mask: Uint8Array; // 0xff = compare, 0x00 = wildcard
  anchorOffset: number; // offset of the anchor (longest literal run) within bytes
  anchor: Uint8Array;
}

export function parseSignature(source: string): Signature {
  const tokens = source.trim().split(/\s+/);
  if (tokens.length === 0 || tokens[0] === "") {
    throw new Error("empty signature");
  }
  const bytes = new Uint8Array(tokens.length);
  const mask = new Uint8Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "??" || token === "?") {
      continue;
    }
    if (!/^[0-9a-fA-F]{2}$/.test(token)) {
      throw new Error(`invalid signature byte '${token}'`);
    }
    bytes[i] = Number.parseInt(token, 16);
    mask[i] = 0xff;
  }
  // Anchor on the longest run of consecutive non-wildcard bytes (>= 2).
  let anchorOffset = -1;
  let anchorLength = 1;
  let runOffset = -1;
  let runLength = 0;
  for (let i = 0; i <= tokens.length; i++) {
    if (i < tokens.length && mask[i] !== 0) {
      if (runLength === 0) {
        runOffset = i;
      }
      runLength++;
      if (runLength > anchorLength) {
        anchorLength = runLength;
        anchorOffset = runOffset;
      }
    } else {
      runLength = 0;
    }
  }
  if (anchorLength < 2) {
    throw new Error("signature has no literal run of at least 2 bytes to anchor on");
  }
  return { bytes, mask, anchorOffset, anchor: bytes.slice(anchorOffset, anchorOffset + anchorLength) };
}

export function matchesAt(data: Uint8Array, offset: number, signature: Signature): boolean {
  const { bytes, mask } = signature;
  if (offset < 0 || offset + bytes.length > data.length) {
    return false;
  }
  for (let i = 0; i < bytes.length; i++) {
    if (mask[i] !== 0 && data[offset + i] !== bytes[i]) {
      return false;
    }
  }
  return true;
}

function inAnyRegion(offset: number, length: number, regions: readonly ExecRegion[]): boolean {
  return regions.some((region) => offset >= region.start && offset + length <= region.end);
}

// Returns every offset where the signature matches and the whole match fits
// inside an executable region.
export function findAll(data: Buffer, signature: Signature, regions: readonly ExecRegion[]): number[] {
  const hits: number[] = [];
  const { anchor, anchorOffset, bytes } = signature;
  let searchFrom = 0;
  for (;;) {
    const found = data.indexOf(anchor[0]!, searchFrom);
    if (found < 0) {
      break;
    }
    searchFrom = found + 1;
    let literalMatches = true;
    for (let i = 0; i < anchor.length; i++) {
      if (data[found + i] !== anchor[i]) {
        literalMatches = false;
        break;
      }
    }
    if (!literalMatches) {
      continue;
    }
    const start = found - anchorOffset;
    if (matchesAt(data, start, signature) && inAnyRegion(start, bytes.length, regions)) {
      hits.push(start);
    }
  }
  return hits;
}