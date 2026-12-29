// CLI tool definition: the agy eligibility gate, per architecture.
//
// The gate is `handleAuthResult.func1`'s post-check of
// AuthResult.has_valid_auth. On arm64 it is a tbz/tbnz decision rewritten
// into `b success`; on x64 it is the ZF trick (`cmp byte [reg+8], 0`
// replaced by `test reg, reg; nop`). Both are located by
// lib/arm64.ts / lib/x64.ts and narrowed by pclntab function names.
//
// 1.6.1 (x64) additionally moved the eligibility check out-of-line into
// `authclient.checkFreeTierEligibility`; the old gate is still present and
// gets patched there, so the new one rides along as an optional pattern.
// Builds without the out-of-line check simply skip it.

import { CLI_GATE } from "../lib/arm64.ts";
import type { Container } from "../lib/container.ts";
import { CLI_GATE_X64, FREE_TIER_GATE_X64 } from "../lib/x64.ts";
import type { ToolDefinition } from "../lib/tool.ts";

export const CLI_TOOL: ToolDefinition = {
  id: "cli",
  label: "CLI (agy)",
  needsAppStop: false,
  patterns(container: Container) {
    if (container.arch === "arm64") {
      return { primary: CLI_GATE, optional: [] };
    }
    return { primary: CLI_GATE_X64, optional: [FREE_TIER_GATE_X64] };
  },
};