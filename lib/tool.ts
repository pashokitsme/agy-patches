// Tool definitions shared by the orchestrator: what a CLI/GUI target is and
// which gate patterns apply to it for a given container architecture.

import type { Container } from "./container.ts";
import type { GatePattern } from "./arm64.ts";

export interface PatternSet {
  primary: GatePattern;
  // Best-effort extra sites patched together with the primary one. Missing
  // or ambiguous optional patterns are reported but do not fail the patch.
  optional: GatePattern[];
}

export interface ToolDefinition {
  id: "cli" | "gui";
  label: string;
  // Patching the GUI binary requires the app to be stopped (file locks).
  needsAppStop: boolean;
  patterns(container: Container): PatternSet;
}