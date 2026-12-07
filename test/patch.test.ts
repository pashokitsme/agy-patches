import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadFixSnippets } from "../lib/asar.ts";
import { inspectAsarTarget } from "../patch.ts";
import { buildAsar, wslJsAround } from "./asar.test.ts";

// G1 red-first: an unpacked target must reflect the real state of the
// on-disk dist/wsl.js in app.asar.unpacked/, not always "original, ready
// to patch" (the apply path already prints "already patched" correctly).
describe("inspectAsarTarget: unpacked targets", () => {
  const { oldText, newText } = loadFixSnippets();

  // Builds <tmp>/app.asar with an unpacked dist/wsl.js node plus the real
  // on-disk file (null: no app.asar.unpacked directory at all).
  function unpackedFixture(diskContent: Buffer | null): string {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-patch-")));
    const asarPath = path.join(root, "app.asar");
    fs.writeFileSync(
      asarPath,
      buildAsar([{ path: "dist/wsl.js", content: Buffer.from("// placeholder\n", "utf8"), unpacked: true }]),
    );
    if (diskContent !== null) {
      const diskFile = path.join(`${asarPath}.unpacked`, "dist", "wsl.js");
      fs.mkdirSync(path.dirname(diskFile), { recursive: true });
      fs.writeFileSync(diskFile, diskContent);
    }
    return asarPath;
  }

  test("an unpacked fixture with a patched disk file reports already patched", () => {
    const state = inspectAsarTarget(unpackedFixture(wslJsAround(newText)));
    expect(state.status).toBe("patched");
    expect(state.stateText).toBe("already patched");
    expect(state.sites).toHaveLength(0);
  });

  test("an unpacked fixture with an original disk file stays patchable", () => {
    const state = inspectAsarTarget(unpackedFixture(wslJsAround(oldText)));
    expect(state.status).toBe("original");
    expect(state.stateText).toBe("original, ready to patch");
    expect(state.sites).toHaveLength(1);
  });

  test("an unpacked fixture with a missing disk file reports guidance", () => {
    const state = inspectAsarTarget(unpackedFixture(null));
    expect(state.status).toBe("error");
    expect(state.stateText).toContain("app.asar.unpacked");
  });
});