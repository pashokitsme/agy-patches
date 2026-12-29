// Code signing. Only macOS requires re-signing after a binary edit (the
// loader rejects a broken signature on arm64); Windows Authenticode and
// Linux ignore a stale signature, so signing is a no-op there.

import { spawn, spawnSync } from "node:child_process";
import * as path from "node:path";

// Matches Python's shlex.join quoting: quote everything outside [\w@%+=:,./-].
const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,.\/-]+$/;

export function shlexJoin(parts: readonly string[]): string {
  return parts
    .map((part) => (SHELL_SAFE.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`))
    .join(" ");
}

export function run(command: readonly string[], options: { cwd?: string; detach?: boolean } = {}): void {
  console.log(`+ ${shlexJoin(command)}`);
  if (options.detach) {
    // Fire-and-forget launch (e.g. a GUI app): stdio ignored and unref'd so
    // the patcher exits instead of waiting for the launched process, which
    // would otherwise hold the inherited pipes open for the whole session.
    const child = spawn(command[0]!, command.slice(1), { stdio: "ignore", detached: true, cwd: options.cwd });
    // A missing executable surfaces as an "error" event after "ready"; an
    // unlistened EventEmitter "error" throws an unhandled exception, so
    // report it and keep the patcher alive.
    child.on("error", (error) => {
      console.error(`note: failed to launch '${shlexJoin(command)}': ${error.message}`);
    });
    child.unref();
    return;
  }
  const result = spawnSync(command[0]!, command.slice(1), { stdio: "inherit", cwd: options.cwd });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = result.status === null ? `signal ${result.signal}` : `exit status ${result.status}`;
    throw new Error(`Command '${shlexJoin(command)}' returned non-zero ${detail}.`);
  }
}

export function platform(): string {
  return process.platform;
}

export function signBinary(target: string): void {
  if (platform() !== "darwin") {
    return;
  }
  run(["codesign", "--force", "--sign", "-", target]);
  run(["codesign", "--verify", "--strict", target]);
}

// Signs the patched language_server and then the whole app bundle so the
// nested signature stays consistent.
export function signGui(target: string): void {
  if (platform() !== "darwin") {
    return;
  }
  run(["codesign", "--force", "--sign", "-", "--preserve-metadata=entitlements", target]);
  const app = appBundleOf(target);
  if (app !== null) {
    run(["codesign", "--force", "--deep", "--sign", "-", "--preserve-metadata=entitlements", app]);
    run(["codesign", "--verify", "--deep", "--strict", app]);
  }
}

// Re-sign the whole bundle after changing a resource such as app.asar. The
// resource itself is not a standalone signed binary on macOS.
export function signAsar(target: string): void {
  if (platform() !== "darwin") {
    return;
  }
  const app = appBundleOf(target);
  if (app === null) {
    return;
  }
  run(["codesign", "--force", "--deep", "--sign", "-", "--preserve-metadata=entitlements", app]);
  run(["codesign", "--verify", "--deep", "--strict", app]);
}

// Ad-hoc re-signing changes the code identity that macOS TCC keys
// permissions to; grants made against the previous signature stop matching,
// and the app re-prompts with stale state ("granted" in Settings but denied
// at runtime). Reset the app's TCC entries so the next launch asks cleanly
// and the new grants stick. No-op outside macOS.
export function resetTcc(target: string): void {
  if (platform() !== "darwin") {
    return;
  }
  const app = appBundleOf(target);
  if (app === null) {
    return;
  }
  let bundleId = "com.google.antigravity";
  try {
    const result = spawnSync("defaults", ["read", path.join(app, "Contents", "Info.plist"), "CFBundleIdentifier"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status === 0 && result.stdout !== null) {
      const id = result.stdout.toString("utf8").trim();
      if (id.length > 0) {
        bundleId = id;
      }
    }
  } catch {
    // keep the fallback bundle id
  }
  // Best effort: the patch itself already succeeded, so a failing reset
  // (e.g. an unregistered bundle identifier, tccutil exit 64) is reported,
  // not fatal.
  const result = spawnSync("tccutil", ["reset", "All", bundleId], { stdio: "inherit" });
  if (result.status !== 0) {
    console.log(
      `note: tccutil reset All ${bundleId} failed (exit ${result.status ?? "signal"}); ` +
        "reset the app's permissions manually if it keeps prompting",
    );
    return;
  }
  console.log("note: macOS will ask for permissions again on the next launch");
}

// Ad-hoc re-signing keeps the bundle's com.apple.quarantine extended attribute
// in place while the signature is no longer notarized, so Gatekeeper blocks the
// next launch with "Apple could not verify ... is free of malware". Strip the
// quarantine flag recursively from the app bundle. No-fail by design: xattr
// exits non-zero when the attribute is absent, which is not an error here.
export function clearQuarantine(target: string): void {
  if (platform() !== "darwin") {
    return;
  }
  const app = appBundleOf(target);
  if (app === null) {
    return;
  }
  spawnSync("xattr", ["-dr", "com.apple.quarantine", app], { stdio: "ignore" });
}

// <App>.app/Contents/Resources/bin/language_server -> <App>.app
export function appBundleOf(target: string): string | null {
  const dir = path.dirname(target);
  const resources = path.basename(dir) === "bin" ? path.dirname(dir) : dir;
  const isAsar = path.basename(target) === "app.asar" && path.basename(dir) === "Resources";
  if (!isAsar && path.basename(dir) !== "bin") {
    return null;
  }
  if (path.basename(resources) !== "Resources") {
    return null;
  }
  const contents = path.dirname(resources);
  if (path.basename(contents) !== "Contents") {
    return null;
  }
  const app = path.dirname(contents);
  return path.extname(app) === ".app" ? app : null;
}