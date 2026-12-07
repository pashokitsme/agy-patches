import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetTcc } from "../lib/sign.ts";

// Builds a minimal <App>.app bundle with the given CFBundleIdentifier and a
// language_server inside, so appBundleOf and the Info.plist read resolve.
function fakeAppBundle(bundleId: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-sign-")));
  const contents = path.join(root, "Test.app", "Contents");
  fs.mkdirSync(path.join(contents, "Resources", "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(contents, "Info.plist"),
    `<?xml version="1.0"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>\n`,
  );
  fs.writeFileSync(path.join(contents, "Resources", "bin", "language_server"), "#!/bin/sh\n");
  return path.join(contents, "Resources", "bin", "language_server");
}

const maybe = process.platform === "darwin" ? describe : describe.skip;
maybe("resetTcc", () => {
  test("reports a failing reset without throwing", () => {
    // The fake bundle id is not registered with LaunchServices, so tccutil
    // exits 64; resetTcc must report it, not fail the (already successful)
    // patch. The success path runs in production against the real bundle.
    const target = fakeAppBundle("com.example.agytest");
    const logged: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      resetTcc(target);
    } finally {
      console.log = original;
    }
    expect(logged.join("\n")).toContain("tccutil reset All com.example.agytest failed");
  });

  test("no-op without an app bundle", () => {
    // A target outside an .app bundle: nothing to reset, nothing thrown.
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-sign-")));
    const target = path.join(root, "language_server");
    fs.writeFileSync(target, "#!/bin/sh\n");
    expect(() => resetTcc(target)).not.toThrow();
  });
});

// Locks the wiring: the TCC reset must stay inside the changed-only branch
// immediately after the GUI re-sign (see AGENTS.md, "TCC reset on re-sign").
describe("patch flow wiring", () => {
  test("resetTcc follows signGui inside the changed branch", () => {
    const source = fs.readFileSync(new URL("../patch.ts", import.meta.url), "utf8");
    const signIdx = source.indexOf("signGui(target)");
    const resetIdx = source.indexOf("resetTcc(target)");
    const respawnIdx = source.indexOf("respawnGui(target");
    expect(signIdx).toBeGreaterThan(-1);
    expect(resetIdx).toBeGreaterThan(signIdx);
    expect(respawnIdx).toBeGreaterThan(resetIdx);
    const between = source.slice(signIdx, resetIdx);
    expect(between).toContain("if (changed)");
  });
});
