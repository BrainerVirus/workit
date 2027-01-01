#!/usr/bin/env bun
// Runs the tests that start Workit's shipped entry scripts with the compiled program in
// Node's place (test/shared/node-runtime.ts, docs/agents/compiled.md):
//
//   bun scripts/test-program.ts <workit-program>
//
// Build the packages first. A file with a failure runs once more on Node, and a failure
// counts only where Node passes: not every test here runs on macOS or Windows in ci.yml.
// Then it runs a second time with the program, since a slow machine fails a test with a time
// limit too: only what fails both times counts, and what passed then is printed.
// It also fails when the program answered too few of the starts: then Node ran them, and
// the tests said nothing about the program.
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const [program] = process.argv.slice(2);
if (!program) {
  console.error("usage: bun scripts/test-program.ts <workit-program>");
  process.exit(2);
}

/** Every test file in which the program answers (`starts` below, one file at a time). */
const FILES = `
  workit-claude-code: approve-launcher config-guard guard-launcher heavy-launcher hook-deadline
    hooks inline-ask-launcher judge-launcher node-floor packed-plugin plugin reach-launcher
    server-launcher stale-plugin ytrack-launcher
  workit-cli: doctor-hooks packed-cli task-commands
  workit-codex: plugin
  workit-core: agent-stamp events-db/events-store hook-environment hooks/bundle hooks/helper-failed
    hooks/hook-attacks hooks/model-limit hooks/standing-hosts hooks/user-only-gate
    hooks/verifier-confine hooks/write-reach
`
  .split(/(?=workit-[a-z-]+:)/)
  .flatMap((group) => {
    const [folder, names = ""] = group.split(":");
    const files = names.split(/\s+/).filter(Boolean);
    return files.map((name) => `test/${folder.trim()}/${name}.test.ts`);
  });
const FEWEST_STARTS = 300;

if (process.platform === "win32")
  // Windows' own tar: the one of Git for Windows takes `C:` for a host.
  process.env.PATH = `${process.env.SystemRoot}\\System32${path.delimiter}${process.env.PATH}`;

/** The tests that fail, each with its file; null when the run itself did not end. */
const failures = (files: string[], env: Record<string, string>): Map<string, string> | null => {
  const run = spawnSync(process.execPath, ["test", "--timeout", "30000", ...files], {
    cwd: root,
    encoding: "utf8",
    timeout: 15 * 60_000,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  const said = run.stdout + run.stderr;
  console.log(said);
  const found = new Map<string, string>();
  let file = "";
  for (const line of said.split(/\r?\n/)) {
    file = /(test[\\/][\w\\/.-]+\.test\.ts):$/.exec(line)?.[1].replaceAll("\\", "/") ?? file;
    const name = /^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/.exec(line)?.[1];
    // The list at the end repeats each one, after the last file.
    if (name && !found.has(name)) found.set(name, file);
  }
  return /^Ran \d+ tests/m.test(said) && (run.status === 0) === (found.size === 0) ? found : null;
};

const starts = path.join(root, ".cache/program-as-node/starts");
rmSync(starts, { force: true });
const withProgram = { WORKIT_TEST_PROGRAM: path.resolve(program) };
const failed = failures(FILES, withProgram);
const answered = readFileSync(starts, "utf8").trim().split("\n").length;
const onNode = failed?.size ? failures([...new Set(failed.values())], {}) : new Map();
const once = [...(failed?.keys() ?? [])].filter((name) => !onNode?.has(name));
const again = once.length
  ? failures([...new Set(once.map((name) => failed!.get(name)!))], withProgram)
  : new Map();
// A second run that did not end says nothing: the first counts.
const own = once.filter((name) => !again || again.has(name));
for (const name of failed?.keys() ?? [])
  console.log(
    `${
      own.includes(name)
        ? "ONLY THE PROGRAM FAILS"
        : once.includes(name)
          ? "passed on a second try with the program"
          : "fails on Node too"
    }: ${name}`,
  );
console.log(`the compiled program answered ${answered} starts; ${own.length} failures of its own`);
process.exitCode = failed && onNode && own.length === 0 && answered >= FEWEST_STARTS ? 0 : 1;
