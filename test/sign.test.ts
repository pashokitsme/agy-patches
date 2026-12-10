import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearQuarantine, resetTcc, run } from "../lib/sign.ts";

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

// The ad-hoc re-sign leaves com.apple.quarantine on the bundle while the
// signature is no longer notarized; clearQuarantine strips it so Gatekeeper
// does not block the next launch.
maybe("clearQuarantine", () => {
  test("removes com.apple.quarantine recursively from the bundle", () => {
    const target = fakeAppBundle("com.example.agytest");
    const app = path.resolve(target, "../../../../"); // .../Test.app
    const quarantine = "0081;672c0d12;TestAgent;AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
    // Set the flag on the bundle root and on a deeply nested file.
    for (const p of [app, target]) {
      expect(spawnSync("xattr", ["-w", "com.apple.quarantine", quarantine, p]).status).toBe(0);
    }
    clearQuarantine(target);
    for (const p of [app, target]) {
      expect(spawnSync("xattr", [p]).stdout.toString()).not.toContain("com.apple.quarantine");
    }
  });

  test("no-fail when the attribute is absent", () => {
    const target = fakeAppBundle("com.example.agytest");
    expect(() => clearQuarantine(target)).not.toThrow();
  });

  test("no-op without an app bundle", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-sign-")));
    const target = path.join(root, "language_server");
    fs.writeFileSync(target, "#!/bin/sh\n");
    expect(() => clearQuarantine(target)).not.toThrow();
  });
});

// F8 red-first: a detached spawn whose command is missing (ENOENT) emits an
// "error" event; without a listener it becomes an unhandled exception after
// "ready". run() must attach a listener, report, and not crash.
describe("run detach", () => {
  test("reports a failed detached launch instead of crashing", async () => {
    const logged: string[] = [];
    const originalErr = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      run(["/definitely/not/a/command-agy-test"], { detach: true });
      // Give the spawn time to emit its error event.
      await Bun.sleep(300);
    } finally {
      console.error = originalErr;
    }
    expect(logged.join("\n")).toContain("/definitely/not/a/command-agy-test");
  });
});

// Locks the wiring: the TCC reset and the quarantine strip must stay inside
// the changed-only branch immediately after the GUI re-sign, in that order
// (see AGENTS.md, "TCC reset on re-sign").
describe("patch flow wiring", () => {
  test("signGui, resetTcc and clearQuarantine stay ordered inside the changed branch", () => {
    const source = fs.readFileSync(new URL("../patch.ts", import.meta.url), "utf8");
    const signIdx = source.indexOf("signGui(target)");
    const resetIdx = source.indexOf("resetTcc(target)");
    const clearIdx = source.indexOf("clearQuarantine(target)");
    const respawnIdx = source.indexOf("respawnGui(target");
    expect(signIdx).toBeGreaterThan(-1);
    expect(resetIdx).toBeGreaterThan(signIdx);
    expect(clearIdx).toBeGreaterThan(resetIdx);
    expect(respawnIdx).toBeGreaterThan(clearIdx);
    // The changed-only branch opens between the re-sign and the TCC reset.
    const between = source.slice(signIdx, resetIdx);
    expect(between).toContain("if (changed)");
    // Neither call may sit outside the branch: no brace may close between
    // resetTcc and clearQuarantine, nor between clearQuarantine and the
    // respawn offer — a closing brace there would mean the following call
    // drifted out of the changed-only block.
    expect(source.slice(resetIdx, clearIdx)).not.toContain("}");
    expect(source.slice(clearIdx, respawnIdx)).not.toContain("}");
  });
});
