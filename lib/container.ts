// Detects the executable container format (Mach-O / PE / ELF), the target
// architecture from the file header (never from the host: on Windows-on-ARM64
// an x64 backend runs under emulation and the host arch lies), and the
// executable file regions where instruction patterns may live.

export type Format = "macho" | "pe" | "elf";
export type Arch = "arm64" | "x64";

export interface ExecRegion {
  start: number;
  end: number; // exclusive, file offsets
}

export interface Mapping {
  vaddr: number; // virtual address start (PE RVA / ELF vaddr / Mach-O vmaddr)
  file: number; // file offset start
  size: number;
}

export interface Container {
  format: Format;
  arch: Arch;
  execRegions: readonly ExecRegion[];
  mappings: readonly Mapping[];
  // Primary code section (__text / .text), used to anchor Go pclntab entries.
  text: { vaddr: number; file: number } | null;
}

// Maps a virtual address to a file offset using the container mappings.
// Returns null when the address falls outside every mapping.
export function vaToOffset(container: Container, va: number): number | null {
  for (const mapping of container.mappings) {
    if (va >= mapping.vaddr && va < mapping.vaddr + mapping.size) {
      return mapping.file + (va - mapping.vaddr);
    }
  }
  return null;
}

// Maps a file offset to a virtual address. Returns null when the offset
// falls outside every mapping.
export function offsetToVa(container: Container, offset: number): number | null {
  for (const mapping of container.mappings) {
    if (offset >= mapping.file && offset < mapping.file + mapping.size) {
      return mapping.vaddr + (offset - mapping.file);
    }
  }
  return null;
}

export class ContainerError extends Error {}

function u16(data: Buffer, offset: number): number {
  return data.readUInt16LE(offset);
}

function u32(data: Buffer, offset: number): number {
  return data.readUInt32LE(offset);
}

function detectPe(data: Buffer): Container {
  if (data.length < 0x100 || data.readUInt16LE(0) !== 0x5a4d) {
    throw new ContainerError("not a PE file: bad MZ signature");
  }
  const pe = u32(data, 0x3c);
  if (pe + 24 > data.length || data.readUInt32LE(pe) !== 0x00004550) {
    throw new ContainerError("not a PE file: bad PE signature");
  }
  const machine = u16(data, pe + 4);
  const sections = u16(data, pe + 6);
  const optSize = u16(data, pe + 20);
  let arch: Arch;
  if (machine === 0x8664) arch = "x64";
  else if (machine === 0xaa64) arch = "arm64";
  else throw new ContainerError(`unsupported PE machine type 0x${machine.toString(16)}`);
  if (sections === 0 || sections > 96 || pe + 24 + optSize + sections * 40 > data.length) {
    throw new ContainerError("malformed PE header");
  }
  const execRegions: ExecRegion[] = [];
  const mappings: Mapping[] = [];
  const table = pe + 24 + optSize;
  const IMAGE_SCN_MEM_EXECUTE = 0x20000000;
  const optMagic = u16(data, pe + 24);
  // PE32+ optional header: ImageBase (8 bytes) at optional+24.
  const imageBase = optMagic === 0x20b ? Number(data.readBigUInt64LE(pe + 24 + 24)) : u32(data, pe + 24 + 28);
  let text: { vaddr: number; file: number } | null = null;
  let textRawSize = 0;
  for (let i = 0; i < sections; i++) {
    const section = table + i * 40;
    const virtualSize = u32(data, section + 8);
    const virtualAddress = u32(data, section + 12);
    const rawSize = u32(data, section + 16);
    const rawPointer = u32(data, section + 20);
    const flags = u32(data, section + 36);
    const size = virtualSize > 0 ? virtualSize : rawSize;
    if (size > 0 && rawSize > 0) {
      // Store absolute VAs (image base + RVA) so that va arithmetic is
      // consistent with the pclntab text start.
      mappings.push({ vaddr: imageBase + virtualAddress, file: rawPointer, size });
    }
    if ((flags & IMAGE_SCN_MEM_EXECUTE) !== 0 && rawSize > 0) {
      execRegions.push({ start: rawPointer, end: rawPointer + rawSize });
      if (rawSize > textRawSize) {
        textRawSize = rawSize;
        text = { vaddr: imageBase + virtualAddress, file: rawPointer };
      }
    }
  }
  if (execRegions.length === 0) {
    throw new ContainerError("PE file has no executable sections");
  }
  return { format: "pe", arch, execRegions, mappings, text };
}

