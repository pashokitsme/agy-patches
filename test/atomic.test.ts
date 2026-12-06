import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applySites, backupTarget } from "../lib/atomic.ts";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-atomic-"));
}

describe("applySites", () => {
  test("applies all sites atomically and leaves no temp files", () => {
    const dir = tempDir();
    const target = path.join(dir, "bin");
    const before = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0, 0, 0, 0]);
    fs.writeFileSync(target, before);
    const result = applySites(target, [
      { note: "a", offset: 0, original: before.subarray(0, 2), replacement: Buffer.from([1, 2]) },
      { note: "b", offset: 4, original: before.subarray(4, 8), replacement: Buffer.from([3, 4, 5, 6]) },
    ]);
    expect(fs.readFileSync(target)).toEqual(Buffer.from([1, 2, 0xbe, 0xef, 3, 4, 5, 6]));
    expect(result.changes.map((change) => change.note)).toEqual(["a", "b"]);
    expect(fs.readdirSync(dir)).toEqual(["bin"]);
  });

  test("a stale original aborts without touching the target", () => {
    const dir = tempDir();
    const target = path.join(dir, "bin");
    const before = Buffer.from([0xde, 0xad, 0, 0]);
    fs.writeFileSync(target, before);
    expect(() =>
      applySites(target, [{ note: "a", offset: 0, original: Buffer.from([9, 9]), replacement: Buffer.from([1, 1]) }]),
    ).toThrow(/changed while patching/);
    expect(fs.readFileSync(target)).toEqual(before);
    expect(fs.readdirSync(dir)).toEqual(["bin"]);
  });

  test("rejects an empty site list", () => {
    const dir = tempDir();
    const target = path.join(dir, "bin");
    fs.writeFileSync(target, Buffer.alloc(4));
    expect(() => applySites(target, [])).toThrow(/no sites/);
  });
});

describe("backupTarget", () => {
  test("copies the target under ~/.agy-patches/backups and verifies it", () => {
    const dir = tempDir();
    const target = path.join(dir, "tool");
    const before = Buffer.from([1, 2, 3, 4]);
    fs.writeFileSync(target, before);
    const backup = backupTarget(target);
    try {
      expect(backup.startsWith(path.join(os.homedir(), ".agy-patches", "backups", "tool"))).toBe(true);
      expect(fs.readFileSync(backup)).toEqual(before);
    } finally {
      fs.rmSync(backup);
      fs.rmSync(path.dirname(backup), { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
