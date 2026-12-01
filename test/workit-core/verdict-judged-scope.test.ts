// The judged subject (#1007, #999, #1012): a verdict binds a head and the
// branch's own change. Uncommitted content outside that change (an untracked
// log dir, a local edit to an unrelated file) is listed on the row and does
// not void the verdict or the check runs behind it; dirt inside the change,
// on a risk path or in the checks config still refuses. A run a stamp-bound
// verdict cannot count because it was unstamped says so and names the plain
// rerun. A docs-only follow-up keeps a non-author verdict at the merge gate.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { worktreeTree } from "@/packages/workit-core/src/git/rev";
import {
  appendObserved,
  codeKey,
  readLedger,
  recordVerdict,
  type LedgerActor,
  type LedgerResult,
} from "@/packages/workit-core/src/ledger";
import { checkVerdictsCovered } from "@/packages/workit-core/src/verdict-cover";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const write = (root: string, file: string, content: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), content);
};

const commit = (root: string, files: Record<string, string>, message: string): string => {
  for (const [file, content] of Object.entries(files)) write(root, file, content);
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
};

const APP = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";

/** main with a README and a config file; feature/x adds src/app.ts, checked out. */
const featureRepo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-judged-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "core.autocrlf", "false");
  commit(
    root,
    {
      "README.md": "# app\n",
      "config/app.json": "{}\n",
      ".github/workflows/ci.yml": "on: push\n",
      ".workit/checks.json": '{"checks":{"test":["bun","test"]}}\n',
    },
    "base",
  );
  git(root, "checkout", "-qb", "feature/x");
  commit(root, { "src/app.ts": APP }, "feature");
  return root;
};

const value = <T>(result: LedgerResult<T>): T => {
  if (!result.ok) throw new Error(`${result.code}: ${result.error}`);
  return result.value;
};

const errorOf = <T>(result: LedgerResult<T>): string =>
  result.ok ? "recorded" : `${result.code}: ${result.error} | ${result.unblock ?? ""}`;

const reviewer: LedgerActor = { host: "cli", session: "s-reviewer", agentId: null };

/** A `workit check test` row as the CLI writes it, keyed to the worktree as it is now. */
const checkRun = (
  root: string,
  actor: LedgerActor = reviewer,
  extra: Record<string, unknown> = {},
): string => {
  const key = codeKey(root);
  const row = value(
    appendObserved(root, {
      type: "check",
      actor,
      agentFrom: "env",
      ...key,
      name: "test",
      configured: true,
      result: "passed",
      exitCode: 0,
      ...extra,
    }),
  );
  return String(row.id);
};

const verdict = (root: string, actor: LedgerActor = reviewer) =>
  recordVerdict({ cwd: root, actor }, { result: "verified", how: "ran the tests" });

test("Given a clean head plus an untracked rit/ dir outside the diff and a check run on that tree, When a non-author records verified, Then it is recorded and lists the untracked paths", () => {
  const root = featureRepo();
  write(root, "rit/old.log", "stale log\n");
  expect(worktreeTree(root)?.dirty).toBe(true);
  checkRun(root);
  const row = value(verdict(root));
  expect(row.head).toBe(git(root, "rev-parse", "HEAD"));
  expect(row.untracked).toEqual(["rit/old.log"]);
  expect(row.dirtyOutsideDiff).toBeUndefined();
});

test("Given an uncommitted edit to a tracked file outside the diff, When a non-author records verified after a run on that tree, Then it is recorded and the file is reported", () => {
  const root = featureRepo();
  write(root, "config/app.json", '{ "local": true }\n');
  checkRun(root);
  const row = value(verdict(root));
  expect(row.dirtyOutsideDiff).toEqual(["config/app.json"]);
  expect(row.dirtyOutsideDiffCount).toBe(1);
});

test("Given an uncommitted edit to a tracked file in the diff, When a verdict is recorded, Then it is refused dirty_worktree naming that file", () => {
  const root = featureRepo();
  write(root, "src/app.ts", APP.replace("a + b", "a - b"));
  const refused = verdict(root);
  expect(errorOf(refused)).toContain("dirty_worktree");
  expect(errorOf(refused)).toContain("src/app.ts");
});

