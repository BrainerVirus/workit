#!/usr/bin/env bun
// CI: a PR that grows always-loaded context (the keys under GATED) must
// commit weak-model smoke results (SUMMARIES) with it: weak models pay for
// that text every turn, and the bench, not a char count, judges whether it is
// worth it. On-demand text (cli.help, skill bodies and references, agents) is
// still measured exactly, but its growth is only reported. Compares
// docs/qualification/context-budget.json at <base> with the working tree.
// No dependencies: runs before install.
// Usage: bun scripts/check-budget-growth.ts <base-ref>
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FILE = "docs/qualification/context-budget.json";
// Key prefixes for text that loads in every session.
const GATED = [
  "bootstrap.",
  "hook.",
  "schema.",
  "skill.descriptions",
  "cli.handoff.lines",
  "cli.check.lines",
];
const gated = (key: string) => GATED.some((prefix) => key.startsWith(prefix));
// The smoke results an always-loaded growth commits (docs/agents/eval.md).
const SUMMARIES = [
  "evals/results/claude-haiku-5-5/summary.json",
  "evals/results/opencode-deepseek-v4.1-flash/summary.json",
];
const SMOKE = [
  "bun scripts/eval/run.ts --model claude-haiku-5-5 --tier smoke",
  "bun scripts/eval/run.ts --host opencode --model deepseek-v4.1-flash --tier smoke --provider go",
];

const base = process.argv[2];
if (!base) throw new Error("usage: check-budget-growth.ts <base-ref>");

// A base git cannot resolve is an error, never "no growth".
if (spawnSync("git", ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).status !== 0) {
  console.error(`context budget: cannot resolve base ${base}`);
  process.exit(2);
}
const shown = spawnSync("git", ["show", `${base}:${FILE}`], { encoding: "utf8" });
// The base predates the budget: nothing to compare.
const before: Record<string, number> = shown.status === 0 ? JSON.parse(shown.stdout) : {};
const after: Record<string, number> = JSON.parse(readFileSync(FILE, "utf8"));
const changed = Object.entries(after).flatMap(([key, size]) => {
  if (!(key in before)) return shown.status === 0 ? [{ key, line: `${key}: new` }] : [];
  if (size <= before[key]) return [];
  return [{ key, line: `${key}: ${before[key]} -> ${size} (+${size - before[key]})` }];
});
const always = changed.filter(({ key }) => gated(key)).map(({ line }) => line);
const onDemand = changed.filter(({ key }) => !gated(key)).map(({ line }) => line);

if (onDemand.length)
  console.log(`context budget grew (on-demand, no bench needed):\n${onDemand.join("\n")}`);
if (!changed.length) {
  console.log("context budget: no growth");
  process.exit(0);
}
if (!always.length) {
  console.log("context budget: no always-loaded growth");
  process.exit(0);
}
// Added, copied, modified or renamed: deleting a summary is not a bench run.
const diff = spawnSync("git", ["diff", "--name-only", "--diff-filter=ACMR", `${base}...HEAD`], {
  encoding: "utf8",
  timeout: 30_000,
});
if (diff.status !== 0) {
  console.error(`context budget: cannot diff ${base}...HEAD: ${diff.stderr}`);
  process.exit(2);
}
const touched = new Set(diff.stdout.split("\n"));
const missing = SUMMARIES.filter((file) => !touched.has(file));
if (missing.length) {
  console.error(
    `always-loaded context budget grew; run the weak-model smoke bench and commit evals/results with the change (missing ${missing.join(", ")}), or cut elsewhere:\n${always.join("\n")}\n\n${SMOKE.join("\n")}`,
  );
  process.exit(1);
}
console.log(`context budget grew (bench results committed):\n${always.join("\n")}`);
