import { describe, expect, test } from "bun:test";
import { CLI_GATE, GUI_GATE, GUI_SECONDARY_GATE } from "../lib/arm64.ts";
import { detect } from "../lib/container.ts";
import { parsePclntab } from "../lib/pclntab.ts";
import { locate } from "../lib/pattern.ts";
import { CLI_GATE_X64, GUI_GATE_X64 } from "../lib/x64.ts";
import {
  cliGateArm64,
  cliGateX64,
  type Fixture,
  guiGateArm64,
  guiGateX64,
  guiSecondaryArm64,
  machoArm64,
  pclntabFixture,
  peX64,
  wordsToBuffer,
} from "./fixtures.ts";

function inspect(fixture: Fixture, pattern: Parameters<typeof locate>[3], pclnData?: Buffer) {
  const data = pclnData === undefined ? fixture.data : Buffer.concat([fixture.data, pclnData]);
  const container = detect(data);
  const pcln = parsePclntab(data, container);
  return { data, container, pcln, located: locate(data, container, pcln, pattern) };
}

describe("CLI arm64 gate", () => {
  test("original: locates the decision and computes the unconditional branch", () => {
    const gate = cliGateArm64(false);
    const { located } = inspect(machoArm64(gate.data), CLI_GATE);
    expect(located.state).toBe("original");
    expect(located.site.offset).toBe(0x100 + gate.decisionOffset);
    // tbnz w2, #0, +0x14 -> b +0x14 (success at gate+0x20)
    expect(located.site.original.toString("hex")).toBe("a2000037");
    expect(located.site.replacement.toString("hex")).toBe("05000014");
  });

  test("patched: detects the existing unconditional branch", () => {
    const gate = cliGateArm64(true);
    const { located } = inspect(machoArm64(gate.data), CLI_GATE);
    expect(located.state).toBe("patched");
    expect(located.site.offset).toBe(0x100 + gate.decisionOffset);
  });

  test("no gate: clear error", () => {
    expect(() => inspect(machoArm64(Buffer.alloc(0x40)), CLI_GATE)).toThrow(/gate not found/);
  });

  test("pclntab narrowing resolves lookalike ambiguity", () => {
    // Two structurally identical gates; only the first lives inside
    // handleAuthResult.func1, the second inside CheckPluginsAllowed.
    const gate = cliGateArm64(false);
    const code = Buffer.concat([gate.data, Buffer.alloc(0xe0, 0x1f), gate.data]);
    const fixture = machoArm64(code);
    const pcln = pclntabFixture(["pkg.handleAuthResult.func1", "pkg.store.CheckPluginsAllowed"]);

    // Without pclntab: ambiguous.
    const container = detect(fixture.data);
    const raw = CLI_GATE.find(fixture.data, container);
    expect(raw.length).toBe(2);
    expect(() => locate(fixture.data, container, null, CLI_GATE)).toThrow(/expected exactly one/);

    // With pclntab: narrowed to the gate inside handleAuthResult.func1.
    const data = Buffer.concat([fixture.data, pcln.data]);
    const parsed = parsePclntab(data, detect(data));
    expect(parsed).not.toBeNull();
    const located = locate(data, detect(data), parsed, CLI_GATE);
    expect(located.viaFunction).toBe(true);
    expect(located.state).toBe("original");
    expect(located.site.offset).toBe(0x100 + gate.decisionOffset);
  });
});

describe("GUI arm64 gates", () => {
  test("primary gate: original and patched", () => {
    const original = guiGateArm64(false);
    const patched = guiGateArm64(true);
    const fromOriginal = inspect(machoArm64(original.data), GUI_GATE);
    expect(fromOriginal.located.state).toBe("original");
    expect(fromOriginal.located.site.replacement.toString("hex")).toBe("01000014"); // b +4
    // Applying the replacement flips the state.
    const applied = Buffer.from(fromOriginal.data);
    const word = fromOriginal.located.site.replacement.readUInt32LE(0);
    applied.writeUInt32LE(word, fromOriginal.located.site.offset);
    const after = locate(applied, detect(applied), null, GUI_GATE);
    expect(after.state).toBe("patched");
    void patched;
  });

  test("secondary gate: 16-byte signature, original and patched", () => {
    const original = inspect(machoArm64(guiSecondaryArm64(false)), GUI_SECONDARY_GATE);
    expect(original.located.state).toBe("original");
    expect(original.located.site.original.toString("hex")).toBe("03204039a3010036");
    expect(original.located.site.replacement.toString("hex")).toBe("2300805203200039");

    const patched = inspect(machoArm64(guiSecondaryArm64(true)), GUI_SECONDARY_GATE);
    expect(patched.located.state).toBe("patched");
  });
});

