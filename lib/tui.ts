// Terminal UI: raw-ANSI multi-select menu with a graceful fallback to the
// line-based prompts when stdin is not a TTY (pipes, CI). Zero dependencies.
//
// Keys in menu mode: up/down (or j/k) move, space (or tab) toggles, "a"
// toggles all, Enter confirms, q / Esc / Ctrl-C cancels. All selectable
// items start selected, so plain Enter means "patch everything available" —
// the same default as the line UX.

import * as readline from "node:readline/promises";

export class Cancelled extends Error {}

export interface MenuItem {
  label: string;
  detail: string;
  state: string;
  selectable: boolean;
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
  const available = items.map((item, index) => ({ item, index })).filter(({ item }) => item.selectable);
  if (available.length === 0) {
    return null;
  }
  const options = available.map(({ item }, position) => `${position + 1}) ${item.label}`).join(", ");
  const both = available.length === 2 ? ", 3) both" : "";
  const raw = await prompter.ask(`\nWhat to patch: ${options}${both}, q) quit (Enter — all available): `);
  if (raw === null) {
    throw new Cancelled();
  }
  const answer = raw.trim().toLowerCase();
  if (answer === "q") {
    return null;
  }
  if (!answer) {
    return available.map(({ index }) => index);
  }
  if (answer === "3" && available.length === 2) {
    return available.map(({ index }) => index);
  }
  const position = Number.parseInt(answer, 10) - 1;
  if (Number.isNaN(position) || position < 0 || position >= available.length) {
    throw new Error("that option is not available");
  }
  return [available[position]!.index];
}

function rawSelect(title: string, items: MenuItem[]): Promise<number[] | null> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    const firstSelectable = items.findIndex((item) => item.selectable);
    let cursor = Math.max(0, firstSelectable);
    const selected = new Set(Array.from(items.keys()).filter((index) => items[index]!.selectable));
    let done = false;

    // The first frame is drawn at the current cursor position (below the
    // prompt/header); redraws move back up over the previous frame and
    // clear downwards, the way ordinary terminal programs do it.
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
      const lines = frameLines();
      let out = rendered > 0 ? `\x1b[${rendered}A\r\x1b[J` : "";
      for (const line of lines) {
        out += `\x1b[2K${line}\n`;
      }
      rendered = lines.length;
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