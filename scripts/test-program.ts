#!/usr/bin/env bun
// Runs the tests that start Workit's shipped entry scripts with the compiled program in
// Node's place (test/shared/node-runtime.ts, docs/agents/compiled.md):
//
//   bun scripts/test-program.ts <workit-program>
//
// Build the packages first. It also fails when the program answered too few of the starts:
// then Node ran them, and the tests said nothing about the program.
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
  workit-core: agent-stamp events-db/events-store hooks/bundle hooks/helper-failed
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

const starts = path.join(root, ".cache/program-as-node/starts");
rmSync(starts, { force: true });
const run = spawnSync(process.execPath, ["test", ...FILES], {
  cwd: root,
  stdio: "inherit",
  timeout: 15 * 60_000,
  env: { ...process.env, WORKIT_TEST_PROGRAM: path.resolve(program) },
});
const answered = readFileSync(starts, "utf8").trim().split("\n").length;
console.log(`the compiled program answered ${answered} starts`);
process.exitCode = run.status === 0 && answered >= FEWEST_STARTS ? 0 : 1;
