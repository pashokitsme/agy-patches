// Terminal UI: raw-ANSI multi-select menu with a graceful fallback to the
// line-based prompts when stdin is not a TTY (pipes, CI). Zero dependencies.
//
// Keys in menu mode: up/down (or j/k) move, space (or tab) toggles, "a"
// toggles all, Enter confirms, q / Esc / Ctrl-C cancels. Only the targets
// that still need patching start selected, so plain Enter means "patch
// everything not patched" — the same default as the line UX.

import * as readline from "node:readline/promises";

export class Cancelled extends Error {}

export interface MenuItem {
  label: string;
  detail: string;
  state: string;
  selectable: boolean;
  // Checked by default when the menu opens. Callers use this to pre-select
  // only the targets that still need work, so a repeated run does not re-patch
  // everything; it must imply selectable.
  checked: boolean;
}

const colorEnabled = Boolean(process.stdout.isTTY) && !("NO_COLOR" in process.env);

function paint(code: string, text: string): string {
  return colorEnabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const color = {
  green: (text: string) => paint("32", text),
  yellow: (text: string) => paint("33", text),
  dim: (text: string) => paint("2", text),
  cyan: (text: string) => paint("36", text),
  bold: (text: string) => paint("1", text),
  red: (text: string) => paint("31", text),
};

export function stateColor(state: string): (text: string) => string {
  if (state.startsWith("patched")) {
    return color.green;
  }
  if (state.startsWith("original")) {
    return color.yellow;
  }
  return color.dim;
}

export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

// SGR colour sequences used by the paint helpers below; they occupy no screen
// columns, so they must be stripped before measuring a line's visible width.
const SGR_PATTERN = /\x1b\[[0-9;]*m/g;

// Approximate terminal display width per code point (wcwidth-style). Frame
// counting only needs wrap rows to be right, not exact glyph metrics: East
// Asian Wide/Fullwidth and emoji occupy two columns, combining marks, joiners
// and variation selectors occupy none, everything else one. The tables cover
// the common blocks and are deliberately approximate; ranges are sorted and
// non-overlapping, so a binary search suffices.
const ZERO_WIDTH_RANGES: readonly (readonly [number, number])[] = [
  [0x0300, 0x036f], // Combining diacritical marks
  [0x0483, 0x0489], // Cyrillic combining marks
  [0x0591, 0x05f4], // Hebrew points and marks (approximate)
  [0x0610, 0x061a], // Arabic small marks
  [0x064b, 0x065f], // Arabic combining marks
  [0x0670, 0x0670], // Arabic superscript alef
  [0x06d6, 0x06ed], // Arabic small marks high
  [0x0711, 0x0711], // Syriac combining mark
  [0x0730, 0x074a], // Arabic small vowel below
  [0x07a6, 0x07b0], // Arabic doubling marks
  [0x07eb, 0x07f3], // Nko marking
  [0x0816, 0x082d], // Arabic small marks extended
  [0x0859, 0x085b], // Arabic small mark below
  [0x08d3, 0x0903], // Arabic indication marks, Devanagari vowel signs
  [0x093a, 0x093a], // Devanagari vowel sign (approximate)
  [0x093c, 0x093c], // Devanagari sign (approximate)
  [0x0941, 0x0948], // Devanagari vowel signs
  [0x094d, 0x094d], // Devanagari sign virama
  [0x0951, 0x0957], // Vedic accent marks
  [0x0962, 0x0963], // Vedic vowel signs
  [0x09bc, 0x09bc], // Bengali sign virama (approximate)
  [0x0c00, 0x0c00], // Telugu sign (approximate)
  [0x0d00, 0x0d01], // Malayalam sign (approximate)
  [0x0e31, 0x0e31], // Thai Mai Han Akat (approximate)
  [0x0e34, 0x0e3a], // Thai combining vowel marks
  [0x0e47, 0x0e4e], // Thai combining marks
  [0x0eb1, 0x0eb1], // Lao sign (approximate)
  [0x0eb4, 0x0ebc], // Lao combining vowel marks
  [0x0ec8, 0x0ecd], // Lao combining marks (approximate)
  [0x0f18, 0x0f19], // Tibetan sign (approximate)
  [0x0f35, 0x0f35], // Tibetan mark (approximate)
  [0x0f37, 0x0f37], // Tibetan mark (approximate)
  [0x0f39, 0x0f39], // Tibetan mark (approximate)
  [0x0f71, 0x0f7e], // Tibetan vowel signs
  [0x0f80, 0x0f84], // Tibetan vowel signs (approximate)
  [0x0f86, 0x0f87], // Tibetan vowel signs (approximate)
  [0x0f8d, 0x0fbc], // Tibetan marks (approximate)
  [0x0fbe, 0x0fc5], // Tibetan marks (approximate)
  [0x0fc6, 0x0fc6], // Tibetan mark (approximate)
  [0x102b, 0x103e], // Myanmar combining marks
  [0x1056, 0x1059], // Myanmar vowel signs (approximate)
  [0x105e, 0x1060], // Myanmar vowel signs (approximate)
  [0x1071, 0x1074], // Myanmar vowel signs (approximate)
  [0x1082, 0x1085], // Myanmar vowel signs (approximate)
  [0x1086, 0x108d], // Myanmar vowel signs (approximate)
  [0x108f, 0x108f], // Myanmar vowel sign (approximate)
  [0x109a, 0x109d], // Myanmar vowel signs (approximate)
  [0x135d, 0x135f], // Ethiopic combining marks
  [0x17b4, 0x17b5], // Buginese vowel signs (approximate)
  [0x17b7, 0x17bd], // Javanese vowel signs (approximate)
  [0x180b, 0x180e], // Mongolian free variation selectors
  [0x1ab0, 0x1abe], // Combining diacritical marks supplement (approximate)
  [0x1dc0, 0x1df5], // Combining diacritical marks extended (approximate)
  [0x1dfc, 0x1dff], // Combining diacritical marks supplement (approximate)
  [0x200b, 0x200f], // ZWSP, ZWNJ, ZWJ, LRM, RLM
  [0x202a, 0x202e], // Bidi embedding and override controls
  [0x2060, 0x2064], // Word joiner, invisible operators
  [0xfe00, 0xfe0f], // Variation selectors
  [0xfe20, 0xfe2f], // Combining half marks
  [0xe0100, 0xe01ef], // Variation selectors supplement
];

const WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], // Hangul Jamo
  [0x231a, 0x231b], // Watch, hourglass
  [0x2329, 0x2329], // Left-pointing angle bracket
  [0x232a, 0x232a], // Right-pointing angle bracket
  [0x23e9, 0x23ec], // Media control symbols
  [0x23f0, 0x23f0], // Alarm clock
  [0x23f3, 0x23f3], // Hourglass with flowing sand
  [0x25fd, 0x25fe], // Geometric shapes
  [0x2614, 0x2615], // Umbrella with rain drops, hot beverage
  [0x2630, 0x2637], // Trigrams
  [0x2648, 0x2653], // Zodiac signs
  [0x267f, 0x267f], // Wheelchair symbol
  [0x2693, 0x2693], // Anchor
  [0x26a1, 0x26a1], // High voltage
  [0x26aa, 0x26ab], // Large circles
  [0x26bd, 0x26be], // Sports balls
  [0x26c4, 0x26c5], // Snowman, sun behind cloud
  [0x26ce, 0x26ce], // Ophiuchus
  [0x26d4, 0x26d4], // No entry
  [0x26ea, 0x26ea], // Church
  [0x26f2, 0x26f3], // Fountain, flag in hole
  [0x26f5, 0x26f5], // Sailboat
  [0x26fa, 0x26fa], // Tent
  [0x26fd, 0x26fd], // Fuel pump
  [0x2705, 0x2705], // White heavy check mark
  [0x270a, 0x270b], // Raised fists
  [0x2728, 0x2728], // Sparkles
  [0x274c, 0x274c], // Cross mark
  [0x274e, 0x274e], // Negative squared cross mark
  [0x2753, 0x2755], // Question and exclamation marks
  [0x2757, 0x2757], // Heavy exclamation mark
  [0x2763, 0x2764], // Heart exclamation, heavy black heart
  [0x2795, 0x2797], // Heavy plus and minus signs
  [0x27b0, 0x27b0], // Return indicator
  [0x27bf, 0x27bf], // Double curly loop
  [0x2b1b, 0x2b1c], // Large squares
  [0x2b50, 0x2b50], // White medium star
  [0x2b55, 0x2b55], // Heavy large circle
  [0x2e80, 0x303e], // CJK radicals through CJK symbols
  [0x3041, 0x33ff], // Hiragana through CJK compatibility
  [0x3400, 0x4dbf], // CJK unified ideographs extension A
  [0x4e00, 0x9fff], // CJK unified ideographs
  [0xa000, 0xa4cf], // Yi syllables and radicals
  [0xa960, 0xa97f], // Hangul Jamo extended A
  [0xac00, 0xd7a3], // Hangul syllables
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xfe10, 0xfe19], // Vertical forms
  [0xfe30, 0xfe52], // CJK compatibility forms
  [0xfe54, 0xfe66], // Small form variants
  [0xfe68, 0xfe6b], // Small form variants
  [0xff00, 0xff60], // Fullwidth forms
  [0xffe0, 0xffe6], // Fullwidth signs
  [0x16fe0, 0x16fe4], // Tangut components
  [0x17000, 0x187f7], // Tangut
  [0x18800, 0x18cd5], // Tangut supplement
  [0x1b000, 0x1b11f], // Kana supplement
  [0x1f004, 0x1f004], // Mahjong tile red dragon
  [0x1f0cf, 0x1f0cf], // Playing card black joker
  [0x1f18e, 0x1f18e], // Negative squared AB
  [0x1f191, 0x1f191], // Squared CL
  [0x1f193, 0x1f19a], // Squared VPN and related
  [0x1f1e6, 0x1f1ff], // Regional indicators (flags)
  [0x1f200, 0x1f202], // Squared katakana
  [0x1f210, 0x1f23b], // Miscellaneous squared CJK
  [0x1f240, 0x1f248], // Tortoise shell squared marks
  [0x1f250, 0x1f251], // Circled ideographic fortunate/perfect
  [0x1f260, 0x1f265], // Squared CJK communication
  [0x1f300, 0x1f320], // Miscellaneous symbols and pictographs
  [0x1f32d, 0x1f335], // Weather and nature pictographs
  [0x1f337, 0x1f37c], // Plant and food pictographs
  [0x1f37e, 0x1f393], // Beverage and object pictographs
  [0x1f3a0, 0x1f3ca], // Activity pictographs
  [0x1f3cf, 0x1f3d3], // Building and place pictographs
  [0x1f3e0, 0x1f3f0], // Building pictographs
  [0x1f3f4, 0x1f3f4], // Waving black flag
  [0x1f3f8, 0x1f3fa], // Sports and place pictographs
  [0x1f400, 0x1f43e], // Animal pictographs
  [0x1f440, 0x1f440], // Eyes
  [0x1f442, 0x1f4fc], // Body and object pictographs
  [0x1f4ff, 0x1f53d], // Objects and geometric shapes
  [0x1f54b, 0x1f54e], // Religious pictographs
  [0x1f550, 0x1f567], // Clock faces
  [0x1f57a, 0x1f57a], // Man dancing
  [0x1f595, 0x1f596], // Hand gestures
  [0x1f5a4, 0x1f5a4], // Frame with picture
  [0x1f5fb, 0x1f64f], // Objects and people pictographs
  [0x1f680, 0x1f6c5], // Transport and map pictographs
  [0x1f6cc, 0x1f6cc], // Person with ball (golfer)
  [0x1f6d0, 0x1f6d2], // Motorway and related pictographs
  [0x1f6d5, 0x1f6d7], // Motorway and related pictographs
  [0x1f6dd, 0x1f6df], // Airplane departure and related
  [0x1f6eb, 0x1f6ec], // Aerial tramway and monorail
  [0x1f6f4, 0x1f6fc], // Iconic pictographs
  [0x1f7e0, 0x1f7eb], // Geometric shapes extended
  [0x1f7f0, 0x1f7f0], // Heavy equals sign
  [0x1f90c, 0x1f93a], // Hand and body pictographs extended
  [0x1f93c, 0x1f945], // People and activity pictographs extended
  [0x1f947, 0x1f978], // Medal and face pictographs extended
  [0x1f97a, 0x1f9cb], // Face and animal pictographs extended
  [0x1f9cd, 0x1f9ff], // Object pictographs extended
  [0x1fa70, 0x1fa74], // Chess and related pictographs
  [0x1fa78, 0x1fa7a], // Piñata and related pictographs
  [0x1fa80, 0x1fa86], // Masks and related pictographs
  [0x1fa90, 0x1faa8], // Ballet dancers and related pictographs
  [0x1fab0, 0x1fab6], // Objects and landmarks pictographs
  [0x1fab8, 0x1fabb], // Loaf and related pictographs
  [0x1fac0, 0x1fac2], // Objects pictographs
  [0x1fad0, 0x1fad6], // Objects pictographs
  [0x1fae0, 0x1fae7], // Objects pictographs
  [0x1faf0, 0x1faf6], // Objects pictographs
  [0x20000, 0x2fffd], // CJK extensions B and beyond
  [0x30000, 0x3fffd], // CJK extension G and beyond
];