function detectElf(data: Buffer): Container {
  if (data.length < 64 || data[0] !== 0x7f || (data.readUInt32LE(1) & 0xffffff) !== 0x464c45) {
    throw new ContainerError("not an ELF file: bad magic");
  }
  const is64 = data[4] === 2;
  const little = data[5] === 1;
  if (!is64 || !little) {
    throw new ContainerError("ELF must be 64-bit little-endian");
  }
  const machine = u16(data, 0x12);
  let arch: Arch;
  if (machine === 0x3e) arch = "x64";
  else if (machine === 0xb7) arch = "arm64";
  else throw new ContainerError(`unsupported ELF machine type 0x${machine.toString(16)}`);
  const phoff = Number(data.readBigUInt64LE(0x20));
  const phentsize = u16(data, 0x36);
  const phnum = u16(data, 0x38);
  if (phnum === 0 || phnum > 64 || phoff + phnum * phentsize > data.length) {
    throw new ContainerError("malformed ELF program headers");
  }
  const execRegions: ExecRegion[] = [];
  const mappings: Mapping[] = [];
  const PT_LOAD = 1;
  const PF_X = 1;
  for (let i = 0; i < phnum; i++) {
    const ph = phoff + i * phentsize;
    const type = u32(data, ph);
    const flags = u32(data, ph + 4);
    const offset = Number(data.readBigUInt64LE(ph + 8));
    const vaddr = Number(data.readBigUInt64LE(ph + 16));
    const fileSize = Number(data.readBigUInt64LE(ph + 32));
    if (type === PT_LOAD && fileSize > 0) {
      mappings.push({ vaddr, file: offset, size: fileSize });
      if ((flags & PF_X) !== 0) {
        execRegions.push({ start: offset, end: offset + fileSize });
      }
    }
  }
  if (execRegions.length === 0) {
    throw new ContainerError("ELF file has no executable segments");
  }
  // Locate .text via section headers (SHF_EXECINSTR, largest section). Go
  // binaries keep section headers even when stripped.
  let text: { vaddr: number; file: number } | null = null;
  const shoff = Number(data.readBigUInt64LE(0x28));
  const shentsize = u16(data, 0x3a);
  const shnum = u16(data, 0x3c);
  if (shoff > 0 && shnum > 0 && shnum <= 4096 && shoff + shnum * shentsize <= data.length) {
    const SHF_EXECINSTR = 0x4;
    let textSize = 0;
    for (let i = 0; i < shnum; i++) {
      const sh = shoff + i * shentsize;
      const flags = Number(data.readBigUInt64LE(sh + 8));
      const addr = Number(data.readBigUInt64LE(sh + 16));
      const offset = Number(data.readBigUInt64LE(sh + 24));
      const size = Number(data.readBigUInt64LE(sh + 32));
      if ((flags & SHF_EXECINSTR) !== 0 && size > textSize) {
        textSize = size;
        text = { vaddr: addr, file: offset };
      }
    }
  }
  return { format: "elf", arch, execRegions, mappings, text };
}

const MH_MAGIC = 0xfeedface;
const MH_CIGAM = 0xcefaedfe;
const MH_MAGIC_64 = 0xfeedfacf;
const MH_CIGAM_64 = 0xcffaedfe;
const FAT_MAGIC = 0xcafebabe;
const FAT_CIGAM = 0xbebafeca;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;
const LC_SEGMENT = 0x1;
const LC_SEGMENT_64 = 0x19;
const VM_PROT_EXECUTE = 0x4;

function archFromCputype(cputype: number): Arch | null {
  if (cputype === CPU_TYPE_ARM64) return "arm64";
  if (cputype === CPU_TYPE_X86_64) return "x64";
  return null;
}

// A slice's endianness is given by its own magic: reading it as LE yields
// the *_CIGAM constants for a big-endian slice and the plain constants for
// a little-endian one.
function readMagic(data: Buffer, base: number): number {
  return data.readUInt32LE(base);
}

