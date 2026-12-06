// GUI tool definition: the Antigravity language_server eligibility gate,
// per architecture.
//
// Primary gate (`authclient.ValidateAndOnboardAccount`): on arm64 the
// `cbnz x0, rejection` is rewritten into `b success`; on x64 the
// `jne rel32` into the rejection block is replaced by six nops. On arm64 a
// secondary gate (`(*PersonalAuthValidator).Validate`) is patched as well —
// redundant once the primary one is in place, but insurance for builds where
// rejection manifests differently. On Windows that secondary site carries no
// extra gate (verified against 2.38.0), so nothing optional is applied.

import { GUI_GATE, GUI_SECONDARY_GATE } from "../lib/arm64.ts";
import type { Container } from "../lib/container.ts";
import { GUI_GATE_X64 } from "../lib/x64.ts";
import type { ToolDefinition } from "../lib/tool.ts";

export const GUI_TOOL: ToolDefinition = {
  id: "gui",
  label: "GUI (Antigravity)",
  needsAppStop: true,
  patterns(container: Container) {
    if (container.arch === "arm64") {
      return { primary: GUI_GATE, optional: [GUI_SECONDARY_GATE] };
    }
    return { primary: GUI_GATE_X64, optional: [] };
  },
};