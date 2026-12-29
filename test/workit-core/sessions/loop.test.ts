// #1138: unit tests for the core `workit sessions loop` driver (prompt builder,
// bounded failure tail, worktree/branch guard, child env hygiene, and the
// round loop with injectable host/check runners and ledger integrity checks).
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { recordPersonSeen } from "@/packages/workit-core/src/hooks/person-seen";
import { readLedger, summarizeRow } from "@/packages/workit-core/src/ledger";
import {
  boundFailureTail,
  buildLoopChildEnv,
  buildLoopPrompt,
  checkLoopWorktree,
  runSessionsLoop,
  spawnHeadlessHost,
  type LoopCheckResult,
  type LoopHostRunInput,
} from "@/packages/workit-core/src/sessions/loop";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setupWorktree = (branch = "feature/loop-unit") => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-loop-core-")));
  dirs.push(root);
  const mainDir = path.join(root, "repo");
  const worktreeDir = path.join(root, "wt");
  const stateDir = path.join(root, "state");
  const configDir = path.join(root, "config");
  mkdirSync(mainDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH ?? "",
    HOME: root,
    WORKIT_STATE_DIR: stateDir,
    WORKIT_CONFIG_DIR: configDir,
    WORKIT_SESSION_ID: "loop-unit-session",
    GIT_AUTHOR_NAME: "alice",
    GIT_AUTHOR_EMAIL: "alice@acme.test",
    GIT_COMMITTER_NAME: "alice",
    GIT_COMMITTER_EMAIL: "alice@acme.test",
  };
  const git = (cwd: string, ...args: string[]) => {
    const res = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 30_000 });
    expect(res.status, `git ${args.join(" ")}: ${res.stderr}`).toBe(0);
  };
  git(mainDir, "init", "-q", "-b", "main");
  git(mainDir, "commit", "-q", "--allow-empty", "-m", "chore: seed");
  git(mainDir, "worktree", "add", "-q", "-b", branch, worktreeDir, "main");
  return { root, mainDir, worktreeDir, env };
};

test("Given a long failing check log with secrets, When boundFailureTail runs, Then it keeps the newest lines within line and byte bounds and redacts tokens", () => {
  const lines = Array.from({ length: 120 }, (_, i) => `line-${String(i + 1).padStart(3, "0")}`);
  lines.push("token=ghp_1234567890abcdef1234567890abcdef1234");
  const bounded = boundFailureTail(lines.join("\n"), 5, 4096);
  expect(bounded.truncated).toBe(true);
  expect(bounded.lines).toBe(5);
  expect(bounded.text).toContain("line-117");
  expect(bounded.text).toContain("line-120");
  expect(bounded.text).not.toContain("line-001");
  expect(bounded.text).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");

  const huge = Array.from({ length: 50 }, (_, i) => `row-${i}: ${"x".repeat(200)}`).join("\n");
  const byteCapped = boundFailureTail(huge, 80, 512);
  expect(byteCapped.truncated).toBe(true);
  expect(Buffer.byteLength(byteCapped.text, "utf8")).toBeLessThanOrEqual(512);
  expect(byteCapped.text).toContain("row-49");

  expect(boundFailureTail("   \n\n  ")).toEqual({
    text: "(no output)",
    lines: 0,
    truncated: false,
  });
});

test("Given round 1 and round 2 prompts, When buildLoopPrompt runs, Then round 1 carries the goal and round 2 carries the failing check name, exit code and tail", () => {
  const r1 = buildLoopPrompt({
    loopId: "loop-abc12345",
    round: 1,
    maxRounds: 3,
    worktree: "/tmp/wt",
    checks: ["lint", "test"],
    brief: "fix parser edge case",
  });
  expect(r1).toContain("Workit sessions loop loop-abc12345 (round 1/3)");
  expect(r1).toContain("fix parser edge case");
  expect(r1).toContain("never merge, push, or loosen workspace grants");
  expect(r1).not.toContain("Previous round");

  const r2 = buildLoopPrompt({
    loopId: "loop-abc12345",
    round: 2,
    maxRounds: 3,
    worktree: "/tmp/wt",
    checks: ["lint", "test"],
    brief: "fix parser edge case",
    previousFailure: {
      round: 1,
      check: "test",
      exitCode: 2,
      timedOut: false,
      tail: "AssertionError: expected 42 to equal 43",
      truncated: true,
    },
  });
  expect(r2).toContain("round 2/3");
  expect(r2).toContain("fix parser edge case");
  expect(r2).toContain('Previous round (round 1) failed check "test" (exit 2):');
  expect(r2).toContain("AssertionError: expected 42 to equal 43");
});

