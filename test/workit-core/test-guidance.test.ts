import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatSliceTestKindLine,
  formatVerifierTestKindClause,
  prTestGuidance,
  sliceTestGuidance,
} from "@/packages/workit-core/src/core/test-guidance";
import { appendObserved, type LedgerActor } from "@/packages/workit-core/src/ledger";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
};

const writeFiles = (root: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
};

const ACTOR: LedgerActor = { session: "author-1", host: "cli", agentId: null };

const makeRepo = (
  branch: string,
  baseFiles: Record<string, string>,
  headFiles: Record<string, string>,
) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "wk-test-guidance-"));
  dirs.push(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.name", "alice");
  git(cwd, "config", "user.email", "alice@acme.test");
  git(cwd, "config", "commit.gpgsign", "false");
  writeFiles(cwd, baseFiles);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "chore: base");
  const base = git(cwd, "rev-parse", "HEAD");
  git(cwd, "checkout", "-q", "-b", branch);
  writeFiles(cwd, headFiles);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "feat: change");
  return { cwd, base, head: git(cwd, "rev-parse", "HEAD") };
};

test("Given an ordinary feat diff with no special code kinds, When prTestGuidance runs, Then it returns null (silent)", () => {
  const { cwd, base } = makeRepo(
    "feature/greeting",
    { "src/greet.ts": "export const greet = () => 'hi';\n" },
    { "src/greet.ts": "export const greet = (n: string) => `hi ${n}`;\n" },
  );
  expect(
    prTestGuidance(cwd, { fork: base, title: "feat: greet by name", branch: "feature/greeting" }),
  ).toBeNull();
});

test("Given diffs touching parsing, state/order, host events, and cleanup/locks, When prTestGuidance runs, Then each category names its exact recipe and whether a test file changed", () => {
  const { cwd, base } = makeRepo(
    "feature/core-ops",
    { "README.md": "# acme\n" },
    {
      "src/shell-parse.ts":
        "export function parseShellCommand(s: string) { return s.split(' '); }\n",
      "src/readiness.ts":
        "export type Phase = 'idle' | 'pending' | 'ready';\nexport function transition(p: Phase) { return p; }\n",
      "packages/workit-claude-code/src/hooks/pre-tool.ts":
        "export function onPreToolUse(e: { hook_event_name: string }) { return e.hook_event_name === 'PreToolUse'; }\n",
      "src/cleanup-locks.ts":
        "export function releaseLock() { /* O_EXCL */ return withOwnedLock('a', () => true); }\n",
    },
  );

  const guidance = prTestGuidance(cwd, {
    fork: base,
    title: "feat: add core ops",
    branch: "feature/core-ops",
  });
  expect(guidance).not.toBeNull();
  expect(guidance?.kinds.map((k) => [k.kind, k.recipe])).toEqual([
    ["parsing", "generated cases compared with a real parser"],
    ["state-order", "exhaustive or model checking"],
    ["host-events", "a captured real payload through the registered entry point"],
    ["cleanup-locks", "crash and race cases"],
  ]);
  expect(guidance?.testFilesChanged).toEqual([]);
  expect(guidance?.warnings).toHaveLength(4);
  expect(guidance?.warnings[0]).toContain("no test file changed");
});

