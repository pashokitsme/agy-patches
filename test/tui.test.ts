import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { wrappedRowCount } from "../lib/tui.ts";

// The line fallback is exercised through a real spawned process with piped
// stdin, because the queueing behavior only shows up with a pipe (two
// consecutive questions must both consume buffered lines).
const tuiPath = path.join(import.meta.dir, "..", "lib", "tui.ts");

async function runPrompter(script: string, input: string): Promise<{ stdout: string; code: number }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, "-e", script],
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(input);
  proc.stdin.end();
  const stdout = await new Response(proc.stdout).text();
  const code = await proc.exited;
  return { stdout, code };
}

const SELECT_SCRIPT = `
import { Prompter } from ${JSON.stringify(tuiPath)};
const prompter = new Prompter();
const selected = await prompter.selectTools("pick", [
  { label: "a", detail: "first", state: "original", selectable: true, checked: true },
  { label: "b", detail: "second", state: "original", selectable: true, checked: true },
]);
const confirmed = await prompter.confirm("Launch?", true);
console.log(JSON.stringify({ selected, confirmed }));
prompter.close();
`;

describe("Prompter line fallback", () => {
  // The prompts are written without a trailing newline, so the result JSON
  // ends up on the same output line as the last prompt; extract it.
  const resultJson = (stdout: string): unknown => JSON.parse(stdout.match(/{"selected".*}/)![0]);

  test("consumes two piped answers in order (regression: second line was lost)", async () => {
    const { stdout, code } = await runPrompter(SELECT_SCRIPT, "1\nn\n");
    expect(code).toBe(0);
    expect(resultJson(stdout)).toEqual({ selected: [0], confirmed: false });
  });

  test("Enter on the confirm prompt takes the default", async () => {
    const { stdout, code } = await runPrompter(SELECT_SCRIPT, "\n\n");
    expect(code).toBe(0);
    expect(resultJson(stdout)).toEqual({ selected: [0, 1], confirmed: true });
  });

  test("EOF cancels with a non-zero exit", async () => {
    const { code } = await runPrompter(SELECT_SCRIPT, "");
    expect(code).not.toBe(0);
  });

  test("empty answer selects only the pre-checked targets", async () => {
    // Item 1 is already patched (checked: false); Enter must skip it.
    const script = `
import { Prompter } from ${JSON.stringify(tuiPath)};
const prompter = new Prompter();
const selected = await prompter.selectTools("pick", [
  { label: "a", detail: "first", state: "original", selectable: true, checked: true },
  { label: "b", detail: "second", state: "already patched", selectable: true, checked: false },
]);
console.log(JSON.stringify({ selected }));
prompter.close();
`;
    const { stdout, code } = await runPrompter(script, "\n");
    expect(code).toBe(0);
    expect(JSON.parse(stdout.match(/{"selected".*}/)![0])).toEqual({ selected: [0] });
  });
});

describe("wrappedRowCount", () => {
  test("a short line occupies one row", () => {
    expect(wrappedRowCount("hello", 80)).toBe(1);
  });

  test("an empty line occupies one row", () => {
    expect(wrappedRowCount("", 80)).toBe(1);
  });

  test("a line of exactly the terminal width occupies one row (deferred wrap)", () => {
    expect(wrappedRowCount("x".repeat(80), 80)).toBe(1);
    expect(wrappedRowCount("x".repeat(40), 40)).toBe(1);
  });

  test("a long line wraps onto multiple rows", () => {
    expect(wrappedRowCount("x".repeat(81), 80)).toBe(2);
    expect(wrappedRowCount("x".repeat(160), 80)).toBe(2);
    expect(wrappedRowCount("x".repeat(161), 80)).toBe(3);
  });

  test("narrow columns wrap more", () => {
    expect(wrappedRowCount("hello world", 5)).toBe(3); // 11 chars / 5 -> 3
    expect(wrappedRowCount("abcdefghij", 10)).toBe(1);
  });

  test("ANSI colour codes do not count towards the width", () => {
    // 80 visible chars plus SGR sequences still fits one row.
    const painted = `\x1b[32m${"x".repeat(80)}\x1b[0m`;
    expect(wrappedRowCount(painted, 80)).toBe(1);
    expect(wrappedRowCount(`\x1b[1m\x1b[2m${"x".repeat(81)}\x1b[0m`, 80)).toBe(2);
  });

  test("a non-positive column count falls back to 80", () => {
    expect(wrappedRowCount("x".repeat(80), 0)).toBe(1);
    expect(wrappedRowCount("x".repeat(81), 0)).toBe(2);
  });

  test("CJK code points count as two columns each", () => {
    // 40 CJK code points = 80 display columns: still one row at width 80.
    expect(wrappedRowCount("\u3042".repeat(40), 80)).toBe(1);
    // 41 code points = 82 columns: two rows. Counting UTF-16 units would
    // see 41 and wrongly report one row.
    expect(wrappedRowCount("\u3042".repeat(41), 80)).toBe(2);
  });

  test("emoji count as two columns each", () => {
    // U+1F30D is a single code point (a UTF-16 surrogate pair) but two
    // columns; 40 of them fill one row, 41 wrap.
    expect(wrappedRowCount("\u{1f30d}".repeat(40), 80)).toBe(1);
    expect(wrappedRowCount("\u{1f30d}".repeat(41), 80)).toBe(2);
  });

  test("combining marks add no width", () => {
    // "e" + combining acute accent renders as one column, not two.
    expect(wrappedRowCount("e\u0301", 80)).toBe(1);
    // A mark appended to a full row must not push it over: counting units
    // would see 81 and wrongly report two rows.
    expect(wrappedRowCount("x".repeat(80) + "\u0301", 80)).toBe(1);
  });

  test("ZWJ sequences count only the joinable characters", () => {
    // Family sequence: 3 emoji + 2 ZWJ = 6 columns per family.
    const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
    expect(wrappedRowCount(family.repeat(13), 80)).toBe(1); // 78 columns
    expect(wrappedRowCount(family.repeat(14), 80)).toBe(2); // 84 columns
  });

  test("variation selectors add no width", () => {
    // Heart + VS16 = 2 columns; 40 pairs fill one row, 41 wrap.
    expect(wrappedRowCount("\u2764\ufe0f".repeat(40), 80)).toBe(1);
    expect(wrappedRowCount("\u2764\ufe0f".repeat(41), 80)).toBe(2);
  });
});
