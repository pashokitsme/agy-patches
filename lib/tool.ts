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
  id: "cli" | "gui" | "asar";
  label: string;
  // Patching the GUI binary works best with the app stopped: Windows locks
  // the running image file, while Linux/WSL only needs the restart to load
  // the patched code (the atomic rename itself is safe while running).
  needsAppStop: boolean;
  patterns(container: Container): PatternSet;
}