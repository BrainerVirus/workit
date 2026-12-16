#!/usr/bin/env bun
// CI: a PR that grows always-loaded context (the keys under GATED) needs the
// `context-increase` label. On-demand text (cli.help, skill bodies and
// references, agents) is still measured exactly, but its growth is only
// reported. Compares docs/qualification/context-budget.json at <base> with
// the working tree. No dependencies: runs before install.
// Usage: bun scripts/check-budget-growth.ts <base-ref>   (LABELS: comma-separated)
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

const labels = (process.env.LABELS ?? "").split(",").map((label) => label.trim());
if (onDemand.length)
  console.log(`context budget grew (on-demand, no label needed):\n${onDemand.join("\n")}`);
if (!changed.length) {
  console.log("context budget: no growth");
} else if (!always.length) {
  console.log("context budget: no always-loaded growth");
} else if (labels.includes("context-increase")) {
  console.log(`context budget grew (allowed by the context-increase label):\n${always.join("\n")}`);
} else {
  console.error(
    `always-loaded context budget grew; add the context-increase label if it is worth it, or cut elsewhere:\n${always.join("\n")}`,
  );
  process.exit(1);
}
