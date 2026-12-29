import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CLI_GATE, GUI_GATE, GUI_SECONDARY_GATE } from "../lib/arm64.ts";
import { detect } from "../lib/container.ts";
import { parsePclntab } from "../lib/pclntab.ts";
import { locate } from "../lib/pattern.ts";
import { CLI_GATE_X64, FREE_TIER_GATE_X64, GUI_GATE_X64 } from "../lib/x64.ts";
import {
  cliFreeTierX64,
  cliGateArm64,
  cliGateX64,
  type Fixture,
  elf,
  guiGateArm64,
  guiGateFreeTier,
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

describe("GUI free-tier gate (2.39.0 out-of-line style)", () => {
  const FREE_TIER_NAMES = ["pkg.authclient.ValidateAndOnboardAccount", "pkg.authclient.checkFreeTierEligibility"];

  function inspectFreeTier(code: Buffer) {
    const fixture = machoArm64(code);
    const pcln = pclntabFixture(FREE_TIER_NAMES);
    const data = Buffer.concat([fixture.data, pcln.data]);
    const container = detect(data);
    const parsed = parsePclntab(data, container);
    return { fixture, data, container, parsed, located: locate(data, container, parsed, GUI_GATE) };
  }

  test("original: locates the cbnz after the bl to the helper, rewrites to b +4", () => {
    const gate = guiGateFreeTier(false);
    const { located, fixture } = inspectFreeTier(gate.data);
    expect(located.state).toBe("original");
    expect(located.site.offset).toBe(fixture.codeOffset + gate.patchOffset);
    expect(located.site.original.toString("hex")).toBe("000200b5"); // cbnz x0
    expect(located.site.replacement.toString("hex")).toBe("01000014"); // b +4
    expect(located.viaFunction).toBe(true);
  });

  test("patched: detects the existing b +4", () => {
    const gate = guiGateFreeTier(true);
    const { located, fixture } = inspectFreeTier(gate.data);
    expect(located.state).toBe("patched");
    expect(located.site.offset).toBe(fixture.codeOffset + gate.patchOffset);
  });

  test("applying the replacement flips the state to patched", () => {
    const gate = guiGateFreeTier(false);
    const { data, fixture } = inspectFreeTier(gate.data);
    const applied = Buffer.from(data);
    const word = locate(data, detect(data), parsePclntab(data, detect(data)), GUI_GATE).site.replacement.readUInt32LE(0);
    applied.writeUInt32LE(word, fixture.codeOffset + gate.patchOffset);
    const after = locate(applied, detect(applied), parsePclntab(applied, detect(applied)), GUI_GATE);
    expect(after.state).toBe("patched");
  });

  test("negative: bl not followed by cbnz x0 is not the gate", () => {
    const code = Buffer.alloc(0x108);
    code.writeUInt32LE(0x94000040, 0x0); // bl -> helper
    code.writeUInt32LE(0xb5000021, 0x4); // cbnz x1 (wrong register)
    code.writeUInt32LE(0xd65f03c0, 0x100);
    const fixture = machoArm64(code);
    const pcln = pclntabFixture(FREE_TIER_NAMES);
    const data = Buffer.concat([fixture.data, pcln.data]);
    expect(() => locate(data, detect(data), parsePclntab(data, detect(data)), GUI_GATE)).toThrow(/gate not found/);
  });

  test("negative: bl targeting somewhere other than the helper is not the gate", () => {
    const code = Buffer.alloc(0x108);
    code.writeUInt32LE(0x94000020, 0x0); // bl -> +0x80 (before the helper entry)
    code.writeUInt32LE(0xb5000200, 0x4); // cbnz x0
    code.writeUInt32LE(0xd65f03c0, 0x100);
    const fixture = machoArm64(code);
    const pcln = pclntabFixture(FREE_TIER_NAMES);
    const data = Buffer.concat([fixture.data, pcln.data]);
    expect(() => locate(data, detect(data), parsePclntab(data, detect(data)), GUI_GATE)).toThrow(/gate not found/);
  });

  test("negative: no helper function in pclntab means the style does not apply", () => {
    const gate = guiGateFreeTier(false);
    const fixture = machoArm64(gate.data);
    // Only the caller name; checkFreeTierEligibility is absent.
    const pcln = pclntabFixture(["pkg.authclient.ValidateAndOnboardAccount"]);
    const data = Buffer.concat([fixture.data, pcln.data]);
    expect(() => locate(data, detect(data), parsePclntab(data, detect(data)), GUI_GATE)).toThrow(/gate not found/);
  });

  test("two bl+cbnz call sites: narrowing keeps only the one inside the caller", () => {
    // Synthetic version of the real 2.39.0 shape: the same bl+cbnz pattern
    // appears inside ValidateAndOnboardAccount (the caller) and inside
    // validateConsumerPlan.func1 (a lookalike). The free-tier matcher finds
    // both; the pclntab narrowing must keep only the in-caller site.
    const code = Buffer.alloc(0x208);
    // Caller (pclntab entry 0x100000100, range up to 0x100000200):
    // bl -> helper at VA 0x100000200 (delta 0x100), then cbnz x0.
    code.writeUInt32LE(0x94000040, 0x0);
    code.writeUInt32LE(0xb5000200, 0x4);
    // Helper body: a ret.
    code.writeUInt32LE(0xd65f03c0, 0x100);
    // Lookalike inside validateConsumerPlan.func1 (entry 0x100000300):
    // bl -> the same helper (delta -0x100), then cbnz x0.
    code.writeUInt32LE(0x97ffffc0, 0x200);
    code.writeUInt32LE(0xb5000200, 0x204);
    const fixture = machoArm64(code);
    const pcln = pclntabFixture([
      "pkg.authclient.ValidateAndOnboardAccount",
      "pkg.authclient.checkFreeTierEligibility",
      "pkg.authclient.validateConsumerPlan.func1",
    ]);
    const data = Buffer.concat([fixture.data, pcln.data]);
    const container = detect(data);
    const parsed = parsePclntab(data, container);
    expect(parsed).not.toBeNull();

    // The raw matcher sees both call sites: ambiguous.
    const raw = GUI_GATE.find(data, container, parsed);
    expect(raw.length).toBe(2);

    // Narrowing resolves the ambiguity to the site inside the caller.
    const located = locate(data, container, parsed, GUI_GATE);
    expect(located.viaFunction).toBe(true);
    expect(located.state).toBe("original");
    expect(located.site.offset).toBe(fixture.codeOffset + 0x4);
  });

  test("real binaries: the free-tier gate is located (skipped if absent)", () => {
    // Every Antigravity bundle in /Applications (side-by-side installs are
    // allowed); each language server must carry the same gate.
    const targets = fs
      .readdirSync("/Applications", { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^Antigravity.*\.app$/.test(entry.name))
      .map((entry) => path.join("/Applications", entry.name, "Contents", "Resources", "bin", "language_server"))
      .filter((target) => fs.existsSync(target));
    if (targets.length === 0) {
      return; // no Antigravity install on this host
    }
    for (const target of targets) {
      const data = fs.readFileSync(target);
      const container = detect(data);
      const parsed = parsePclntab(data, container);
      const located = locate(data, container, parsed, GUI_GATE);
      // original before the patch is applied, patched after; either way the
      // free-tier matcher must have found and narrowed the gate.
      expect(["original", "patched"]).toContain(located.state);
      expect(located.note).toBe("free-tier eligibility rejection branch");
      expect(located.viaFunction).toBe(true);
    }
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

describe("CLI x64 free-tier gate (1.6.1 out-of-line style)", () => {
  function locateFreeTier(data: Buffer, pclnData?: Buffer) {
    const container = detect(data);
    const pcln = pclnData === undefined ? null : parsePclntab(data, container);
    return locate(data, container, pcln, FREE_TIER_GATE_X64);
  }

  test("original: locates the prologue and rewrites the head to xor eax, eax; ret", () => {
    const gate = cliFreeTierX64(false);
    const fixture = elf(gate.data, "x64");
    const located = locateFreeTier(fixture.data);
    expect(located.state).toBe("original");
    expect(located.site.offset).toBe(fixture.codeOffset + gate.siteOffset);
    expect(located.site.original.toString("hex")).toBe("4c8da4");
    expect(located.site.replacement.toString("hex")).toBe("31c0c3");
  });

  test("patched: detects the rewritten head; applying the replacement flips the state", () => {
    const gate = cliFreeTierX64(false);
    const fixture = elf(gate.data, "x64");
    const located = locateFreeTier(fixture.data);
    const applied = Buffer.from(fixture.data);
    located.site.replacement.copy(applied, located.site.offset);
    const after = locateFreeTier(applied);
    expect(after.state).toBe("patched");
    expect(after.site.offset).toBe(located.site.offset);
    // Idempotent: re-locating the patched buffer keeps the same result.
    expect(locateFreeTier(applied).state).toBe("patched");
    // A directly patched fixture matches too.
    const patched = cliFreeTierX64(true);
    const patchedFixture = elf(patched.data, "x64");
    const direct = locateFreeTier(patchedFixture.data);
    expect(direct.state).toBe("patched");
    expect(direct.site.offset).toBe(patchedFixture.codeOffset + patched.siteOffset);
  });

  test("negative: lookalike prologues are rejected", () => {
    const lookalikes = {
      // ValidateAndOnboardAccount body head: different ModRM and displacement.
      onboard: "4c8d6424d8ffffff4d3b66100f86f906000055",
      // discoverUnifiedPlanDecision: same shape, different displacement.
      unifiedPlan: "4c8da42418feffff4d3b66100f86f906000055",
      // Function-entry trampoline.
      trampoline: "20488b742428440fb64424304c8b4c249090909090909090",
      // 14-byte window with a different jbe displacement (wrong tail).
      wrongDisp: "4c8da42468ffffff4d3b66100f86f806000055",
      // 14-byte window with a different byte after the tail (no push rbp).
      wrongPush: "4c8da42468ffffff4d3b66100f86f906000056",
    };
    for (const [name, hex] of Object.entries(lookalikes)) {
      const code = Buffer.alloc(0x40);
      Buffer.from(hex, "hex").copy(code, 0x10);
      const fixture = elf(code, "x64");
      expect(() => locateFreeTier(fixture.data), name).toThrow(/gate not found/);
    }
  });

  test("pclntab narrowing keeps only the prologue inside checkFreeTierEligibility", () => {
    // Two identical prologues 0x100 apart: with the default elf fixture
    // (codeOffset 0x100, PT_LOAD vaddr 0x100000000) the parsed entries are
    // 0x100000200 and 0x100000300, so the prologue at code[0x110] (VA
    // 0x100000210) is inside the first function and the one at code[0x210]
    // (VA 0x100000310) inside the second.
    const gate = cliFreeTierX64(false);
    const code = Buffer.alloc(0x240);
    gate.data.copy(code, 0x100);
    gate.data.copy(code, 0x200);
    const fixture = elf(code, "x64");
    const pcln = pclntabFixture(["pkg.authclient.checkFreeTierEligibility", "pkg.authclient.ValidateConsumerPlan"]);
    const data = Buffer.concat([fixture.data, pcln.data]);
    const container = detect(data);
    const parsed = parsePclntab(data, container);
    expect(parsed).not.toBeNull();

    // Without pclntab the duplicate makes the raw match ambiguous.
    const raw = FREE_TIER_GATE_X64.find(fixture.data, container);
    expect(raw.length).toBe(2);
    expect(() => locate(fixture.data, container, null, FREE_TIER_GATE_X64)).toThrow(/expected exactly one/);

    // With pclntab: narrowed to the prologue inside checkFreeTierEligibility.
    const located = locate(data, container, parsed, FREE_TIER_GATE_X64);
    expect(located.viaFunction).toBe(true);
    expect(located.state).toBe("original");
    expect(located.site.offset).toBe(fixture.codeOffset + gate.siteOffset + 0x100);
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