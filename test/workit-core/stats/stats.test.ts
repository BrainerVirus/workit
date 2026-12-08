// `workit stats` core (#1047 step 0, docs/specs/stats.md): clone resolution
// without git, the streamed ledger scan, and the metrics over index rows that
// the CLI test cannot write through a Claude Code transcript (Codex totals,
// OpenCode costs, more models than the JSON names).
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cloneResolver, scanLedger } from "@/packages/workit-core/src/stats/ledgers";
import { computeStats } from "@/packages/workit-core/src/stats/stats";
import type { SessionSummary } from "@/packages/workit-core/src/store/index-db/sync";

const LEDGER = path.resolve(import.meta.dir, "../../fixtures/stats/ledger.jsonl");
const SINCE = Date.parse("2026-11-02T00:00:00Z");
const UNTIL = Date.parse("2026-11-09T00:00:00Z");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempRoot = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-stats-core-"));
  dirs.push(root);
  return root;
};

/** `<root>/repo` with the fixture ledger, and a linked worktree `<root>/wt` of it. */
const clone = (root: string) => {
  const repo = path.join(root, "repo");
  const ledgerDir = path.join(repo, ".git", "workit", "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  cpSync(LEDGER, path.join(ledgerDir, "ledger.jsonl"));
  const gitdir = path.join(repo, ".git", "worktrees", "wt");
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(path.join(gitdir, "commondir"), "../..\n");
  const worktree = path.join(root, "wt");
  mkdirSync(worktree);
  writeFileSync(path.join(worktree, ".git"), "gitdir: ../repo/.git/worktrees/wt\n");
  return { repo, worktree, ledger: path.join(ledgerDir, "ledger.jsonl") };
};

const session = (overrides: Partial<SessionSummary>): SessionSummary => ({
  host: "claude-code",
  id: "s",
  lead: null,
  subagent: false,
  startedMs: null,
  updatedMs: Date.parse("2026-11-04T00:00:00Z"),
  model: "claude-opus-5-5",
  cwd: null,
  branch: null,
  tokens: { input: 0, output: 0, reasoning: null, cacheRead: 0, cacheWrite: 0, total: 0 },
  costMicro: null,
  toolCalls: 0,
  workitCalls: 0,
  hookDenials: 0,
  refusals: 0,
  handoffs: 0,
  refusalCodes: {},
  ...overrides,
});

test("Given a clone, its linked worktree (relative gitdir), a git dir without a ledger and a plain dir, When cwds resolve, Then the clone and worktree share one ledger and the others have none", () => {
  const root = tempRoot();
  const { repo, worktree, ledger } = clone(root);
  mkdirSync(path.join(root, "other", ".git"), { recursive: true });
  mkdirSync(path.join(root, "plain"));
  const resolve = cloneResolver();
  const main = resolve(path.join(repo, "deleted", "subdir"));
  expect(main).toEqual({ repo: `${path.basename(root)}/repo`, ledger });
  expect(resolve(worktree)).toBe(main);
  expect(resolve(path.join(root, "other"))).toEqual({
    repo: `${path.basename(root)}/other`,
    ledger: null,
  });
  expect(resolve(path.join(root, "plain"))).toBeNull();
  expect(resolve(null)).toBeNull();
});

test("Given a ledger past one read chunk with multi-byte text, When it is scanned for the window, Then only in-window pr.merged (once per PR) and timed check rows count", () => {
  const root = tempRoot();
  const file = path.join(root, "ledger.jsonl");
  const filler = `${JSON.stringify({ v: 1, id: "f", at: "2026-11-03T00:00:00.000Z", type: "ruling", what: "é€😀".repeat(700) })}\n`;
  const rows = [
    filler.repeat(1700),
    `${JSON.stringify({ at: "2026-11-03T00:00:00.000Z", type: "pr.merged", pr: 7 })}\n`,
    `${JSON.stringify({ at: "2026-11-04T00:00:00.000Z", type: "pr.merged", pr: 7 })}\n`,
    `${JSON.stringify({ at: "2026-11-04T00:00:00.000Z", type: "check", durationMs: 5 })}`,
  ];
  writeFileSync(file, rows.join(""));
  const found = scanLedger(file, SINCE, UNTIL);
  expect([...found.merged]).toEqual(["7"]);
  expect(found.checkMs).toEqual([5]);
  expect(scanLedger(path.join(root, "missing.jsonl"), SINCE, UNTIL).checkMs).toEqual([]);
});

test("Given Codex (total only), OpenCode (kinds, reasoning and cost) and a session without a cwd, When stats are computed, Then Codex counts at the input weight, reasoning as output, cost sums over sessions that have one, and the cwd-less session is left out", () => {
  const { repo } = clone(tempRoot());
  const stats = computeStats(
    [
      session({
        host: "codex",
        cwd: repo,
        model: "gpt-5.5",
        tokens: {
          input: null,
          output: null,
          reasoning: null,
          cacheRead: null,
          cacheWrite: null,
          total: 1000,
        },
        toolCalls: null,
        workitCalls: null,
        hookDenials: null,
        refusals: null,
        handoffs: null,
      }),
      session({
        host: "opencode",
        cwd: repo,
        model: "deepseek-v4-flash",
        tokens: {
          input: 100,
          output: 10,
          reasoning: 20,
          cacheRead: 1000,
          cacheWrite: 0,
          total: 1130,
        },
        costMicro: 3000,
        handoffs: null,
        hookDenials: null,
      }),
      session({
        cwd: null,
        tokens: { input: 5, output: 0, reasoning: null, cacheRead: 0, cacheWrite: 0, total: 5 },
      }),
    ],
    { sinceMs: SINCE, untilMs: UNTIL },
  );
  // Codex 1000; OpenCode 100 + (10 + 20) * 5 + 1000 * 0.1 = 350; over PRs 10 and 11.
  expect(stats.tokens).toMatchObject({
    prs: 2,
    weightedPerPr: 675,
    rawPerPr: 1065,
    costMicroPerPr: 1500,
    costSessions: 1,
    coverage: { reposWithLedger: 1, reposWithoutLedger: 0, sessionsCounted: 2, sessionsLeftOut: 1 },
  });
  // Only the Claude Code lead has a hand-off counter and a hook-denial counter.
  expect(stats.handoffs).toMatchObject({ total: 0, n: 1 });
  expect(stats.hookDenials.lead.n).toBe(1);
});

test("Given five models with Workit calls, When stats are computed, Then the refusal rate names the three with the most calls; sessions updated outside the window count nowhere", () => {
  const calls = [50, 10, 40, 30, 20];
  const sessions = calls.map((workitCalls, i) =>
    session({ id: `s${i}`, model: `m${i}`, workitCalls, refusals: i }),
  );
  sessions.push(session({ model: "m0", workitCalls: 900, updatedMs: UNTIL }));
  const stats = computeStats(sessions, { sinceMs: SINCE, untilMs: UNTIL });
  expect(stats.refusalRate).toEqual([
    { model: "m0", rate: 0, refusals: 0, workitCalls: 50, n: 1 },
    { model: "m2", rate: 0.05, refusals: 2, workitCalls: 40, n: 1 },
    { model: "m3", rate: 0.1, refusals: 3, workitCalls: 30, n: 1 },
  ]);
  expect(stats.sessions).toEqual({ lead: 5, subagent: 0 });
  expect(stats.checks.n).toBe(0);
});

test("Given a subagent whose worktree was removed and a lead (updated after the window) whose cwd is the clone, When stats are computed, Then the subagent's tokens count for its lead's clone; a lead never borrows", () => {
  const root = tempRoot();
  const { repo } = clone(root);
  const gone = path.join(root, "removed-worktree");
  const tokens = { input: 70, output: 0, reasoning: null, cacheRead: 0, cacheWrite: 0, total: 70 };
  const stats = computeStats(
    [
      session({ id: "lead", cwd: repo, updatedMs: UNTIL + 1, tokens }),
      session({ id: "agent-x", lead: "lead", subagent: true, cwd: gone, tokens }),
      session({ id: "other-lead", cwd: gone, tokens }),
    ],
    { sinceMs: SINCE, untilMs: UNTIL },
  );
  // Only agent-x is counted: 70 tokens over PRs 10 and 11.
  expect(stats.tokens).toMatchObject({
    prs: 2,
    weightedPerPr: 35,
    coverage: { reposWithLedger: 1, reposWithoutLedger: 0, sessionsCounted: 1, sessionsLeftOut: 1 },
  });
});

test("Given sessions updated exactly at the window's start, 1 ms before its end, at its end and 1 ms before its start, When stats are computed, Then the window is [since, until): only the first two count", () => {
  const sessions = [SINCE, UNTIL - 1, UNTIL, SINCE - 1].map((updatedMs, i) =>
    session({ id: `edge${i}`, updatedMs }),
  );
  expect(computeStats(sessions, { sinceMs: SINCE, untilMs: UNTIL }).sessions).toEqual({
    lead: 2,
    subagent: 0,
  });
});
