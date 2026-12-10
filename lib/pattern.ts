// Pattern location engine: runs a gate pattern, optionally narrows the
// candidates by Go function name (pclntab), and enforces uniqueness.
//
// Narrowing makes the gates version-independent: even if compilers add new
// lookalike instruction shapes (the CLI binary already carries several
// `cbnz/cbz/ldrb/tbz` functions), only the candidate inside the expected
// function is accepted. When pclntab is unavailable, plain uniqueness still
// applies and any ambiguity fails loudly.

import { offsetToVa, type Container } from "./container.ts";
import type { Pclntab } from "./pclntab.ts";
import type { GatePattern, PatchSite, PatchState } from "./arm64.ts";

export interface LocatedGate {
  state: PatchState;
  site: PatchSite;
  note: string;
  // True when the candidate was narrowed to a pclntab function.
  viaFunction: boolean;
}

export function locate(
  data: Buffer,
  container: Container,
  pcln: Pclntab | null,
  pattern: GatePattern,
): LocatedGate {
  let candidates = pattern.find(data, container, pcln);
  let viaFunction = false;
  if (candidates.length > 0 && pcln !== null && pattern.functionNames !== undefined) {
    const allowed: GoRange[] = [];
    for (const suffix of pattern.functionNames) {
      for (const fn of pcln.functionsNamed(suffix)) {
        allowed.push({ entry: fn.entry, end: fn.end });
      }
    }
    if (allowed.length > 0) {
      const filtered = candidates.filter((candidate) => {
        const va = offsetToVa(container, candidate.site.offset);
        if (va === null) {
          return false;
        }
        return allowed.some((range) => va >= range.entry && va < range.end);
      });
      // Keep the narrowing only when it removes ambiguity or confirms a
      // single candidate; an empty filter means the gate moved out of the
      // expected function, so fall back to the raw candidate set.
      if (filtered.length > 0) {
        candidates = filtered;
        viaFunction = true;
      }
    }
  }
  if (candidates.length === 0) {
    throw new Error(`${pattern.name}: gate not found (unsupported version?)`);
  }
  if (candidates.length > 1) {
    const offsets = candidates.map((candidate) => `0x${candidate.site.offset.toString(16)}`).join(", ");
    throw new Error(`${pattern.name}: expected exactly one match, found ${candidates.length}: ${offsets}`);
  }
  const candidate = candidates[0]!;
  return { state: candidate.state, site: candidate.site, note: candidate.note, viaFunction };
}

interface GoRange {
  entry: number;
  end: number;
}

export function describeState(state: PatchState): string {
  return state === "original" ? "original, ready to patch" : "already patched";
}