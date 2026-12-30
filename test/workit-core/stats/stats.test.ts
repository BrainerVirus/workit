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
  expect(main).toEqual({
    repo: `${path.basename(root)}/repo`,
    common: path.join(repo, ".git"),
    ledger,
  });
  expect(resolve(worktree)).toBe(main);
  expect(resolve(path.join(root, "other"))).toEqual({
    repo: `${path.basename(root)}/other`,
    common: path.join(root, "other", ".git"),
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
  expect([...found.merged.keys()]).toEqual(["7"]);
  expect(found.checks).toEqual([{ name: "(ad hoc)", ms: 5, key: null, passed: false }]);
  expect(scanLedger(path.join(root, "missing.jsonl"), SINCE, UNTIL).checks).toEqual([]);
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

/** A repo at `<root>/<name>` whose ledger holds `rows`. */
const repoWith = (root: string, name: string, rows: object[]): string => {
  const ledgerDir = path.join(root, name, ".git", "workit", "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  writeFileSync(
    path.join(ledgerDir, "ledger.jsonl"),
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
  );
  return path.join(root, name);
};
const mergedRow = (pr: number, mergeSha: string | null, at = "2026-11-04T00:00:00.000Z") => ({
  at,
  type: "pr.merged",
  pr,
  mergeSha,
});

test("Given a session in one repo and merges in the repos beside it, When stats are computed, Then each merged PR counts once, a second clone's copy of a merge and other folders add none, and sibling checks stay out", () => {
  const root = tempRoot();
  const home = path.join(root, "workspace");
  const repo = repoWith(home, "app", [mergedRow(1, "aaa")]);
  repoWith(home, "app-e2e", [
    // The same number as app's PR, but another repo's merge.
    mergedRow(1, "bbb"),
    mergedRow(2, null),
    mergedRow(2, null),
    mergedRow(3, "ccc", "2026-11-20T00:00:00.000Z"),
    { at: "2026-11-04T00:00:00.000Z", type: "check", name: "test", durationMs: 5 },
  ]);
  repoWith(home, "app-second-clone", [mergedRow(1, "aaa")]);
  mkdirSync(path.join(home, "notes"));
  // Not beside the session's repo.
  repoWith(root, "elsewhere", [mergedRow(9, "ddd")]);
  const tokens = { input: 90, output: 0, reasoning: null, cacheRead: 0, cacheWrite: 0, total: 90 };
  const stats = computeStats(
    [session({ id: "a", cwd: repo, tokens }), session({ id: "b", cwd: repo })],
    { sinceMs: SINCE, untilMs: UNTIL },
  );
  expect(stats.tokens).toMatchObject({
    prs: 3,
    siblingPrs: 2,
    weightedPerPr: 30,
    coverage: { reposWithLedger: 1 },
    repos: [{ prs: 1 }],
  });
  expect(stats.checks.n).toBe(0);
});

test("Given sessions in two sibling repos, When stats are computed, Then neither repo's merges count again as a sibling's", () => {
  const root = tempRoot();
  const one = repoWith(root, "one", [mergedRow(1, null)]);
  const two = repoWith(root, "two", [mergedRow(2, null)]);
  const stats = computeStats([session({ id: "a", cwd: one }), session({ id: "b", cwd: two })], {
    sinceMs: SINCE,
    untilMs: UNTIL,
  });
  expect(stats.tokens).toMatchObject({ prs: 2, siblingPrs: 0 });
});

const HOUR = 3_600_000;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;
/** A `check` row at 2026-11-0<day>, run with `bun run <name>` on `tree`. */
const checkRow = (day: string, name: string, hours: number, tree: string, result = "passed") =>
  JSON.stringify({
    v: 1,
    at: `2026-11-0${day}`,
    type: "check",
    name,
    tree,
    argv: ["bun", "run", name],
    result,
    durationMs: hours * HOUR,
  });

test("Given check rows by name, a pass repeated on the same tree and argv, a failure after a pass and a pass on a new tree, When stats are computed, Then hours by name sum to the total and only runs after a pass of their tree+argv count as repeated", () => {
  const { repo, ledger } = clone(tempRoot());
  writeFileSync(
    ledger,
    [
      checkRow("3T01:00:00Z", "test", 2, "t1"),
      checkRow("3T02:00:00Z", "lint", 0.5, "t1", "failed"),
      checkRow("3T03:00:00Z", "test", 2, "t1"),
      checkRow("3T04:00:00Z", "lint", 0.5, "t1"),
      checkRow("3T05:00:00Z", "lint", 0.5, "t1", "failed"),
      checkRow("3T06:00:00Z", "test", 4, "t2"),
      checkRow("1T06:00:00Z", "test", 9, "t3"),
      JSON.stringify({ at: "2026-11-04T00:00:00Z", type: "pr.merged", pr: 1 }),
    ].join("\n"),
  );
  const stats = computeStats([session({ cwd: repo })], { sinceMs: SINCE, untilMs: UNTIL });
  expect(stats.checks).toMatchObject({
    hours: 9.5,
    byName: [
      { name: "test", runs: 3, hours: 8 },
      { name: "lint", runs: 3, hours: 1.5 },
    ],
  });
  // The second test run (2 h) and the third lint run (0.5 h) follow a pass of their tree+argv.
  expect(stats.checks.repeatGreenShare).toBe(round3(2.5 / 9.5));
});

test("Given more check names than the JSON names, When stats are computed, Then the rest fold into one (other) entry and the entries still sum to the total", () => {
  const { repo, ledger } = clone(tempRoot());
  const names = ["a", "b", "c", "d", "e", "f", "g"];
  writeFileSync(
    ledger,
    names.map((name, i) => checkRow("3T01:00:00Z", name, i + 1, `t${i}`)).join("\n"),
  );
  const { checks } = computeStats([session({ cwd: repo })], { sinceMs: SINCE, untilMs: UNTIL });
  expect(checks.byName.map((entry) => entry.name)).toEqual(["g", "f", "e", "(other)"]);
  expect(checks.byName.at(-1)).toEqual({ name: "(other)", runs: 4, hours: 10 });
  expect(checks.hours).toBe(28);
  expect(checks.repeatGreenShare).toBe(0);
});

test("Given a clone whose ledger has no check rows, When stats are computed, Then the check hours and repeat share are zero and the lists empty, not missing", () => {
  const { repo, ledger } = clone(tempRoot());
  writeFileSync(ledger, "");
  const stats = computeStats([session({ cwd: repo })], { sinceMs: SINCE, untilMs: UNTIL });
  expect(stats.checks).toEqual({
    p50Ms: null,
    p95Ms: null,
    n: 0,
    hours: 0,
    byName: [],
    repeatGreenShare: 0,
  });
  expect(computeStats([], { sinceMs: SINCE, untilMs: UNTIL }).tokens).toMatchObject({
    byModel: [],
    subagentShare: 0,
  });
});

test("Given lead and subagent sessions on two models outside any clone, When stats are computed, Then weighted tokens split by model (the top three, the rest as (other)) with their shares, and the subagent share counts every in-window session", () => {
  const tokens = (input: number) => ({
    input,
    output: 0,
    reasoning: null,
    cacheRead: 0,
    cacheWrite: 0,
    total: input,
  });
  const stats = computeStats(
    [
      session({ id: "lead", model: "opus", tokens: tokens(600) }),
      session({ id: "a", lead: "lead", subagent: true, model: "sonnet", tokens: tokens(300) }),
      session({ id: "b", lead: "lead", subagent: true, model: "opus", tokens: tokens(100) }),
      session({ id: "late", model: "haiku", tokens: tokens(5000), updatedMs: UNTIL }),
    ],
    { sinceMs: SINCE, untilMs: UNTIL },
  );
  expect(stats.tokens.byModel).toEqual([
    { model: "opus", weighted: 700, share: 0.7 },
    { model: "sonnet", weighted: 300, share: 0.3 },
  ]);
  expect(stats.tokens.subagentShare).toBe(0.4);
  const five = computeStats(
    [500, 400, 300, 200, 100].map((input, i) =>
      session({ id: `m${i}`, model: `m${i}`, tokens: tokens(input) }),
    ),
    { sinceMs: SINCE, untilMs: UNTIL },
  );
  // The three largest by name, the rest as one entry; shares still sum to 1.
  expect(five.tokens.byModel.at(-1)).toEqual({ model: "(other)", weighted: 300, share: 0.2 });
  expect(five.tokens.byModel.map((entry) => entry.model)).toEqual(["m0", "m1", "m2", "(other)"]);
});

test("Given recorded OpenCode hand-offs from a cutoff date, When stats are computed, Then only OpenCode leads updated at or after sinceMs enter the denominator and unindexed sessions with hand-offs floor n", () => {
  const cutoff = Date.parse("2026-11-05T00:00:00Z");
  const stats = computeStats(
    [
      session({
        id: "cc",
        host: "claude-code",
        handoffs: 2,
        updatedMs: Date.parse("2026-11-03T00:00:00Z"),
      }),
      session({
        id: "oc-before",
        host: "opencode",
        handoffs: null,
        updatedMs: Date.parse("2026-11-04T00:00:00Z"),
      }),
      session({ id: "oc-after-1", host: "opencode", handoffs: null, updatedMs: cutoff }),
      session({
        id: "oc-after-2",
        host: "opencode",
        handoffs: null,
        updatedMs: Date.parse("2026-11-06T00:00:00Z"),
      }),
      session({
        id: "oc-sub",
        host: "opencode",
        lead: "oc-after-1",
        subagent: true,
        handoffs: null,
        updatedMs: cutoff,
      }),
      session({ id: "codex-1", host: "codex", handoffs: null, updatedMs: cutoff }),
    ],
    { sinceMs: SINCE, untilMs: UNTIL },
    { sinceMs: cutoff, opencode: 1, opencodeSessions: 1 },
  );
  // 2 Claude Code + 1 OpenCode = 3 over 1 Claude Code + 2 post-cutoff OpenCode leads (oc-before, oc-sub and codex excluded).
  expect(stats.handoffs).toEqual({
    perWeek: 3,
    total: 3,
    n: 3,
    byHost: {
      "claude-code": { total: 2, n: 1 },
      opencode: { total: 1, n: 2, since: "2026-11-05" },
    },
    limit: "claude-code and opencode; codex not counted",
  });

  // When opencode.db wasn't indexed, recorded sessions still floor n so total > 0 never divides by n = 0.
  const unindexed = computeStats(
    [],
    { sinceMs: SINCE, untilMs: UNTIL },
    {
      sinceMs: cutoff,
      opencode: 2,
      opencodeSessions: 1,
    },
  );
  expect(unindexed.handoffs).toEqual({
    perWeek: 2,
    total: 2,
    n: 1,
    byHost: {
      "claude-code": { total: 0, n: 0 },
      opencode: { total: 2, n: 1, since: "2026-11-05" },
    },
    limit: "claude-code and opencode; codex not counted",
  });
});

test("Given builders and judges with and without a model on their rows, When stats are computed, Then each role, model and effort has the first reviews that passed; later, self and voided ones do not count, and an old row reads as unknown", () => {
  const { repo, ledger } = clone(tempRoot());
  const at = (day: number, n: number) => new Date(Date.UTC(2026, 10, day, 0, n)).toISOString();
  let n = 0;
  const row = (type: string, branch: string, more: object, day = 4) =>
    JSON.stringify({ v: 1, id: `r${++n}`, at: at(day, n), type, branch, ...more });
  const built = (branch: string, model: string, effort: string) =>
    row("helper.started", branch, { role: "implementer", tier: "standard", model, effort }, 1);
  const judged = (branch: string, result: string, more = {}, day = 4) =>
    row("verdict", branch, { result, self: false, ...more }, day);
  const judge = { role: "reviewer", model: "a/big", effort: "medium" };
  const lines = [
    built("one", "a/small", "low"),
    built("two", "a/small", "low"),
    built("three", "a/big", "high"),
    judged("one", "verified", { self: true }),
    judged("one", "failed", judge),
    judged("one", "verified", judge),
    judged("two", "verified", judge),
    judged("three", "failed", judge),
    JSON.stringify({ at: at(4, 50), type: "verdict.voided", target: `r${n}` }),
    judged("three", "tests-verified", judge),
    // From before the rows said a model.
    judged("old", "blocked"),
    // Its first review was before the window.
    judged("past", "failed", judge, 1),
    judged("past", "verified", judge),
  ];
  writeFileSync(ledger, `${lines.join("\n")}\n`);
  const stats = computeStats([session({ cwd: repo })], { sinceMs: SINCE, untilMs: UNTIL });
  expect(
    stats.firstReviews.rows.map((one) => [
      one.role,
      one.model,
      one.effort,
      one.passed,
      one.failed,
      one.blocked,
    ]),
  ).toEqual([
    ["implementer", "a/small", "low", 1, 1, 0],
    ["implementer", "a/big", "high", 1, 0, 0],
    ["implementer", "unknown", "unknown", 0, 0, 1],
    ["reviewer", "a/big", "medium", 2, 1, 0],
    ["unknown", "unknown", "unknown", 0, 0, 1],
  ]);
});
