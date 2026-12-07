import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  applyWslFix,
  inspectWslFix,
  loadFixSnippets,
  parseAsar,
  readFileFromAsar,
} from "../lib/asar.ts";

function sha256(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

interface AsarFileSpec {
  path: string;
  content: Buffer;
  integrity?: boolean;
}

// Builds a synthetic app.asar image in the same layout the repacker produces:
// pickle header (4, headerSize, payloadSize, jsonLen) + JSON + zero padding
// + concatenated file blobs.
function buildAsar(files: AsarFileSpec[]): Buffer {
  const header: { files: Record<string, unknown> } = { files: {} };
  const entries: Array<{ node: Record<string, unknown>; content: Buffer }> = [];
  for (const spec of files) {
    const parts = spec.path.split("/");
    let node = header as Record<string, unknown>;
    for (let i = 0; i < parts.length - 1; i++) {
      node.files = (node.files ?? {}) as Record<string, unknown>;
      const dirKey = parts[i]!;
      node.files[dirKey] = node.files[dirKey] ?? { files: {} };
      node = node.files[dirKey] as Record<string, unknown>;
    }
    const fileNode: Record<string, unknown> = { size: spec.content.length };
    if (spec.integrity) {
      const blockSize = 4 * 1024 * 1024;
      fileNode.integrity = { algorithm: "SHA256", hash: sha256(spec.content), blockSize, blocks: [sha256(spec.content)] };
    }
    (node.files as Record<string, unknown>)[parts[parts.length - 1]!] = fileNode;
    entries.push({ node: fileNode, content: spec.content });
  }
  let cursor = 0;
  for (const entry of entries) {
    entry.node.offset = String(cursor);
    cursor += entry.content.length;
  }
  const json = JSON.stringify(header);
  const jsonLen = Buffer.byteLength(json, "utf8");
  const payloadSize = Math.ceil((4 + jsonLen) / 4) * 4;
  const headerSize = payloadSize + 4;
  const dataStart = 8 + headerSize;
  const out = Buffer.alloc(dataStart + cursor);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerSize, 4);
  out.writeUInt32LE(payloadSize, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.write(json, 16, jsonLen, "utf8");
  let offset = 0;
  for (const entry of entries) {
    entry.content.copy(out, dataStart + offset);
    offset += entry.content.length;
  }
  return out;
}

function wslJsAround(snippet: string): Buffer {
  return Buffer.from(
    `// some module preamble\n${snippet}\n// trailing module code\nfunction other() { return 1; }\n`,
    "utf8",
  );
}

describe("asar WSL fix", () => {
  const { oldText, newText } = loadFixSnippets();

  function syntheticAsar(wslContent: Buffer): Buffer {
    return buildAsar([
      { path: "dist/wsl.js", content: wslContent, integrity: true },
      { path: "dist/other.js", content: Buffer.from("// untouched\n", "utf8"), integrity: true },
      { path: "package.json", content: Buffer.from('{"name":"antigravity"}\n', "utf8") },
    ]);
  }

  test("inspect: original, patched, upstream-changed, ambiguous, missing file", () => {
    expect(inspectWslFix(syntheticAsar(wslJsAround(oldText))).state).toBe("original");
    expect(inspectWslFix(syntheticAsar(wslJsAround(newText))).state).toBe("patched");
    expect(inspectWslFix(syntheticAsar(Buffer.from("function unrelated() {}\n", "utf8"))).state).toBe("upstream-changed");
    expect(inspectWslFix(syntheticAsar(wslJsAround(oldText + "\n" + oldText))).state).toBe("ambiguous");
    expect(inspectWslFix(buildAsar([{ path: "dist/other.js", content: Buffer.from("x\n", "utf8") }])).state).toBe("no-wsl-js");
  });

  test("apply: replaces the snippet, keeps other files, recomputes integrity", () => {
    const original = syntheticAsar(wslJsAround(oldText));
    const result = applyWslFix(original);
    const parsed = parseAsar(result.out);

    const wsl = readFileFromAsar(result.out, parsed, "dist/wsl.js")!;
    expect(wsl.toString("utf8")).toContain(newText);
    expect(wsl.toString("utf8")).not.toContain(oldText);
    // Surrounding module content survived.
    expect(wsl.toString("utf8")).toContain("// some module preamble");
    expect(wsl.toString("utf8")).toContain("function other() { return 1; }");

    const other = readFileFromAsar(result.out, parsed, "dist/other.js")!;
    expect(other.toString("utf8")).toBe("// untouched\n");
    const pkg = readFileFromAsar(result.out, parsed, "package.json")!;
    expect(pkg.toString("utf8")).toBe('{"name":"antigravity"}\n');

    // Integrity recomputed for the replaced file and still valid.
    const header = JSON.parse(JSON.stringify(parsed.header)) as {
      files: { dist: { files: { "wsl.js": { integrity: { hash: string; blocks: string[]; blockSize: number } } } } };
    };
    const wslIntegrity = header.files.dist.files["wsl.js"].integrity;
    expect(wslIntegrity.hash).toBe(sha256(wsl));
    expect(wslIntegrity.blocks[0]).toBe(sha256(wsl));

    // Idempotent: the fixed image inspects as patched, and applying again fails loudly.
    expect(inspectWslFix(result.out).state).toBe("patched");
    expect(() => applyWslFix(result.out)).toThrow(/patched/);
  });

  test("apply: refuses when the upstream pattern is gone", () => {
    const original = syntheticAsar(Buffer.from("function isServerInstalled(distro, version) { return true; }\n", "utf8"));
    expect(() => applyWslFix(original)).toThrow(/upstream-changed/);
  });

  test("parse: rejects garbage", () => {
    expect(() => parseAsar(Buffer.alloc(8))).toThrow(/pickle|too small|malformed/);
    const bad = Buffer.alloc(64);
    bad.writeUInt32LE(4, 0);
    bad.writeUInt32LE(999999, 4); // header size beyond the buffer
    expect(() => parseAsar(bad)).toThrow(/malformed/);
  });
});

// Real-binary round trip: applying the fix to the untouched app.asar backup
// must reproduce the deployed (fixed) app.asar byte-for-byte. Skipped when
// the WSL-mounted Windows install is absent.
const ASAR_ROOT = "/mnt/c/Users/me/scoop/apps/antigravity";

function findRealAsars(): { orig: string; deployed: string } | null {
  try {
    for (const version of fs.readdirSync(ASAR_ROOT)) {
      const orig = path.join(ASAR_ROOT, version, "resources", "app.asar.orig");
      const deployed = path.join(ASAR_ROOT, version, "resources", "app.asar");
      if (fs.existsSync(orig) && fs.existsSync(deployed)) {
        return { orig, deployed };
      }
    }
  } catch {
    // no WSL-mounted Windows install
  }
  return null;
}

const real = findRealAsars();
const maybeReal = real === null ? describe.skip : describe;
maybeReal("real app.asar", () => {
  test("applyWslFix(app.asar.orig) reproduces the deployed app.asar byte-for-byte", () => {
    const origData = fs.readFileSync(real!.orig);
    expect(inspectWslFix(origData).state).toBe("original");
    const result = applyWslFix(origData);
    const deployed = fs.readFileSync(real!.deployed);
    expect(result.out.equals(deployed)).toBe(true);
  });

  test("the deployed app.asar inspects as patched", () => {
    expect(inspectWslFix(fs.readFileSync(real!.deployed)).state).toBe("patched");
  });
});
