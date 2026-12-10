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
  // Host platforms (process.platform values such as "darwin", "linux",
  // "win32") the tool is offered for during discovery. When absent, the tool
  // is offered everywhere. An explicit --target selection bypasses this.
  platforms?: readonly string[];
  patterns(container: Container): PatternSet;
}

// True when the tool is offered for the given host platform during discovery.
// A tool without a platforms list is offered everywhere; an explicit --target
// selection bypasses the check (the caller decides that).
export function toolOfferedOnPlatform(tool: ToolDefinition, platform: string): boolean {
  return tool.platforms === undefined || tool.platforms.includes(platform);
}