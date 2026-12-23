// The judgment the Stop hook, the merge gate and `deslop` read: a ledger row,
// not the task store.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { currentJudgment } from "@/packages/workit-core/src/core/policy/current-judgment";
import { prLaneGate } from "@/packages/workit-core/src/core/policy/pr-lane";
import { appendObserved, ledgerPath } from "@/packages/workit-core/src/ledger";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
  }).stdout.trim();

const repo = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), "workit-judgment-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  git(root, "switch", "-q", "-c", "feature/x");
  writeFileSync(path.join(root, "README.md"), "# Notes\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "docs");
  return root;
};

const record = (root: string, type: string, fields: Record<string, unknown> = {}): void => {
  const written = appendObserved(root, {
    type,
    actor: { host: "workit_cli", session: "lead", agentId: null },
    branch: "feature/x",
    head: git(root, "rev-parse", "HEAD"),
    ...fields,
  });
  if (!written.ok) throw new Error(written.error);
};
/** `behaviorChange` is what a row of 3.x also held. */
const judged = (root: string, riskTier: string): void =>
  record(root, "policy.judged", { judgment: { riskTier, behaviorChange: false } });

const lane = (root: string): string =>
  prLaneGate(root, { accepted: { accepted: false, reasons: [] }, selfVerdict: null } as never, {
    branch: "feature/x",
    base: "main",
    head: git(root, "rev-parse", "HEAD"),
  }).lane.lane;

test("G a docs change judged high in the ledger and no task, W the merge gate reads its lane, T it is full; on another branch it is not", () => {
  const root = repo();
  expect(lane(root)).toBe("none");
  judged(root, "high");
  expect(lane(root)).toBe("full");
  git(root, "switch", "-q", "main");
  expect(currentJudgment(root)).toBeNull();
});

test("G two judgments, T the newest counts; after the branch merged, none does", () => {
  const root = repo();
  judged(root, "high");
  judged(root, "normal");
  expect(currentJudgment(root)).toEqual({ riskTier: "normal" });
  record(root, "pr.merged", { pr: 8 });
  expect(currentJudgment(root)).toBeNull();
});

test("G a task store that cannot be read, T the recorded judgment still counts", () => {
  const root = repo();
  judged(root, "high");
  const file = ledgerPath(root);
  if (!file.ok) throw new Error(file.error);
  const store = path.dirname(file.value);
  mkdirSync(store, { recursive: true });
  writeFileSync(path.join(store, "task-index.json"), "not json");
  expect(currentJudgment(root)?.riskTier).toBe("high");
});

test("G a judgment appended by hand, T it neither raises nor lowers the recorded one", () => {
  const root = repo();
  judged(root, "high");
  const file = ledgerPath(root);
  if (!file.ok) throw new Error(file.error);
  const forged = {
    v: 1,
    id: "forged",
    at: new Date().toISOString(),
    type: "policy.judged",
    observer: "workit_cli",
    actor: { host: "workit_cli", session: "lead", agentId: null },
    branch: "feature/x",
    head: null,
    judgment: { riskTier: "trivial", behaviorChange: false },
  };
  appendFileSync(file.value, `\n${JSON.stringify(forged)}\n`);
  expect(currentJudgment(root)?.riskTier).toBe("high");
});

/** Rename at `seconds` from now: reflog times are whole seconds, so a rename needs its own. */
const rename = (root: string, from: string, to: string, seconds: number): void => {
  const run = spawnSync("git", ["branch", "-m", from, to], {
    cwd: root,
    encoding: "utf8",
    timeout: 10_000,
    env: {
      ...process.env,
      PATH: process.env.PATH,
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_COMMITTER_DATE: `@${Math.floor(Date.now() / 1000) + seconds} +0000`,
    },
  });
  if (run.status !== 0) throw new Error(run.stderr);
};

test("G a branch judged high, W it is renamed, and renamed back, T the raise follows it", () => {
  const root = repo();
  judged(root, "high");
  rename(root, "feature/x", "feature/y", 5);
  expect(currentJudgment(root)?.riskTier).toBe("high");
  rename(root, "feature/y", "feature/x", 10);
  expect(currentJudgment(root)?.riskTier).toBe("high");
});

test("G a branch judged high, W it is rebased, T the raise stays", () => {
  const root = repo();
  judged(root, "high");
  git(root, "switch", "-q", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "moved");
  git(root, "switch", "-q", "feature/x");
  git(root, "rebase", "-q", "main");
  expect(git(root, "merge-base", "main", "HEAD")).toBe(git(root, "rev-parse", "main"));
  expect(currentJudgment(root)?.riskTier).toBe("high");
});

test.each([true, false])(
  "G a branch judged high, renamed and merged (its branch deleted: %p), W a new branch takes the old name, T it starts with no raise",
  (deleted) => {
    const root = repo();
    judged(root, "high");
    rename(root, "feature/x", "feature/y", 5);
    record(root, "pr.merged", { pr: 8, branch: "feature/y" });
    expect(currentJudgment(root)).toBeNull();
    git(root, "switch", "-q", "main");
    if (deleted) git(root, "branch", "-q", "-D", "feature/y");
    git(root, "switch", "-q", "-c", "feature/x");
    expect(currentJudgment(root)).toBeNull();
  },
);

test("G a branch judged high and merged under its own name, W a new branch takes that name, T it starts with no raise and takes its own", () => {
  const root = repo();
  judged(root, "high");
  record(root, "pr.merged", { pr: 8 });
  git(root, "switch", "-q", "main");
  git(root, "branch", "-q", "-D", "feature/x");
  git(root, "switch", "-q", "-c", "feature/x");
  expect(currentJudgment(root)).toBeNull();
  judged(root, "high");
  expect(currentJudgment(root)?.riskTier).toBe("high");
});