test.each([".github/workflows/ci.yml", ".workit/checks.json"])(
  "Given uncommitted content at %s, a risk path or the checks config, When a verdict is recorded, Then it is refused",
  (file) => {
    const root = featureRepo();
    write(root, file, "changed: true\n");
    expect(errorOf(verdict(root))).toContain("dirty_worktree");
  },
);

test("Given the check ran while a file in the diff was edited, When the edit is reverted and a verdict recorded, Then it is refused head_moved", () => {
  const root = featureRepo();
  write(root, "src/app.ts", APP.replace("a + b", "a - b"));
  checkRun(root);
  git(root, "checkout", "--", "src/app.ts");
  const refused = errorOf(verdict(root));
  expect(refused).toContain("head_moved");
  expect(refused).toContain("uncommitted changes");
});

test("Given the check ran with an untracked file next to a dir the diff touches but outside it, When a verdict is recorded, Then it is recorded", () => {
  const root = featureRepo();
  write(root, "src/scratch.ts", "export {};\n");
  checkRun(root);
  expect(value(verdict(root)).untracked).toEqual(["src/scratch.ts"]);
});

test("Given a stamp-bound verifier's stamped run on the old head and its unstamped (piped) rerun on the new head, When the verdict is refused head_moved, Then it says the run was unstamped and gives the plain rerun", () => {
  const root = featureRepo();
  const lead = "s-lead";
  const verifier: LedgerActor = { host: "claude_code", session: `${lead}:a1`, agentId: null };
  checkRun(root, { host: "claude_code", session: lead, agentId: "a1" }, { agentFrom: "stamp" });
  commit(root, { "src/app.ts": APP.replace("a + b", "b + a") }, "swap");
  const piped = checkRun(
    root,
    { host: "claude_code", session: lead, agentId: null },
    {
      agentFrom: "none",
    },
  );
  const refused = verdict(root, verifier);
  expect(refused.ok).toBe(false);
  if (refused.ok) return;
  expect(refused.error).toContain("head_moved");
  expect(refused.error).toContain(`Your later run ${piped} of test`);
  expect(refused.error).toContain("unstamped");
  expect(refused.unblock).toContain(
    "rerun it as a plain call, not piped or wrapped: workit check test",
  );
  // The plain rerun is stamped and clears it.
  checkRun(root, { host: "claude_code", session: lead, agentId: "a1" }, { agentFrom: "stamp" });
  expect(value(verdict(root, verifier)).head).toBe(git(root, "rev-parse", "HEAD"));
});

test("Given a stamp-bound verifier whose only run is on the old head, When refused head_moved, Then it does not claim an unstamped run", () => {
  const root = featureRepo();
  const verifier: LedgerActor = { host: "claude_code", session: "s-lead:a1", agentId: null };
  checkRun(root, { host: "claude_code", session: "s-lead", agentId: "a1" }, { agentFrom: "stamp" });
  commit(root, { "src/app.ts": APP.replace("a + b", "b + a") }, "swap");
  const refused = verdict(root, verifier);
  expect(errorOf(refused)).toContain("head_moved");
  expect(errorOf(refused)).not.toContain("unstamped");
  expect(errorOf(refused)).toContain("in a clean checkout of it");
});

const gate = (root: string) =>
  checkVerdictsCovered(root, "feature/x", value(readLedger(root, { integrity: true })).rows, {
    ci: null,
  });

test("Given a non-author verdict on head A, When a follow-up commit B touches only Markdown docs, Then the merge gate reads it carried and accepted", () => {
  const root = featureRepo();
  const judged = value(verdict(root));
  commit(root, { "README.md": "# app\n\nUsage.\n", "docs/guide.md": "Call add().\n" }, "docs");
  const check = gate(root);
  expect(check.accepted.accepted).toBe(true);
  expect(check.current.basis).toBe("carried");
  expect(check.carry).toMatchObject({ rule: "lane-none", since: judged.head });
});

test("Given a non-author verdict on head A, When a follow-up commit changes code, Then the merge gate reads it stale", () => {
  const root = featureRepo();
  value(verdict(root));
  commit(root, { "src/app.ts": APP.replace("a + b", "a + b + 0") }, "fix");
  const check = gate(root);
  expect(check.accepted.accepted).toBe(false);
  expect(check.accepted.reasons).toContain("stale");
});
