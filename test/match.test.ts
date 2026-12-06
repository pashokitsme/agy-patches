import { describe, expect, test } from "bun:test";
import { findAll, matchesAt, parseSignature } from "../lib/match.ts";

describe("parseSignature", () => {
  test("parses literal and wildcard bytes", () => {
    const sig = parseSignature("48 85 ?? c0");
    expect(Array.from(sig.bytes)).toEqual([0x48, 0x85, 0x00, 0xc0]);
    expect(Array.from(sig.mask)).toEqual([0xff, 0xff, 0x00, 0xff]);
  });

  test("anchors on the longest literal run", () => {
    const sig = parseSignature("?? 20 40 39");
    expect(sig.anchorOffset).toBe(1);
    expect(Array.from(sig.anchor)).toEqual([0x20, 0x40, 0x39]);
  });

  test("rejects signatures without a 2-byte literal run", () => {
    expect(() => parseSignature("?? ?? ?? ??")).toThrow(/at least 2 bytes/);
    expect(() => parseSignature("")).toThrow(/empty/);
    expect(() => parseSignature("4g")).toThrow(/invalid/);
  });
});

describe("matchesAt / findAll", () => {
  const data = Buffer.from([0x00, 0x20, 0x40, 0x39, 0xff, 0x20, 0x40, 0x39, 0x20, 0x40, 0x39]);
  const wholeRegion = [{ start: 0, end: data.length }];

  test("wildcard matches any byte", () => {
    const sig = parseSignature("?? 20 40 39");
    expect(matchesAt(data, 0, sig)).toBe(true); // 00 20 40 39
    expect(matchesAt(data, 4, sig)).toBe(true); // ff 20 40 39
    expect(matchesAt(data, 7, sig)).toBe(true); // 39 20 40 39 (overlap)
    expect(matchesAt(data, 8, sig)).toBe(false); // only 3 bytes left
  });

  test("literal signature does not match wildcards", () => {
    const sig = parseSignature("00 20 40 39");
    expect(matchesAt(data, 0, sig)).toBe(true);
    expect(matchesAt(data, 4, sig)).toBe(false);
  });

  test("findAll respects executable regions", () => {
    const sig = parseSignature("?? 20 40 39");
    // Matches start at 0 (00 20 40 39), 4 (ff 20 40 39) and 7 (39 20 40 39).
    expect(findAll(data, sig, wholeRegion)).toEqual([0, 4, 7]);
    // Restricted region excludes the match at 0.
    expect(findAll(data, sig, [{ start: 1, end: data.length }])).toEqual([4, 7]);
    // A region that cuts a match in half excludes it.
    expect(findAll(data, sig, [{ start: 0, end: 3 }])).toEqual([]);
  });

  test("findAll anchors on literal runs and finds overlapping-free hits", () => {
    const sig = parseSignature("48 85 ?? 0f 84 ?? ?? ?? ?? 80 ?? 08 00");
    const buf = Buffer.concat([
      Buffer.from([0x90, 0x90]),
      Buffer.from([0x48, 0x85, 0xc9, 0x0f, 0x84, 1, 2, 3, 4, 0x80, 0x79, 0x08, 0x00]),
      Buffer.from([0x90]),
      Buffer.from([0x48, 0x85, 0xc0, 0x0f, 0x84, 9, 9, 9, 9, 0x80, 0x78, 0x08, 0x00]),
    ]);
    const hits = findAll(buf, sig, [{ start: 0, end: buf.length }]);
    expect(hits).toEqual([2, 16]);
  });
});