function detectMachOSlice(data: Buffer, base: number): Container {
  const magic = readMagic(data, base);
  let little: boolean;
  let headerSize: number;
  if (magic === MH_MAGIC_64) {
    little = true;
    headerSize = 32;
  } else if (magic === MH_CIGAM_64) {
    little = false;
    headerSize = 32;
  } else if (magic === MH_MAGIC) {
    little = true;
    headerSize = 28;
  } else if (magic === MH_CIGAM) {
    little = false;
    headerSize = 28;
  } else {
    throw new ContainerError(`not a Mach-O file: bad magic 0x${magic.toString(16)}`);
  }
  const read32 = (offset: number) => (little ? data.readUInt32LE(offset) : data.readUInt32BE(offset));
  const read64 = (offset: number) => {
    const value = little ? data.readBigUInt64LE(offset) : data.readBigUInt64BE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ContainerError("Mach-O file offset is out of safe integer range");
    }
    return Number(value);
  };
  const cputype = read32(base + 4);
  const arch = archFromCputype(cputype);
  if (arch === null) {
    throw new ContainerError(`unsupported Mach-O cputype 0x${cputype.toString(16)}`);
  }
  const ncmds = read32(base + 16);
  if (ncmds === 0 || ncmds > 4096 || base + headerSize + ncmds * 8 > data.length) {
    throw new ContainerError("malformed Mach-O header");
  }
  const execRegions: ExecRegion[] = [];
  const mappings: Mapping[] = [];
  let text: { vaddr: number; file: number } | null = null;
  let command = base + headerSize;
  for (let i = 0; i < ncmds; i++) {
    const cmd = read32(command);
    const cmdSize = read32(command + 4);
    if (cmdSize < 8 || command + cmdSize > data.length) {
      throw new ContainerError("malformed Mach-O load command");
    }
    if (cmd === LC_SEGMENT_64 || cmd === LC_SEGMENT) {
      // segment_command(_64): segname[16] at +8; 64-bit: vmaddr(8) at +24,
      // fileoff(8) at +40, filesize(8) at +48, maxprot(4) at +56, nsects(4)
      // at +64, sections at +72 (section_64, 80 bytes). 32-bit: vmaddr(4) at
      // +24, fileoff(4) at +32, filesize(4) at +36, maxprot(4) at +40,
      // nsects(4) at +48, sections at +56 (section, 68 bytes).
      const is64Bit = cmd === LC_SEGMENT_64;
      const vmaddr = is64Bit ? read64(command + 24) : read32(command + 24);
      const fileoff = is64Bit ? read64(command + 40) : read32(command + 32);
      const fileSize = is64Bit ? read64(command + 48) : read32(command + 36);
      const maxprot = read32(command + (is64Bit ? 56 : 40));
      const nsects = read32(command + (is64Bit ? 64 : 48));
      const segname = data.subarray(command + 8, command + 24).toString("latin1").replace(/\0.*$/, "");
      if (fileSize > 0) {
        mappings.push({ vaddr: vmaddr, file: fileoff, size: fileSize });
      }
      if (nsects > 0 && nsects <= 512) {
        const sectionSize = is64Bit ? 80 : 68;
        for (let s = 0; s < nsects; s++) {
          const section = command + (is64Bit ? 72 : 56) + s * sectionSize;
          const sectname = data.subarray(section, section + 16).toString("latin1").replace(/\0.*$/, "");
          if (sectname === "__text") {
            const addr = is64Bit ? read64(section + 32) : read32(section + 32);
            const offset = is64Bit ? read32(section + 48) : read32(section + 40);
            text = { vaddr: addr, file: offset };
          }
        }
      }
      if ((maxprot & VM_PROT_EXECUTE) !== 0 || segname === "__TEXT") {
        execRegions.push({ start: fileoff, end: fileoff + fileSize });
      }
    }
    command += cmdSize;
  }
  if (execRegions.length === 0) {
    throw new ContainerError("Mach-O file has no executable segments");
  }
  return { format: "macho", arch, execRegions, mappings, text };
}

function detectMachO(data: Buffer): Container {
  const magic = data.readUInt32LE(0);
  if (magic === FAT_MAGIC || magic === FAT_CIGAM) {
    // Universal binary. Disk bytes "ca fe ba be" read as LE give FAT_CIGAM
    // and mean big-endian fat_arch entries; the reverse means LE entries.
    const little = magic === FAT_MAGIC;
    const read = (offset: number) => (little ? data.readUInt32LE(offset) : data.readUInt32BE(offset));
    const count = read(4);
    if (count === 0 || count > 64) {
      throw new ContainerError("malformed fat header");
    }
    let fallback: Container | null = null;
    for (let i = 0; i < count; i++) {
      const entry = 8 + i * 20;
      if (entry + 20 > data.length) {
        throw new ContainerError("malformed fat arch entry");
      }
      const cputype = read(entry);
      const offset = read(entry + 8);
      if (archFromCputype(cputype) === null) {
        continue;
      }
      const slice = detectMachOSlice(data, offset);
      if (process.arch === slice.arch) {
        return slice;
      }
      fallback ??= slice;
    }
    if (fallback !== null) {
      return fallback;
    }
    throw new ContainerError("fat Mach-O has no arm64 or x64 slice");
  }
  return detectMachOSlice(data, 0);
}

export function detect(data: Buffer): Container {
  if (data.length < 4) {
    throw new ContainerError("file too small to be an executable");
  }
  if (data.readUInt16LE(0) === 0x5a4d) {
    return detectPe(data);
  }
  if (data[0] === 0x7f && data[1] === 0x45 && data[2] === 0x4c && data[3] === 0x46) {
    return detectElf(data);
  }
  const magic = data.readUInt32LE(0);
  if (
    magic === MH_MAGIC ||
    magic === MH_CIGAM ||
    magic === MH_MAGIC_64 ||
    magic === MH_CIGAM_64 ||
    magic === FAT_MAGIC ||
    magic === FAT_CIGAM
  ) {
    return detectMachO(data);
  }
  throw new ContainerError(`unknown executable format (magic 0x${magic.toString(16)})`);
}