test("Given a fix: PR with no failing check recorded in the ledger, When prTestGuidance runs, Then it warns that no red check preceded green; after recording failed then passed checks with a changed test file, Then warnings are empty", () => {
  const { cwd, base, head } = makeRepo(
    "fix/null-name",
    { "src/greet.ts": "export const greet = (n: string) => n.trim();\n" },
    {
      "src/greet.ts": "export const greet = (n?: string) => (n ?? '').trim();\n",
      "test/greet.test.ts": "export const ok = true;\n",
    },
  );

  // Only a passing check recorded (no red check ever seen).
  appendObserved(cwd, {
    type: "check",
    actor: ACTOR,
    branch: "fix/null-name",
    head,
    name: "test",
    result: "passed",
    exitCode: 0,
  });

  const noRed = prTestGuidance(cwd, {
    fork: base,
    title: "fix(greet): handle undefined name",
    branch: "fix/null-name",
  });
  expect(noRed?.bugFix).toEqual({
    isBugFix: true,
    sawRed: false,
    sawGreen: true,
    redBeforeGreen: false,
  });
  expect(noRed?.warnings).toHaveLength(1);
  expect(noRed?.warnings[0]).toContain("no failing check run was recorded in the ledger");

  // Record a failing check followed by a passing check on a fresh repo.
  const redGreen = makeRepo(
    "fix/null-name-2",
    { "src/greet.ts": "export const greet = (n: string) => n.trim();\n" },
    {
      "src/greet.ts": "export const greet = (n?: string) => (n ?? '').trim();\n",
      "test/greet.test.ts": "export const ok = true;\n",
    },
  );
  appendObserved(redGreen.cwd, {
    type: "check",
    actor: ACTOR,
    branch: "fix/null-name-2",
    head: redGreen.base,
    name: "test",
    result: "failed",
    exitCode: 1,
  });
  appendObserved(redGreen.cwd, {
    type: "check",
    actor: ACTOR,
    branch: "fix/null-name-2",
    head: redGreen.head,
    name: "test",
    result: "passed",
    exitCode: 0,
  });

  const clean = prTestGuidance(redGreen.cwd, {
    fork: redGreen.base,
    title: "fix(greet): handle undefined name",
    branch: "fix/null-name-2",
  });
  expect(clean?.bugFix).toEqual({
    isBugFix: true,
    sawRed: true,
    sawGreen: true,
    redBeforeGreen: true,
  });
  expect(clean?.warnings).toEqual([]);
  expect(clean?.notes).toEqual([]);
});

test("Given fanout slices, When sliceTestGuidance classifies ordinary vs specialized slices, Then ordinary slices stay empty and specialized slices format VERIFY and verifier clauses", () => {
  expect(
    sliceTestGuidance({
      scope: ["src/a.ts", "test/a.test.ts"],
      branch: "feature/a",
      goal: "GET /a answers 200",
    }),
  ).toEqual([]);

  const kinds = sliceTestGuidance({
    scope: ["src/shell-parse.ts", "src/heavy-lock.ts"],
    branch: "fix/parse-lock",
    goal: "Fix shell parsing race",
  });
  expect(kinds.map((k) => k.kind)).toEqual(["parsing", "cleanup-locks", "bug-fix"]);
  expect(formatSliceTestKindLine(kinds)).toBe(
    "  test-kind: parsing -> generated cases compared with a real parser; cleanup and locks -> crash and race cases; bug fix -> a test seen failing first",
  );
  expect(formatVerifierTestKindClause(kinds)).toContain(
    "parsing (generated cases compared with a real parser)",
  );
});

test("Given a reused fix branch name whose prior PR merged after a red-then-green run, When the new PR only has a passing check after pr.merged, Then prTestGuidance resets at pr.merged and warns", () => {
  const { cwd, base, head } = makeRepo(
    "fix/reused",
    { "src/app.ts": "export const x = 1;\n" },
    {
      "src/app.ts": "export const x = 2;\n",
      "test/app.test.ts": "export const ok = true;\n",
    },
  );
  // Prior merged PR on the same branch name had failed -> passed -> pr.merged.
  appendObserved(cwd, {
    type: "check",
    actor: ACTOR,
    branch: "fix/reused",
    head: base,
    name: "test",
    result: "failed",
    exitCode: 1,
  });
  appendObserved(cwd, {
    type: "check",
    actor: ACTOR,
    branch: "fix/reused",
    head: base,
    name: "test",
    result: "passed",
    exitCode: 0,
  });
  appendObserved(cwd, {
    type: "pr.merged",
    actor: ACTOR,
    branch: "fix/reused",
    head: base,
    base: "main",
    pr: 42,
  });
  // New PR on the reused branch name has ONLY a passing check.
  appendObserved(cwd, {
    type: "check",
    actor: ACTOR,
    branch: "fix/reused",
    head,
    name: "test",
    result: "passed",
    exitCode: 0,
  });

  const result = prTestGuidance(cwd, {
    fork: base,
    title: "fix: second bug on reused branch",
    branch: "fix/reused",
  });
  expect(result?.bugFix).toEqual({
    isBugFix: true,
    sawRed: false,
    sawGreen: true,
    redBeforeGreen: false,
  });
  expect(result?.warnings).toHaveLength(1);
  expect(result?.warnings[0]).toContain("no failing check run was recorded in the ledger");
});
