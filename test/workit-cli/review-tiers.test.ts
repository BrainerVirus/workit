// #1261 CLI & hook end-to-end tests:
// - Round cap (2 failed verdicts per branch -> rounds_exhausted; decider resets; failed/blocked always allowed)
// - Red-CI verdict refusal (ci_red) + `workit pr status` reporting
// - Verdict metadata (`tier`, `model`, `round`, `--escalate`) + `workit stats` failures by tier
// - `workit review plan` (full & delta recheck with findings) + judge spawn guard
// - Implementer tier floor on risk-path fanout slices
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { ledgerDeps } from "@/packages/workit-cli/src/verbs/ledger";
import { appendObserved, readLedger } from "@/packages/workit-core/src/ledger";
import { agentModelDecision } from "@/packages/workit-core/src/hooks/agent-model";
import { computeStats } from "@/packages/workit-core/src/stats/stats";
import type { SessionSummary } from "@/packages/workit-core/src/store/index-db/sync";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { spawnHeavyTimeout } from "../shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout());

const roots: string[] = [];
let configHome: ConfigHome;
let stateDir: string;
let savedState: string | undefined;
const realHeadCi = ledgerDeps.headCi;

beforeAll(() => {
  configHome = useConfigHome("wk-review-cli-cfg-");
});
afterAll(() => {
  configHome.restore();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  savedState = process.env.WORKIT_STATE_DIR;
  stateDir = mkdtempSync(path.join(os.tmpdir(), "wk-review-cli-state-"));
  roots.push(stateDir);
  process.env.WORKIT_STATE_DIR = stateDir;
  ledgerDeps.headCi = () => ({ green: false, state: "unreadable", pr: null });
});
afterEach(() => {
  ledgerDeps.headCi = realHeadCi;
  if (savedState === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = savedState;
});

const git = (cwd: string, ...args: string[]): string => {
  const run = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

const write = (root: string, rel: string, text: string): void => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
};

const repo = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-review-cli-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  write(root, "src/a.ts", "export const a = 1;\n");
  write(root, "src/helper.ts", "export const helper = (n: number) => n;\n");
  write(
    root,
    "src/caller.ts",
    'import { helper } from "./helper";\nexport const run = () => helper(1);\n',
  );
  write(root, "src/auth/login.ts", "export const login = () => true;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "checkout", "-qb", "feature/x");
  // Focused diff (>100 lines) so judge tier is light.
  write(
    root,
    "src/a.ts",
    Array.from({ length: 120 }, (_, i) => `export const a${i} = ${i};`).join("\n") + "\n",
  );
  write(root, "src/helper.ts", "export const helper = (n: number) => n * 0;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "feat: initial");
  return root;
};

const commitFile = (root: string, rel: string, text: string, msg: string): string => {
  write(root, rel, text);
  git(root, "add", rel);
  git(root, "commit", "-qm", msg);
  return git(root, "rev-parse", "HEAD");
};

const runCli = async (
  cwd: string,
  argv: string[],
  session = "judge-session-1",
  hosted: Record<string, string> = {},
) => {
  let stdout = "";
  let stderr = "";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH ?? "",
    WORKIT_SESSION_ID: session,
    WORKIT_STATE_DIR: stateDir,
    WORKIT_WORKSPACE_ROOT: "",
  };
  delete env.WORKIT_HOST;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CODEX_THREAD_ID;
  delete env.OPENCODE_SESSION_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.T3CODE_THREAD_ID;
  Object.assign(env, hosted);
  const code = await main(argv, {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

// ---------------------------------------------------------------------------
// Slice 1: Round cap per branch (2 failed verdicts -> rounds_exhausted)

test("Given two failed verdicts across different commits on a branch and no newer decider ruling, Then a third pass is refused with rounds_exhausted while failed/blocked are accepted, and a decider ruling resets the cap", async () => {
  const root = repo();
  const h1 = git(root, "rev-parse", "HEAD");

  // Round 1 fails on commit h1.
  const f1 = await runCli(root, [
    "ledger",
    "verdict",
    "failed",
    "--head",
    h1,
    "--how",
    "helper returns 0",
    "--tier",
    "light",
    "--json",
  ]);
  expect(f1.code, f1.stderr + f1.stdout).toBe(0);
  expect(f1.json().data).toMatchObject({ tier: "light", round: 1 });

  // Author fixes on commit h2; Round 2 also fails.
  const h2 = commitFile(
    root,
    "src/helper.ts",
    "export const helper = (n: number) => n - 1;\n",
    "fix 1",
  );
  const f2 = await runCli(root, [
    "ledger",
    "verdict",
    "failed",
    "--head",
    h2,
    "--how",
    "still wrong",
    "--tier",
    "light",
    "--json",
  ]);
  expect(f2.code, f2.stderr + f2.stdout).toBe(0);
  expect(f2.json().data).toMatchObject({ tier: "light", round: 2 });

  // Author commits h3; Round 3 pass is refused with rounds_exhausted (counted per branch, NOT per commit!).
  const h3 = commitFile(
    root,
    "src/helper.ts",
    "export const helper = (n: number) => n + 1;\n",
    "fix 2",
  );
  const thirdPass = await runCli(root, [
    "ledger",
    "verdict",
    "verified",
    "--head",
    h3,
    "--how",
    "looks good now",
    "--json",
  ]);
  expect(thirdPass.code).toBe(3);
  expect(thirdPass.json().error).toContain("rounds_exhausted");
  // Who records it, with whose words, and how.
  const ruling =
    'the lead records the decider\'s words: workit ledger decision "<what>" --by decider --why "<why>" --branch feature/x';
  expect(thirdPass.json().unblock).toContain(ruling);

  const thirdTests = await runCli(root, [
    "ledger",
    "verdict",
    "tests-verified",
    "--head",
    h3,
    "--how",
    "tests pass",
    "--json",
  ]);
  expect(thirdTests.code).toBe(3);
  expect(thirdTests.json().error).toContain("rounds_exhausted");

  // `failed` and `blocked` are ALWAYS accepted even after rounds_exhausted.
  const blocked = await runCli(root, [
    "ledger",
    "verdict",
    "blocked",
    "--escalate",
    "--how",
    "needs decider",
    "--json",
  ]);
  expect(blocked.code, blocked.stderr + blocked.stdout).toBe(0);
  expect(blocked.json().data.escalate).toBe(true);

  const extraFailed = await runCli(root, [
    "ledger",
    "verdict",
    "failed",
    "--how",
    "still broken",
    "--json",
  ]);
  expect(extraFailed.code, extraFailed.stderr + extraFailed.stdout).toBe(0);

  // `workit review plan` also reports rounds_exhausted and judge spawn guard denies spawning a judge.
  const plan = await runCli(root, ["review", "plan", "--json"]);
  expect(plan.code, plan.stderr + plan.stdout).toBe(0);
  expect(plan.json().data).toMatchObject({
    refuse: "rounds_exhausted",
    spawn: null,
  });
  expect((await runCli(root, ["review", "plan"])).stdout).toContain(ruling);
  const spawn = agentModelDecision(root, { subagent_type: "workit:verifier", prompt: "verify" });
  expect(spawn.kind).toBe("deny");
  if (spawn.kind === "deny") expect(spawn.reason).toContain("rounds_exhausted");

  // A newer decider ruling resets the round cap.
  const decider = await runCli(
    root,
    [
      "ledger",
      "decision",
      "Proceed with fix 2 after checking invariants",
      "--by",
      "decider",
      "--why",
      "edge case resolved",
      "--json",
    ],
    "decider-session-1",
  );
  expect(decider.code, decider.stderr + decider.stdout).toBe(0);

  const afterRuling = await runCli(root, [
    "ledger",
    "verdict",
    "verified",
    "--head",
    h3,
    "--how",
    "verified after decider ruling",
    "--json",
  ]);
  expect(afterRuling.code, afterRuling.stderr + afterRuling.stdout).toBe(0);
  expect(afterRuling.json().data.round).toBe(1);
});

// ---------------------------------------------------------------------------
// Slice 1: Red CI refuses verified & tests-verified (ci_red)

test("Given red CI on the head, Then verified and tests-verified are refused with ci_red while failed and blocked are accepted, and review plan & spawn guard report ci_red", async () => {
  const root = repo();
  const head = git(root, "rev-parse", "HEAD");
  // Record a CLI-observed failing pr.status on this head.
  appendObserved(root, {
    type: "pr.status",
    actor: { host: "cli", session: "s-lead", agentId: null },
    branch: "feature/x",
    head,
    pr: 42,
    checks: "failing",
  });
  ledgerDeps.headCi = () => ({ green: false, state: "failing", pr: 42 });

  const v1 = await runCli(root, [
    "ledger",
    "verdict",
    "verified",
    "--head",
    head,
    "--how",
    "ran locally",
    "--json",
  ]);
  expect(v1.code).toBe(3);
  expect(v1.json().error).toContain("ci_red");

  const v2 = await runCli(root, [
    "ledger",
    "verdict",
    "tests-verified",
    "--head",
    head,
    "--how",
    "unit tests pass",
    "--json",
  ]);
  expect(v2.code).toBe(3);
  expect(v2.json().error).toContain("ci_red");

  // failed and blocked still record cleanly on red CI.
  const f = await runCli(root, [
    "ledger",
    "verdict",
    "failed",
    "--how",
    "CI red on lint",
    "--json",
  ]);
  expect(f.code, f.stderr + f.stdout).toBe(0);

  // review plan reports ci_red.
  const plan = await runCli(root, ["review", "plan", "--json"]);
  expect(plan.code, plan.stderr + plan.stdout).toBe(0);
  expect(plan.json().data).toMatchObject({ refuse: "ci_red", spawn: null });

  // Judge spawn guard denies spawning verifier while CI is red.
  const spawn = agentModelDecision(root, { subagent_type: "workit:reviewer", prompt: "review" });
  expect(spawn.kind).toBe("deny");
  if (spawn.kind === "deny") expect(spawn.reason).toContain("ci_red");

  // Once live CI turns green, verified succeeds!
  ledgerDeps.headCi = () => ({ green: true, state: "passing", pr: 42 });
  const okVerdict = await runCli(root, [
    "ledger",
    "verdict",
    "verified",
    "--head",
    head,
    "--how",
    "CI green now",
    "--json",
  ]);
  expect(okVerdict.code, okVerdict.stderr + okVerdict.stdout).toBe(0);
});

// ---------------------------------------------------------------------------
// Slice 2: --escalate validation + workit stats failures by tier

test("Given --escalate on a non-blocked verdict, Then it is refused; given blocked --escalate, Then review plan steps one tier up", async () => {
  const root = repo();
  const head = git(root, "rev-parse", "HEAD");
  const bad = await runCli(root, [
    "ledger",
    "verdict",
    "verified",
    "--head",
    head,
    "--escalate",
    "--how",
    "nope",
    "--json",
  ]);
  expect(bad.code).toBe(2);
  expect(bad.json().error).toContain("--escalate goes with blocked");

  // Initial plan on focused diff is light.
  const before = await runCli(root, ["review", "plan", "--json"]);
  expect(before.json().data.tier).toBe("light");

  // Judge records blocked --escalate -> next plan rises to standard.
  const esc = await runCli(root, [
    "ledger",
    "verdict",
    "blocked",
    "--tier",
    "light",
    "--escalate",
    "--how",
    "need deeper probe",
    "--json",
  ]);
  expect(esc.code, esc.stderr + esc.stdout).toBe(0);
  const after = await runCli(root, ["review", "plan", "--json"]);
  expect(after.json().data.tier).toBe("standard");
});

test("Given verdicts across light, standard and hard tiers in a repo ledger, When computeStats runs, Then failures by tier are reported accurately", async () => {
  const root = repo();
  const head = git(root, "rev-parse", "HEAD");
  // Record independent verdicts at different tiers.
  const verdicts = [
    { result: "failed", tier: "light", how: "f1" },
    { result: "verified", tier: "light", how: "ok1" },
    { result: "failed", tier: "hard", how: "f2" },
    { result: "blocked", tier: "standard", how: "b1" },
  ];
  // Use a decider ruling between failures if needed; here only 2 failed verdicts total so all succeed!
  for (const [idx, item] of verdicts.entries()) {
    const res = await runCli(
      root,
      [
        "ledger",
        "verdict",
        item.result,
        ...(item.result === "verified" ? ["--head", head] : []),
        "--tier",
        item.tier,
        "--how",
        item.how,
        "--json",
      ],
      `judge-${idx}`,
    );
    expect(res.code, res.stderr + res.stdout).toBe(0);
  }
  const now = Date.now();
  const session: SessionSummary = {
    host: "claude-code",
    id: "s-1",
    lead: null,
    subagent: false,
    startedMs: now - 10_000,
    updatedMs: now - 1000,
    model: "claude-sonnet-4",
    cwd: root,
    branch: "feature/x",
    tokens: { input: 100, output: 10, reasoning: null, cacheRead: 0, cacheWrite: 0, total: 110 },
    costMicro: null,
    toolCalls: 1,
    workitCalls: 1,
    hookDenials: 0,
    refusals: 0,
    handoffs: 0,
    refusalCodes: {},
  };
  const stats = computeStats([session], { sinceMs: now - 86_400_000, untilMs: now + 60_000 });
  expect(stats.verdicts).toEqual({
    total: 4,
    failed: 2,
    blocked: 1,
    byTier: [
      { tier: "light", total: 2, failed: 1, blocked: 0, failRate: 0.5 },
      { tier: "standard", total: 1, failed: 0, blocked: 1, failRate: 0 },
      { tier: "hard", total: 1, failed: 1, blocked: 0, failRate: 1 },
    ],
  });
});

// ---------------------------------------------------------------------------
// Slice 4: `workit review plan` delta recheck with open task findings

test("Given a failed verdict and an open finding followed by a fix commit touching one file, When `workit review plan` runs, Then the ticket names only the changed file, direct caller and open finding", async () => {
  const root = repo();
  const failedHead = git(root, "rev-parse", "HEAD");

  // Record an open finding on the branch task.
  expect((await runCli(root, ["task", "start", "feature x work", "--json"], "lead-1")).code).toBe(
    0,
  );
  const recordedFinding = await runCli(
    root,
    [
      "finding",
      "record",
      "--payload",
      JSON.stringify({
        claim: "helper multiplies by zero instead of adding one",
        consequence: "caller always returns 0",
        scope: { description: "src/helper.ts", paths: ["src/helper.ts"], exclusions: [] },
        refs: ["src/helper.ts:1"],
      }),
      "--json",
    ],
    "judge-1",
  );
  expect(recordedFinding.code, recordedFinding.stderr + recordedFinding.stdout).toBe(0);

  // Record the round 1 failed verdict.
  expect(
    (
      await runCli(root, [
        "ledger",
        "verdict",
        "failed",
        "--head",
        failedHead,
        "--tier",
        "standard",
        "--how",
        "helper returns 0",
        "--json",
      ])
    ).code,
  ).toBe(0);

  // Fix only src/helper.ts.
  const fixHead = commitFile(
    root,
    "src/helper.ts",
    "export const helper = (n: number) => n + 1;\n",
    "fix helper",
  );

  const plan = await runCli(root, ["review", "plan", "--json"]);
  expect(plan.code, plan.stderr + plan.stdout).toBe(0);
  const data = plan.json().data;
  expect(data).toMatchObject({
    branch: "feature/x",
    head: fixHead,
    tier: "standard",
    round: 2,
    maxRounds: 2,
    scope: {
      kind: "delta",
      since: failedHead,
      files: ["src/helper.ts"],
      callers: ["src/caller.ts"],
    },
  });
  expect(data.scope.files).not.toContain("src/a.ts");
  expect(data.scope.findings).toEqual([
    expect.objectContaining({
      claim: "helper multiplies by zero instead of adding one",
      source: "finding",
    }),
  ]);
  expect(data.spawn).toContain("workit:verifier");
  expect(data.spawn).toContain("--tier standard");

  // Human output includes delta files and earlier findings.
  const human = await runCli(root, ["review", "plan"]);
  expect(human.code).toBe(0);
  expect(human.stdout).toContain("delta files: src/helper.ts");
  expect(human.stdout).toContain("direct callers: src/caller.ts");
  expect(human.stdout).toContain("helper multiplies by zero instead of adding one");
  // Sanity: ledger holds the failed verdict row with tier & round.
  const ledger = readLedger(root, { integrity: true });
  expect(ledger.ok).toBe(true);
});

// ---------------------------------------------------------------------------
// Slice 3: Implementer tier floor on risk-path fanout slices

test("Given a fanout slice with tier mundane whose scope touches a risk path, When `workit fanout brief` runs, Then the brief raises TIER to hard", async () => {
  const root = repo();
  const planFile = path.join(path.dirname(root), `${path.basename(root)}-risk-plan.json`);
  roots.push(planFile);
  writeFileSync(
    planFile,
    JSON.stringify({
      name: "auth-floor",
      trunk: "main",
      slices: [
        {
          id: "login",
          branch: "feature/login",
          tier: "mundane",
          reason: "parallel",
          scope: ["src/auth/**"],
          goal: "tighten login check",
          acceptance: ["Given invalid token, When verified, Then rejected"],
          verify: ["workit check test"],
          forbidden: ["no edits outside SCOPE"],
        },
      ],
    }),
  );
  const planned = await runCli(root, ["fanout", "plan", planFile, "--json"], "lead-1");
  expect(planned.code, planned.stderr + planned.stdout).toBe(0);
  const brief = await runCli(
    root,
    ["fanout", "brief", "login", "--name", "auth-floor", "--json"],
    "lead-1",
  );
  expect(brief.code, brief.stderr + brief.stdout).toBe(0);
  expect(brief.json().data.tier).toBe("hard");
  expect(brief.json().data.text).toContain("TIER: hard");
});

// ---------------------------------------------------------------------------
// Regression tests for independent review findings (#1261)

test("Given configured checks, When fanout brief renders for open directory glob vs explicit docs/png scope, Then open globs keep configured checks and explicit docs/png scope exempts them", async () => {
  const root = repo();
  write(
    root,
    ".workit/checks.json",
    JSON.stringify({ checks: { test: "bun test", lint: "bun run lint" } }),
  );
  write(root, "docs/guide.md", "# guide\n");
  write(root, "docs/img.png", "png");
  git(root, "checkout", "-q", "main");
  write(
    root,
    ".workit/checks.json",
    JSON.stringify({ checks: { test: "bun test", lint: "bun run lint" } }),
  );
  write(root, "src/app/index.ts", "export const ok = true;\n");
  write(root, "docs/guide.md", "# guide\n");
  write(root, "docs/img.png", "png");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "add checks and docs");

  const planFile = path.join(path.dirname(root), `${path.basename(root)}-checks-plan.json`);
  roots.push(planFile);
  writeFileSync(
    planFile,
    JSON.stringify({
      name: "checks-scope",
      trunk: "main",
      slices: [
        {
          id: "code-glob",
          branch: "feature/code-glob",
          tier: "standard",
          reason: "parallel",
          scope: ["src/app/**"],
          goal: "update app",
          acceptance: ["Given app, When run, Then ok"],
          verify: ["workit check test"],
          forbidden: ["no edits outside SCOPE"],
        },
        {
          id: "docs-only",
          branch: "feature/docs-only",
          tier: "mundane",
          reason: "parallel",
          scope: ["docs/**/*.md", "docs/img.png"],
          goal: "update docs",
          acceptance: ["Given docs, When read, Then clear"],
          verify: ["read docs/guide.md"],
          forbidden: ["no edits outside SCOPE"],
        },
      ],
    }),
  );
  const planned = await runCli(root, ["fanout", "plan", planFile, "--json"], "lead-1");
  expect(planned.code, planned.stderr + planned.stdout).toBe(0);

  // Open directory glob `src/app/**` MUST keep missing configured checks (`workit check lint`).
  const codeBrief = await runCli(
    root,
    ["fanout", "brief", "code-glob", "--name", "checks-scope", "--json"],
    "lead-1",
  );
  expect(codeBrief.code, codeBrief.stderr + codeBrief.stdout).toBe(0);
  expect(codeBrief.json().data.text).toContain("workit check lint");

  // Explicit docs/png scope exempts unrelated configured checks.
  const docsBrief = await runCli(
    root,
    ["fanout", "brief", "docs-only", "--name", "checks-scope", "--json"],
    "lead-1",
  );
  expect(docsBrief.code, docsBrief.stderr + docsBrief.stdout).toBe(0);
  expect(docsBrief.json().data.text).not.toContain("workit check lint");
  expect(docsBrief.json().data.text).not.toContain("workit check test");
});

test("Given a non-existent --branch, When `workit review plan` runs, Then it returns not_found instead of falling back to HEAD", async () => {
  const root = repo();
  const missing = await runCli(root, ["review", "plan", "--branch", "does-not-exist", "--json"]);
  expect(missing.code).toBe(1);
  expect(missing.json()).toMatchObject({ ok: false, code: "not_found" });
});

test("Given a lead on main spawning a verifier with WORKTREE pointing at a red-CI worktree, or with CLAUDE_CODE_SUBAGENT_MODEL_FORCE set, Then judgeSpawnGuard still denies with ci_red", () => {
  const root = repo();
  const wt = path.join(path.dirname(root), `${path.basename(root)}-wt`);
  roots.push(wt);
  git(root, "checkout", "-q", "main");
  git(root, "worktree", "add", "-q", wt, "feature/x");
  const featureHead = git(wt, "rev-parse", "HEAD");
  appendObserved(wt, {
    type: "pr.status",
    actor: { host: "cli", session: "s-lead", agentId: null },
    branch: "feature/x",
    head: featureHead,
    pr: 99,
    checks: "failing",
  });

  // Lead cwd is `root` (on main), prompt names `WORKTREE: <wt>` (on red-CI feature/x).
  const byWorktree = agentModelDecision(root, {
    subagent_type: "workit:verifier",
    prompt: `WORKTREE: ${wt}\nVerify feature/x`,
  });
  expect(byWorktree.kind).toBe("deny");
  if (byWorktree.kind === "deny") expect(byWorktree.reason).toContain("ci_red");

  // Even when CLAUDE_CODE_SUBAGENT_MODEL_FORCE is set, ci_red refusal still fires.
  const forced = agentModelDecision(
    wt,
    { subagent_type: "workit:verifier", prompt: "verify" },
    {
      env: {
        ...process.env,
        PATH: process.env.PATH ?? "",
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "sonnet",
      },
    },
  );
  expect(forced.kind).toBe("deny");
  if (forced.kind === "deny") expect(forced.reason).toContain("ci_red");
});

test("Given a blocked --escalate verdict at light, When the next verdict omits --tier, Then auto-tagging records the escalated tier standard", async () => {
  const root = repo();
  const head = git(root, "rev-parse", "HEAD");
  expect(
    (
      await runCli(root, [
        "ledger",
        "verdict",
        "blocked",
        "--tier",
        "light",
        "--escalate",
        "--how",
        "need standard tier",
        "--json",
      ])
    ).code,
  ).toBe(0);

  const next = await runCli(
    root,
    ["ledger", "verdict", "verified", "--head", head, "--how", "verified at standard", "--json"],
    "judge-session-2",
  );
  expect(next.code, next.stderr + next.stdout).toBe(0);
  expect(next.json().data.tier).toBe("standard");
});

// ---------------------------------------------------------------------------
// #1515: which model judged

test("Given a judge on OpenCode, When it records a verdict, Then the row holds the model, effort and role that the host names, with the tier", async () => {
  const root = repo();
  const data = mkdtempSync(path.join(os.tmpdir(), "wk-review-cli-oc-"));
  roots.push(data);
  const db = new Database(path.join(data, "opencode.db"));
  db.run("CREATE TABLE session_v2 (id text PRIMARY KEY, agent text, model text)");
  db.run(
    `INSERT INTO session_v2 VALUES ('ses_judge', 'workit-reviewer', '{"id":"opus","providerID":"claude-agent","variant":"medium"}')`,
  );
  db.close();
  const verdict = ["ledger", "verdict", "failed", "--how", "read it", "--head"];
  const recorded = await runCli(
    root,
    [...verdict, git(root, "rev-parse", "HEAD"), "--json"],
    "ses_lead:ses_judge",
    {
      WORKIT_HOST: "opencode",
      OPENCODE_SESSION_ID: "ses_judge",
      WORKIT_OPENCODE_DATA_DIR: data,
    },
  );
  expect(recorded.code, recorded.stderr + recorded.stdout).toBe(0);
  expect(recorded.json().data).toMatchObject({
    role: "reviewer",
    model: "claude-agent/opus",
    effort: "medium",
    tier: "light",
  });
});

test("Given a host that does not say the judge's model, When it records a verdict, Then the row has none, and a judge cannot name one itself", async () => {
  const none = mkdtempSync(path.join(os.tmpdir(), "wk-review-cli-none-"));
  roots.push(none);
  const project = path.join(none, "-app");
  mkdirSync(project);
  // The lead's own transcript: an unstamped call may be any of its subagents.
  writeFileSync(
    path.join(project, "lead-1.jsonl"),
    `${JSON.stringify({ type: "assistant", effort: "high", message: { model: "claude-opus-5-6" } })}\n`,
  );
  const hosts: Array<Record<string, string>> = [
    {
      WORKIT_HOST: "claude_code",
      CLAUDE_CODE_SESSION_ID: "lead-1",
      WORKIT_CLAUDE_PROJECTS_DIR: none,
    },
    { WORKIT_HOST: "antigravity_cli", ANTIGRAVITY_CONVERSATION_ID: "lead-1" },
  ];
  for (const hosted of hosts) {
    const root = repo();
    const head = git(root, "rev-parse", "HEAD");
    const argv = ["ledger", "verdict", "failed", "--how", "read it", "--head", head];
    const recorded = await runCli(root, [...argv, "--json"], "lead-1", hosted);
    expect(recorded.code, recorded.stderr + recorded.stdout).toBe(0);
    expect(recorded.json().data.actor.host).toBe(hosted.WORKIT_HOST);
    expect(recorded.json().data).not.toHaveProperty("model");
    const named = await runCli(root, [...argv, "--model", "mine"], "lead-1", hosted);
    expect(named.code).toBe(2);
    expect(named.stderr).toContain("unknown option --model");
  }
});
