import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { detect, vaToOffset, offsetToVa } from "../lib/container.ts";
import { compareVersionsDesc } from "../lib/discover.ts";
import { elf, machoArm64, peX64 } from "./fixtures.ts";

describe("synthetic containers", () => {
  test("Mach-O arm64: format, arch, exec region, text section", () => {
    const { data, codeOffset } = machoArm64(Buffer.alloc(0x40, 0x90));
    const container = detect(data);
    expect(container.format).toBe("macho");
    expect(container.arch).toBe("arm64");
    expect(container.execRegions).toEqual([{ start: 0, end: codeOffset + 0x40 }]);
    expect(container.text).toEqual({ vaddr: 0x100000000, file: codeOffset });
  });

  test("PE x64: format, arch, exec region, text section with image base", () => {
    const { data, codeOffset } = peX64(Buffer.alloc(0x40, 0x90));
    const container = detect(data);
    expect(container.format).toBe("pe");
    expect(container.arch).toBe("x64");
    expect(container.execRegions).toEqual([{ start: codeOffset, end: codeOffset + 0x40 }]);
    expect(container.text).toEqual({ vaddr: 0x140001000, file: codeOffset });
  });

  test("ELF x64 and arm64: arch from e_machine, exec region, text section", () => {
    for (const arch of ["x64", "arm64"] as const) {
      const { data, codeOffset } = elf(Buffer.alloc(0x40, 0x90), arch);
      const container = detect(data);
      expect(container.format).toBe("elf");
      expect(container.arch).toBe(arch);
      expect(container.execRegions).toEqual([{ start: 0, end: codeOffset + 0x40 }]);
      expect(container.text).toEqual({ vaddr: 0x100000000 + codeOffset, file: codeOffset });
    }
  });

  test("va/file round trip through mappings", () => {
    const { data, codeOffset } = peX64(Buffer.alloc(0x80, 0x90));
    const container = detect(data);
    const fileOffset = codeOffset + 0x20;
    const va = offsetToVa(container, fileOffset);
    expect(va).toBe(0x140001000 + 0x20);
    expect(vaToOffset(container, va!)).toBe(fileOffset);
    expect(vaToOffset(container, 0x140001000 + 0x5000)).toBeNull();
  });

  test("garbage input is rejected", () => {
    expect(() => detect(Buffer.alloc(16))).toThrow(/unknown executable format|too small/);
    const badPe = Buffer.alloc(0x100);
    badPe.write("MZ", 0, "latin1");
    expect(() => detect(badPe)).toThrow(/PE signature/);
  });
});

// Real binaries: read-only detection. Skipped when the file is absent.
const REAL = {
  agy: `${os.homedir()}/.local/bin/agy`,
  gui: "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
  winLs: `${os.homedir()}/Downloads/2.38.0/resources/bin/language_server.exe`,
};

// The WSL server install placed by the Windows Antigravity app, if present.
function wslServerPath(): string | null {
  const binRoot = path.join(os.homedir(), ".antigravity-server", "bin");
  try {
    const versions = fs
      .readdirSync(binRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareVersionsDesc);
    const latest = versions[0]!;
    const candidate = path.join(binRoot, latest, "language_server");
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function head(path: string, bytes = 1024 * 1024): Buffer {
  const fd = fs.openSync(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    fs.readSync(fd, buffer, 0, bytes, 0);
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

const maybeMac = process.platform === "darwin" && fs.existsSync(REAL.agy) ? describe : describe.skip;
maybeMac("real macOS binaries", () => {
  test("agy is Mach-O arm64 with a text section", () => {
    const container = detect(head(REAL.agy));
    expect(container.format).toBe("macho");
    expect(container.arch).toBe("arm64");
    expect(container.text).not.toBeNull();
    expect(container.execRegions.length).toBeGreaterThan(0);
  });

  test("language_server is Mach-O arm64 with a text section", () => {
    const container = detect(head(REAL.gui));
    expect(container.format).toBe("macho");
    expect(container.arch).toBe("arm64");
    expect(container.text).not.toBeNull();
  });
});

// ELF section headers live at the end of the file, so real-binary detection
// needs the whole file, not just the first megabyte.
function whole(target: string): Buffer {
  return fs.readFileSync(target);
}

const maybeLinux = process.platform === "linux" && fs.existsSync(REAL.agy) ? describe : describe.skip;
maybeLinux("real Linux binaries", () => {
  test("agy is an ELF with a text section", () => {
    const container = detect(whole(REAL.agy));
    expect(container.format).toBe("elf");
    expect(["x64", "arm64"]).toContain(container.arch);
    expect(container.text).not.toBeNull();
    expect(container.execRegions.length).toBeGreaterThan(0);
  });
});

const wslLs = wslServerPath();
const maybeWsl = process.platform === "linux" && wslLs !== null ? describe : describe.skip;
maybeWsl("real WSL language server", () => {
  test("language_server is an ELF with a text section", () => {
    const container = detect(whole(wslLs!));
    expect(container.format).toBe("elf");
    expect(["x64", "arm64"]).toContain(container.arch);
    expect(container.text).not.toBeNull();
    expect(container.execRegions.length).toBeGreaterThan(0);
  });
});

const maybeWin = fs.existsSync(REAL.winLs) ? describe : describe.skip;
maybeWin("real Windows binary", () => {
  test("language_server.exe is PE x64 with .text at 0x600", () => {
    const container = detect(head(REAL.winLs));
    expect(container.format).toBe("pe");
    expect(container.arch).toBe("x64");
    expect(container.text).toEqual({ vaddr: 0x140001000, file: 0x600 });
    // The 2.38.0 gate must sit inside an executable region.
    expect(container.execRegions.some((region) => 0x338720a >= region.start && 0x338720a < region.end)).toBe(true);
  });
});