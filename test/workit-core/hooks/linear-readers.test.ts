// A hook's readers take a time in step with the command's length, so a person does not
// wait for one. Measured by CPU time at two sizes, so a busy machine does not matter.
// crates/wk-core/tests/linear_readers.rs holds the binary's readers to the same.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deniedUnjudged } from "@/packages/workit-core/src/hooks/deadline-class";
import { shellMayMatter } from "@/packages/workit-core/src/hooks/prefilter";
import { rawInvocations } from "@/packages/workit-core/src/hooks/raw-git";
import { segmentsOf } from "@/packages/workit-core/src/hooks/shell-words";
import { mayRunWorkit } from "@/packages/workit-core/src/hooks/stamp-hint";
import {
  gitBashPaths,
  literalWrites,
  shellWrites,
} from "@/packages/workit-core/src/hooks/write-gate";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

const cwd = mkdtempSync(path.join(tmpdir(), "wk-linear-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const SIZE = 16_000;
const GROWTH = 4;
/** Claude Code's launcher cannot be imported: the pattern it keeps under `name`. */
const launcher = (name: string): RegExp => {
  const file = "../../../packages/workit-claude-code/bin/workit-hook.mjs";
  const text = readFileSync(path.join(import.meta.dir, file), "utf8");
  const found = new RegExp(`^const ${name} =\\s*/(.+)/;$`, "m").exec(text);
  if (!found) throw new Error(`no pattern ${name} in ${file}`);
  return new RegExp(found[1]);
};
const calls = ["WORKIT_CALL", "WORKIT_APPROVE", "WORKIT_INLINE_ASK"].map(launcher);

/** `part` again and again, up to `size` characters. */
const filled = (part: string, size: number) => part.repeat(Math.floor(size / part.length));

const cpuMs = (run: () => unknown): number => {
  const before = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
};

/** The least of three readings, each of a text of its own, so none is answered from memory. */
const reading = (read: (command: string) => unknown, command: string): number =>
  Math.min(...[1, 2, 3].map((n) => cpuMs(() => read(command + " ".repeat(n)))));

const READERS: Array<[string, (command: string) => unknown, Record<string, string>]> = [
  [
    "the Claude Code launcher's look for workit",
    (command) => calls.some((pattern) => pattern.test(command)),
    { quotes: "echo |''", groups: "echo |$(a)" },
  ],
  [
    "the answer to a late call",
    (command) => deniedUnjudged("shell", command, "implementer"),
    { digits: "echo |1" },
  ],
  ["the launchers' look for workit", mayRunWorkit, { quotes: "echo |'';", groups: "echo |$(a)" }],
  [
    "the launchers' quick test",
    (command) => shellMayMatter(command, cwd),
    { quotes: "echo |''", digits: "echo |1", "folders in one path": "echo |a/" },
  ],
  [
    "the tokenizer",
    segmentsOf,
    {
      quotes: "echo |'a' ",
      assignments: "env |A='1' ",
      heredocs: "|cat <<E\na\nE\n",
      braces: "echo {|a,",
    },
  ],
  [
    "the reader of git and forge calls",
    rawInvocations,
    { assignments: "|A=1 ", "words after a variable": "X=y; echo |a " },
  ],
  ["the reader of writes", (command) => shellWrites(command), { assignments: "|A=1 " }],
  [
    "the reader of Windows paths",
    (command) => gitBashPaths(command, "posix", "win32"),
    { "folders in one path": "rm |a/", "folders by a backslash": "rm |a\\" },
  ],
  [
    "the reader of writes on Windows",
    (command) => literalWrites(command, "posix", [cwd], "win32"),
    { "folders in one path": "rm |a/" },
  ],
];

test.each(
  READERS.flatMap(([reader, read, shapes]) =>
    Object.entries(shapes).map(([shape, text]) => [reader, shape, read, text] as const),
  ),
)(
  "Given %s and a command of many %s, When the command is four times as long, Then reading it takes about four times the work",
  (_reader, _shape, read, text) => {
    const [start, part] = text.split("|");
    const small = reading(read, start + filled(part, SIZE));
    const large = reading(read, start + filled(part, SIZE * GROWTH));
    // A reader that starts again at each sign takes sixteen times; below 10 ms only noise is measured.
    expect(large).toBeLessThan(Math.max(small, 10) * GROWTH * 2.5);
  },
  spawnHeavyTimeout(),
);