test("Given an outer host env, When buildLoopChildEnv runs, Then worker session token and state dirs stay while foreign host markers and workspace root are cleared", () => {
  const child = buildLoopChildEnv(
    {
      PATH: "/usr/bin",
      WORKIT_SESSION_ID: "lead-1:worker-1",
      WORKIT_SESSION_TOKEN: "tok-abc",
      WORKIT_STATE_DIR: "/tmp/state",
      WORKIT_WORKSPACE_ROOT: "/tmp/main-repo",
      WORKIT_HOST: "claude_code",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      OPENCODE_SESSION_ID: "ses_other",
      ANTIGRAVITY_CONVERSATION_ID: "conv-other",
    },
    { host: "codex", loopId: "loop-1111", round: 2 },
  );
  expect(child.WORKIT_SESSION_ID).toBe("lead-1:worker-1");
  expect(child.WORKIT_SESSION_TOKEN).toBe("tok-abc");
  expect(child.WORKIT_STATE_DIR).toBe("/tmp/state");
  expect(child.WORKIT_LOOP_ID).toBe("loop-1111");
  expect(child.WORKIT_LOOP_ROUND).toBe("2");
  expect(child.PATH).toBe("/usr/bin");
  expect(child.WORKIT_WORKSPACE_ROOT).toBeUndefined();
  expect(child.CLAUDECODE).toBeUndefined();
  expect(child.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
  expect(child.WORKIT_HOST).toBeUndefined();
  expect(child.OPENCODE_SESSION_ID).toBeUndefined();
  expect(child.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
});

test("Given main checkout, non-git dir, .git/worktrees admin dir, and linked worktree, When checkLoopWorktree runs, Then only a non-protected linked worktree passes", () => {
  const { root, mainDir, worktreeDir } = setupWorktree("feature/safe");
  const plainDir = path.join(root, "plain");
  mkdirSync(plainDir);
  const adminDir = path.join(mainDir, ".git", "worktrees", "wt");
  expect(checkLoopWorktree(plainDir)).toMatchObject({ ok: false, code: "blocked" });
  expect(checkLoopWorktree(mainDir)).toMatchObject({ ok: false, code: "blocked" });
  expect(checkLoopWorktree(adminDir)).toMatchObject({ ok: false, code: "blocked" });
  expect(checkLoopWorktree(worktreeDir)).toEqual({
    ok: true,
    worktree: worktreeDir,
    branch: "feature/safe",
  });
});

test("Given round 1 fails and round 2 passes, When runSessionsLoop runs, Then round 2 prompt carries the failing tail, stops at round 2, and records both rounds in an intact ledger", async () => {
  const { worktreeDir, env } = setupWorktree("feature/two-rounds");
  const prompts: LoopHostRunInput[] = [];
  const checkResults: LoopCheckResult[] = [
    {
      name: "test",
      passed: false,
      exitCode: 2,
      timedOut: false,
      code: "failed",
      error: "exited 2",
      durationMs: 42,
      ledgerRowId: "chk-1",
      logPath: "/tmp/chk-1.log",
      output: "setup ok\nFAIL src/math.test.ts: expected 4, got 5\n",
    },
    {
      name: "test",
      passed: true,
      exitCode: 0,
      timedOut: false,
      code: "ok",
      durationMs: 31,
      ledgerRowId: "chk-2",
      logPath: "/tmp/chk-2.log",
      output: "all tests passed\n",
    },
  ];
  const outcome = await runSessionsLoop(
    {
      worktree: worktreeDir,
      branch: "feature/two-rounds",
      host: "codex",
      model: "gpt-5",
      brief: "fix addition in math.ts",
      checks: ["test"],
      maxRounds: 3,
      env,
      loopId: "loop-test01",
    },
    {
      runHost: async (input) => {
        prompts.push(input);
        return { exitCode: 0, timedOut: false, signal: null, output: "edited", durationMs: 10 };
      },
      runCheck: async (_name, round) => checkResults[round - 1],
    },
  );
  expect(outcome.ok).toBe(true);
  expect(outcome.status).toBe("passed");
  expect(outcome.roundsRun).toBe(2);
  expect(prompts).toHaveLength(2);
  expect(prompts[0].argv.slice(0, 4)).toEqual(["codex", "exec", "--model", "gpt-5"]);
  expect(prompts[1].prompt).toContain("fix addition in math.ts");
  expect(prompts[1].prompt).toContain('failed check "test" (exit 2)');
  expect(prompts[1].prompt).toContain("FAIL src/math.test.ts: expected 4, got 5");

  const ledger = readLedger(worktreeDir, { integrity: true });
  expect(ledger.ok).toBe(true);
  if (!ledger.ok) throw new Error(ledger.error);
  expect(ledger.value.integrity?.unverified).toEqual([]);
  const loopRows = ledger.value.rows.filter((row) => row.type === "sessions.loop.round");
  expect(loopRows).toHaveLength(2);
  expect(loopRows.map((row) => [row.round, row.status, row.failingCheck])).toEqual([
    [1, "check_failed", "test"],
    [2, "passed", undefined],
  ]);
  expect(summarizeRow(loopRows[0]).summary).toContain(
    "loop loop-test01 round 1/3 [codex]: check_failed (test exit 2)",
  );
  expect(summarizeRow(loopRows[1]).summary).toContain("loop loop-test01 round 2/3 [codex]: passed");
});

test("Given a check that never passes, When runSessionsLoop runs with default maxRounds, Then it runs 3 rounds, returns failed with nextStep, and records all 3 rounds", async () => {
  const { worktreeDir, env } = setupWorktree("feature/exhaust");
  let hostCalls = 0;
  const outcome = await runSessionsLoop(
    {
      worktree: worktreeDir,
      branch: "feature/exhaust",
      host: "claude-code",
      brief: "make lint pass",
      checks: ["lint"],
      env,
      loopId: "loop-exhaust",
    },
    {
      runHost: async () => {
        hostCalls += 1;
        return { exitCode: 0, timedOut: false, signal: null, output: "", durationMs: 5 };
      },
      runCheck: async (_name, round) => ({
        name: "lint",
        passed: false,
        exitCode: 1,
        timedOut: false,
        code: "failed",
        error: "exited 1",
        durationMs: 12,
        ledgerRowId: `chk-${round}`,
        logPath: `/tmp/lint-${round}.log`,
        output: `lint error in round ${round}\n`,
      }),
    },
  );
  expect(hostCalls).toBe(3);
  expect(outcome.ok).toBe(false);
  expect(outcome.status).toBe("failed");
  expect(outcome.roundsRun).toBe(3);
  expect(outcome.lastFailure).toMatchObject({
    kind: "check",
    round: 3,
    check: "lint",
    exitCode: 1,
  });
  expect(outcome.error).toContain("exhausted 3/3");
  expect(outcome.nextStep).toContain("decider or human");

  const ledger = readLedger(worktreeDir, { integrity: true });
  expect(ledger.ok).toBe(true);
  if (!ledger.ok) throw new Error(ledger.error);
  expect(ledger.value.integrity?.unverified).toEqual([]);
  expect(ledger.value.rows.filter((row) => row.type === "sessions.loop.round")).toHaveLength(3);
});

test("Given an interrupted check (SIGINT/SIGTERM), When runSessionsLoop runs, Then it stops immediately without launching another round", async () => {
  const { worktreeDir, env } = setupWorktree("feature/interrupted");
  let hostCalls = 0;
  const outcome = await runSessionsLoop(
    {
      worktree: worktreeDir,
      branch: "feature/interrupted",
      host: "claude-code",
      brief: "fix long suite",
      checks: ["test"],
      maxRounds: 3,
      env,
      loopId: "loop-int01",
    },
    {
      runHost: async () => {
        hostCalls += 1;
        return { exitCode: 0, timedOut: false, signal: null, output: "", durationMs: 5 };
      },
      runCheck: async () => ({
        name: "test",
        passed: false,
        exitCode: 130,
        timedOut: false,
        interrupted: "SIGINT",
        code: "failed",
        error: "interrupted by SIGINT",
        durationMs: 20,
        ledgerRowId: "chk-int",
        logPath: null,
        output: "",
      }),
    },
  );
  expect(hostCalls).toBe(1);
  expect(outcome.ok).toBe(false);
  expect(outcome.status).toBe("blocked");
  expect(outcome.roundsRun).toBe(1);
  expect(outcome.rounds[0]).toMatchObject({ round: 1, status: "check_interrupted" });
  expect(outcome.error).toContain("interrupted by SIGINT");

  const ledger = readLedger(worktreeDir, { integrity: true });
  expect(ledger.ok).toBe(true);
  if (!ledger.ok) throw new Error(ledger.error);
  expect(ledger.value.integrity?.unverified).toEqual([]);
  const rows = ledger.value.rows.filter((row) => row.type === "sessions.loop.round");
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe("check_interrupted");
});

test("Given a missing binary, When spawnHeadlessHost runs, Then it resolves with spawnError instead of throwing", async () => {
  const { worktreeDir, env } = setupWorktree("feature/spawn-err");
  const res = await spawnHeadlessHost({
    host: "claude-code",
    argv: ["workit-nonexistent-host-binary-1138", "-p", "hi"],
    cwd: worktreeDir,
    env,
    prompt: "hi",
    round: 1,
    maxRounds: 1,
    timeoutMs: 5_000,
  });
  expect(res.exitCode).toBeNull();
  expect(res.spawnError).toBeTruthy();
});

test("Given a loop prompt seen by the prompt hook, Then no person.seen row is recorded", () => {
  const { mainDir, worktreeDir } = setupWorktree("feature/person-seen");
  mkdirSync(path.join(mainDir, ".git", "workit"), { recursive: true });
  const prompt = buildLoopPrompt({
    loopId: "loop-abcd1234",
    round: 1,
    maxRounds: 3,
    worktree: worktreeDir,
    checks: ["test"],
    brief: "fix tests",
  });
  for (const host of ["opencode", "codex_cli"] as const) {
    recordPersonSeen(
      {
        host,
        cwd: worktreeDir,
        session: { id: `s-${host}`, agentId: null, agentType: null, parentId: null },
        permissionMode: null,
        transcriptPath: null,
        event: { kind: "context.turn", prompt },
      },
      prompt,
    );
  }
  const ledger = readLedger(worktreeDir);
  expect(ledger.ok).toBe(true);
  if (!ledger.ok) throw new Error(ledger.error);
  expect(ledger.value.rows.filter((row) => row.type === "person.seen")).toHaveLength(0);
});
