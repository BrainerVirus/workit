// The always-loaded growth gate (scripts/check-budget-growth.ts): growth in
// always-loaded text needs the free-model smoke summary in the PR diff (never
// requiring a paid run); on-demand growth is reported and passes. Driven
// against a temp git repo whose base commit holds the budget and whose HEAD
// commits the change.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "@/test/shared/helpers/packages";

const SCRIPT = path.join(REPO_ROOT, "scripts/check-budget-growth.ts");
const FILE = "docs/qualification/context-budget.json";
const FREE = "evals/results/opencode-free/summary.json";
const PAID_HAIKU = "evals/results/claude-haiku-5-5/summary.json";
const PAID_GO = "evals/results/opencode-deepseek-v4.1-flash/summary.json";
const BASE = {
  "bootstrap.invariant": 100,
  "skill.descriptions": 50,
  "skill.x": 200,
  "skill.x.refs": 300,
  "agent.x": 400,
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const run = (cmd: string, args: string[], cwd: string, env: Record<string, string> = {}) =>
  spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_GLOBAL: path.join(cwd, "..", ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      ...env,
    },
  });

/**
 * A repo whose base commit holds BASE (plus `deleted`) and whose HEAD commits
 * `after` plus `summaries` and removes `deleted`.
 */
const check = (
  after: Record<string, number>,
  summaries: string[] = [],
  env: Record<string, string> = {},
  deleted: string[] = [],
) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-budget-growth-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, ".gitconfig"), "");
  const cwd = path.join(root, "repo");
  mkdirSync(path.join(cwd, "docs/qualification"), { recursive: true });
  const git = (...args: string[]) => {
    const result = run("git", args, cwd);
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", path.join(root, "no-hooks"));
  const writeSummary = (summary: string) => {
    mkdirSync(path.dirname(path.join(cwd, summary)), { recursive: true });
    writeFileSync(path.join(cwd, summary), "{}");
  };
  writeFileSync(path.join(cwd, FILE), JSON.stringify(BASE));
  deleted.forEach(writeSummary);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  writeFileSync(path.join(cwd, FILE), JSON.stringify(after));
  summaries.forEach(writeSummary);
  for (const summary of deleted) rmSync(path.join(cwd, summary));
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "change");
  const result = run(process.execPath, [SCRIPT, "HEAD^1"], cwd, env);
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

describe("Given a committed context budget", () => {
  test("When an always-loaded key grows without bench summaries, Then the gate fails naming it and the free-model smoke command (never a paid run)", () => {
    const { status, output } = check({ ...BASE, "skill.descriptions": 60 });
    expect(status).toBe(1);
    expect(output).toContain("skill.descriptions: 50 -> 60 (+10)");
    expect(output).toContain(`missing ${FREE}`);
    expect(output).toContain("bun scripts/eval/run.ts --host opencode --tier smoke");
    expect(output).not.toContain("--provider go");
    expect(output).not.toContain("claude-haiku-5-5");
    expect(output).toContain("commit evals/results");
  });

  test("When an always-loaded key grows with only paid summaries, Then the gate fails naming the missing free summary", () => {
    const { status, output } = check({ ...BASE, "bootstrap.invariant": 120 }, [
      PAID_HAIKU,
      PAID_GO,
    ]);
    expect(status).toBe(1);
    expect(output).toContain(`missing ${FREE}`);
  });

  test("When an always-loaded key grows with the free-model smoke summary, Then the gate passes", () => {
    const { status, output } = check({ ...BASE, "bootstrap.invariant": 120 }, [FREE]);
    expect(status).toBe(0);
    expect(output).toContain("bench results committed");
  });

  test("When an always-loaded key grows and the free summary is deleted, Then the gate fails naming it", () => {
    const { status, output } = check({ ...BASE, "bootstrap.invariant": 120 }, [], {}, [FREE]);
    expect(status).toBe(1);
    expect(output).toContain(`missing ${FREE}`);
  });

  test("When an always-loaded key grows and the old label is set, Then the label changes nothing", () => {
    const { status } = check({ ...BASE, "bootstrap.invariant": 120 }, [], {
      LABELS: "bug,context-increase",
    });
    expect(status).toBe(1);
  });

  test("When only on-demand keys grow without summaries, Then the gate passes and reports them", () => {
    const { status, output } = check({ ...BASE, "skill.x.refs": 900, "agent.x": 500 });
    expect(status).toBe(0);
    expect(output).toContain("context budget grew (on-demand, no bench needed)");
    expect(output).toContain("skill.x.refs: 300 -> 900 (+600)");
    expect(output).toContain("agent.x: 400 -> 500 (+100)");
  });

  test("When a new always-loaded key appears without summaries, Then the gate fails naming it", () => {
    const { status, output } = check({ ...BASE, "hook.session-start.codex": 10 });
    expect(status).toBe(1);
    expect(output).toContain("hook.session-start.codex: new");
  });
});