describe("GUI x64 gate (Windows)", () => {
  test("original: anchor-located jne with verified rejection target", () => {
    const gate = guiGateX64(false);
    const fixture = peX64(gate.data);
    const { located } = inspect(fixture, GUI_GATE_X64);
    expect(located.state).toBe("original");
    expect(located.site.offset).toBe(fixture.codeOffset + gate.siteOffset);
    expect(located.site.original.toString("hex")).toBe("0f8523010000");
    expect(located.site.replacement.toString("hex")).toBe("909090909090");
  });

  test("patched: six nops detected", () => {
    const gate = guiGateX64(true);
    const fixture = peX64(gate.data);
    const { located } = inspect(fixture, GUI_GATE_X64);
    expect(located.state).toBe("patched");
    expect(located.site.offset).toBe(fixture.codeOffset + gate.siteOffset);
  });

  test("broken rejection head: gate rejected", () => {
    const gate = guiGateX64(false);
    const data = Buffer.from(gate.data);
    // Corrupt the rejection head at jne target (site+6+0x123).
    data.writeUInt32LE(0, gate.siteOffset + 6 + 0x123);
    expect(() => inspect(peX64(data), GUI_GATE_X64)).toThrow(/gate not found/);
  });
});

describe("CLI x64 gate (Windows/Linux)", () => {
  test("rax variant: original and patched", () => {
    const original = cliGateX64(false, 0);
    const fixture = peX64(original.data);
    const { located } = inspect(fixture, CLI_GATE_X64);
    expect(located.state).toBe("original");
    expect(located.site.offset).toBe(fixture.codeOffset + original.patchOffset);
    expect(located.site.original.toString("hex")).toBe("80780800");
    expect(located.site.replacement.toString("hex")).toBe("4885c090");

    const patched = cliGateX64(true, 0);
    const after = inspect(peX64(patched.data), CLI_GATE_X64);
    expect(after.located.state).toBe("patched");
  });

  test("rcx variant: wildcard register accepted", () => {
    const original = cliGateX64(false, 1);
    const fixture = peX64(original.data);
    const { located } = inspect(fixture, CLI_GATE_X64);
    expect(located.state).toBe("original");
    expect(located.site.original.toString("hex")).toBe("80790800");
    expect(located.site.replacement.toString("hex")).toBe("4885c990");
  });

  test("mismatched registers rejected", () => {
    // test rax, rax but cmp byte [rcx+8], 0: not the gate.
    const data = Buffer.alloc(0x40);
    Buffer.from([0x48, 0x85, 0xc0, 0x0f, 0x84, 0x10, 0, 0, 0]).copy(data, 0);
    Buffer.from([0x80, 0x79, 0x08, 0x00]).copy(data, 9);
    Buffer.from([0x0f, 0x85, 0x20, 0, 0, 0]).copy(data, 13);
    expect(() => inspect(peX64(data), CLI_GATE_X64)).toThrow(/gate not found/);
  });
});

describe("pclntab", () => {
  test("functionAt resolves entries and ranges", () => {
    const pcln = pclntabFixture(["pkg.alpha", "pkg.beta"]);
    const fixture = machoArm64(Buffer.alloc(0x40));
    const data = Buffer.concat([fixture.data, pcln.data]);
    const parsed = parsePclntab(data, detect(data));
    expect(parsed).not.toBeNull();
    const fn = parsed!.functionAt(pcln.entries[0]! + 0x50);
    expect(fn?.name).toBe("pkg.alpha");
    expect(fn?.entry).toBe(pcln.entries[0]);
    expect(fn?.end).toBe(pcln.entries[1]);
    expect(parsed!.functionAt(0x100)).toBeNull(); // before the first entry
  });

  test("functionsNamed matches at package/receiver boundaries only", () => {
    const pcln = pclntabFixture(["pkg.alpha", "pkg.beta.func1", "pkg.beta.func1.1", "other.beta.func1x"]);
    const fixture = machoArm64(Buffer.alloc(0x40));
    const data = Buffer.concat([fixture.data, pcln.data]);
    const parsed = parsePclntab(data, detect(data));
    const named = parsed!.functionsNamed("beta.func1");
    expect(named.map((fn) => fn.name)).toEqual(["pkg.beta.func1"]);
    expect(parsed!.functionsNamed("alpha").map((fn) => fn.name)).toEqual(["pkg.alpha"]);
    // "beta.func1x" must not match "beta.func1" (boundary check).
    expect(parsed!.functionsNamed("eta.func1").map((fn) => fn.name)).toEqual([]);
  });
});

// Keep the wordsToBuffer import meaningful for future fixture work.
void wordsToBuffer;