function inRanges(codePoint: number, ranges: readonly (readonly [number, number])[]): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const range = ranges[mid]!;
    if (codePoint < range[0]) {
      high = mid - 1;
    } else if (codePoint > range[1]) {
      low = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

// Display width of one code point: 0 for combining marks and joiners, 2 for
// East Asian Wide/Fullwidth and emoji, 1 otherwise (approximate wcwidth).
export function codePointWidth(codePoint: number): number {
  if (inRanges(codePoint, ZERO_WIDTH_RANGES)) {
    return 0;
  }
  if (inRanges(codePoint, WIDE_RANGES)) {
    return 2;
  }
  return 1;
}

// Number of terminal screen rows a single logical line occupies at the given
// column count. The terminal wraps long lines onto further rows, so a frame
// that is redrawn by moving the cursor up must count wrapped rows, not logical
// lines, or the cursor undershoots and stale rows survive. A line whose
// visible width is exactly `cols` still occupies one row (deferred wrap).
// Width is measured per code point (wcwidth approximation): string .length
// counts UTF-16 units, which undercounts CJK/emoji (width 2) and overcounts
// combining marks and ZWJ sequences (width 0).
export function wrappedRowCount(line: string, cols: number): number {
  let visible = 0;
  for (const character of line.replace(SGR_PATTERN, "")) {
    visible += codePointWidth(character.codePointAt(0)!);
  }
  const width = cols > 0 ? cols : 80;
  return Math.max(1, Math.ceil(visible / width));
}

export class Prompter {
  private rl: readline.Interface | null = null;
  private lineQueue: string[] = [];
  private lineWaiter: ((line: string | null) => void) | null = null;
  private closed = false;

  constructor(public assumeYes = false) {}

  // A single "line" listener is attached when the interface is created, so
  // lines buffered in a pipe are queued instead of being lost between
  // consecutive question() calls (Bun/Node readline drops lines emitted
  // before the next question() registers its listener).
  private line(): readline.Interface {
    if (this.rl === null) {
      this.rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      this.rl.on("line", (line) => {
        const waiter = this.lineWaiter;
        if (waiter !== null) {
          this.lineWaiter = null;
          waiter(line);
        } else {
          this.lineQueue.push(line);
        }
      });
      this.rl.on("close", () => {
        this.closed = true;
        const waiter = this.lineWaiter;
        if (waiter !== null) {
          this.lineWaiter = null;
          waiter(null);
        }
      });
    }
    return this.rl;
  }

  close(): void {
    this.rl?.close();
    this.rl = null;
  }

  async confirm(question: string, defaultValue = true): Promise<boolean> {
    if (this.assumeYes) {
      return defaultValue;
    }
    if (!isInteractive()) {
      const suffix = defaultValue ? "[Y/n]" : "[y/N]";
      const raw = await this.ask(`${question} ${suffix} `);
      if (raw === null) {
        throw new Cancelled();
      }
      const answer = raw.trim().toLowerCase();
      if (!answer) {
        return defaultValue;
      }
      return ["y", "yes", "д", "да"].includes(answer);
    }
    return rawConfirm(question, defaultValue);
  }

  async ask(text: string): Promise<string | null> {
    this.line();
    process.stdout.write(text);
    if (this.lineQueue.length > 0) {
      return this.lineQueue.shift()!;
    }
    if (this.closed) {
      return null;
    }
    return new Promise((resolve) => {
      this.lineWaiter = resolve;
    });
  }

  // Returns the selected item indexes, or null when cancelled.
  async selectTools(title: string, items: MenuItem[]): Promise<number[] | null> {
    if (!isInteractive()) {
      return lineSelect(this, items);
    }
    return rawSelect(title, items);
  }
}

async function lineSelect(prompter: Prompter, items: MenuItem[]): Promise<number[] | null> {
  // Number the full list so the numbers match the state report printed
  // before this prompt; unavailable items are rejected when chosen. The
  // detail (target path and format) disambiguates multiple installs of the
  // same tool.
  const options = items.map((item, index) => `${index + 1}) ${item.label} — ${item.detail}`).join(", ");
  const raw = await prompter.ask(`\nWhat to patch: ${options}, q) quit (Enter — all not patched): `);
  if (raw === null) {
    throw new Cancelled();
  }
  const answer = raw.trim().toLowerCase();
  if (answer === "q") {
    return null;
  }
  if (!answer) {
    // Empty answer patches the pre-checked targets (those that still need
    // work); already-patched and unavailable items stay out unless named.
    return items.map((_, index) => index).filter((index) => items[index]!.checked);
  }
  const position = Number.parseInt(answer, 10) - 1;
  if (Number.isNaN(position) || position < 0 || position >= items.length || !items[position]!.selectable) {
    throw new Error("that option is not available");
  }
  return [position];
}

function rawSelect(title: string, items: MenuItem[]): Promise<number[] | null> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    const firstSelectable = items.findIndex((item) => item.selectable);
    let cursor = Math.max(0, firstSelectable);
    // Pre-check only the targets that still need work (checked), not every
    // selectable one, so a repeated run does not re-patch already-patched
    // targets. checked implies selectable.
    const selected = new Set(Array.from(items.keys()).filter((index) => items[index]!.checked));
    let done = false;

    // The first frame is drawn at the current cursor position (below the
    // prompt/header); redraws move back up over the previous frame and
    // clear downwards, the way ordinary terminal programs do it. The
    // cursor-up count is the number of SCREEN rows the previous frame
    // occupies: long lines wrap onto extra rows, so counting logical lines
    // would undershoot and leave duplicated stale rows behind.
    let rendered = 0;
    const frameLines = (): string[] => {
      const lines: string[] = [color.bold(title)];
      items.forEach((item, index) => {
        const box = selected.has(index) ? color.green("[x]") : color.dim("[ ]");
        const marker = index === cursor ? color.cyan(">") : " ";
        const label = item.selectable ? item.label : color.dim(item.label);
        const state = item.selectable ? stateColor(item.state)(item.state) : color.dim(item.state);
        lines.push(`${marker} ${box} ${label} — ${state}`);
        lines.push(`   ${color.dim(item.detail)}`);
      });
      lines.push("");
      lines.push(color.dim("up/down move · space toggle · a all · enter apply · q quit"));
      return lines;
    };
    const render = () => {
      const cols = process.stdout.columns ?? 80;
      const lines = frameLines();
      let out = rendered > 0 ? `\x1b[${rendered}A\r\x1b[J` : "";
      for (const line of lines) {
        out += `\x1b[2K${line}\n`;
      }
      rendered = lines.reduce((rows, line) => rows + wrappedRowCount(line, cols), 0);
      process.stdout.write(out);
    };

    const finish = (result: number[] | null) => {
      if (done) {
        return;
      }
      done = true;
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\x1b[?25h");
      resolve(result);
    };

    const move = (direction: number) => {
      for (let step = 0; step < items.length; step++) {
        cursor = (cursor + direction + items.length) % items.length;
        if (items[cursor]!.selectable) {
          break;
        }
      }
    };

    const onData = (chunk: Buffer) => {
      const key = chunk.toString();
      if (key === "\x03" || key === "q" || key === "\x1b\x1b") {
        finish(null);
        return;
      }
      if (key === "\r" || key === "\n") {
        finish([...selected].sort((a, b) => a - b));
        return;
      }
      if (key === "\x1b[A" || key === "k") {
        move(-1);
        render();
        return;
      }
      if (key === "\x1b[B" || key === "j") {
        move(1);
        render();
        return;
      }
      if (key === " " || key === "\t") {
        if (items[cursor]!.selectable) {
          if (selected.has(cursor)) {
            selected.delete(cursor);
          } else {
            selected.add(cursor);
          }
        }
        render();
        return;
      }
      if (key === "a") {
        const selectableCount = items.filter((item) => item.selectable).length;
        if (selected.size === selectableCount) {
          selected.clear();
        } else {
          for (const [index, item] of items.entries()) {
            if (item.selectable) {
              selected.add(index);
            }
          }
        }
        render();
      }
    };

    const onEnd = () => finish(null);

    process.stdout.write("\x1b[?25l");
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    render();
  });
}

function rawConfirm(question: string, defaultValue: boolean): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    const suffix = defaultValue ? "[Y/n]" : "[y/N]";
    process.stdout.write(`${question} ${suffix} `);
    let done = false;

    const finish = (result: boolean | null) => {
      if (done) {
        return;
      }
      done = true;
      stdin.removeListener("data", onData);
      stdin.removeListener("end", onEnd);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      if (result === null) {
        reject(new Cancelled());
      } else {
        resolve(result);
      }
    };

    const onData = (chunk: Buffer) => {
      const key = chunk.toString().toLowerCase();
      if (key === "\x03" || key === "q") {
        finish(null);
      } else if (key === "\r" || key === "\n") {
        finish(defaultValue);
      } else if (key === "y" || key === "д") {
        finish(true);
      } else if (key === "n" || key === "н") {
        finish(false);
      }
    };

    // EOF on a closed pipe cancels, matching the line-UX behavior.
    const onEnd = () => finish(null);

    stdin.on("data", onData);
    stdin.on("end", onEnd);
  });
}