import { describe, expect, test } from "bun:test";
import * as path from "node:path";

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
  { label: "a", detail: "first", state: "original", selectable: true },
  { label: "b", detail: "second", state: "original", selectable: true },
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
});
