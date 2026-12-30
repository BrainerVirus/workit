// `workit stats` (#1047 step 0, docs/specs/stats.md): Claude Code transcripts
// written per test into a temp projects dir, a fixture clone whose ledger is
// test/fixtures/stats/ledger.jsonl, and the metrics checked against values
// computed by hand in the comments.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { HANDOFF_SPOOL_DIR } from "@/packages/workit-core/src/hooks/handoff-spool";
import { CODE_IDS, REASON_IDS } from "@/packages/workit-core/src/store/events/enums";
import { openEventsStore } from "@/packages/workit-core/src/store/events/store";
import { createStopControl } from "@/packages/workit-opencode/src/v2/stop";

const LEDGER = path.resolve(import.meta.dir, "../fixtures/stats/ledger.jsonl");
const WINDOW = ["--since", "2026-11-02", "--until", "2026-11-08"];

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };
type Call = { command?: string; tool?: string; result?: string };
type Spec = {
  id: string;
  cwd: string;
  at: string;
  model: string;
  usage: Usage;
  text?: string;
  calls?: Call[];
  entrypoint?: string;
};

/** One Claude Code transcript: a prompt, one assistant message, its tool results. */
const transcript = (spec: Spec): string => {
  const base = {
    sessionId: spec.id,
    cwd: spec.cwd,
    timestamp: spec.at,
    ...(spec.entrypoint ? { entrypoint: spec.entrypoint } : {}),
  };
  const calls = spec.calls ?? [];
  const content = [
    ...(spec.text ? [{ type: "text", text: spec.text }] : []),
    ...calls.map((call, i) => ({
      type: "tool_use",
      id: `toolu_${spec.id}_${i}`,
      name: call.tool ?? "Bash",
      input: call.command ? { command: call.command } : { file_path: "/x" },
    })),
  ];
  const results = calls.flatMap((call, i) =>
    call.result
      ? [
          {
            type: "tool_result",
            tool_use_id: `toolu_${spec.id}_${i}`,
            content: call.result,
            is_error: true,
          },
        ]
      : [],
  );
  const lines: object[] = [
    { ...base, type: "user", message: { role: "user", content: "go" } },
    {
      ...base,
      type: "assistant",
      message: {
        id: `msg_${spec.id}`,
        role: "assistant",
        model: spec.model,
        content,
        usage: {
          input_tokens: spec.usage.input,
          output_tokens: spec.usage.output,
          cache_read_input_tokens: spec.usage.cacheRead,
          cache_creation_input_tokens: spec.usage.cacheWrite,
        },
      },
    },
    ...(results.length
      ? [{ ...base, type: "user", message: { role: "user", content: results } }]
      : []),
  ];
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
};

const DENIAL =
  "PreToolUse:Bash hook error: workit scratch confinement: writes outside the worktree";

/**
 * A clone (`clone/.git/workit/ledger/ledger.jsonl` = the fixture), a linked
 * worktree of it (`wt/.git` file -> `clone/.git/worktrees/wt`, commondir `../..`),
 * and the transcripts:
 *   A lead, opus, clone, 11-03: 1 hand-off; 2 calls (1 workit, refused grant_required; 1 hook denial)
 *     tokens 100 in, 10 out, 1000 cache read, 40 cache write: weighted 100+50+100+50 = 300, raw 1150
 *   S subagent of A, sonnet, clone, 11-03: 3 calls (2 workit, 1 hook denial); 10 in, 2 out: weighted 20, raw 12
 *   B lead, opus, clone, 11-05: 1 hand-off; 2 calls (1 workit, 1 Read); 200 in, 20 out: weighted 300, raw 220
 *   C lead, sonnet, worktree, 11-07: 1 call (workit, refused branch_policy_denied);
 *     50 in, 10 out, 500 cache read: weighted 50+50+50 = 150, raw 560
 *   D lead, opus, clone, 10-20 (outside): 1 hand-off, 1 hook denial, 10,000 in
 */
const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-stats-"));
  dirs.push(root);
  const clone = path.join(root, "clone");
  const ledgerDir = path.join(clone, ".git", "workit", "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  cpSync(LEDGER, path.join(ledgerDir, "ledger.jsonl"));
  const gitdir = path.join(clone, ".git", "worktrees", "wt");
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(path.join(gitdir, "commondir"), "../..\n");
  const worktree = path.join(root, "wt");
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  writeFileSync(path.join(worktree, ".git"), `gitdir: ${gitdir}\n`);

  const projects = path.join(root, "projects");
  const project = path.join(projects, "-proj");
  mkdirSync(path.join(project, "lead-a", "subagents"), { recursive: true });
  const write = (file: string, spec: Spec) =>
    writeFileSync(path.join(project, file), transcript(spec));
  const opus = "claude-opus-5-5";
  const sonnet = "claude-sonnet-5-5";
  write("lead-a.jsonl", {
    id: "lead-a",
    cwd: clone,
    at: "2026-11-03T10:00:00.000Z",
    model: opus,
    usage: { input: 100, output: 10, cacheRead: 1000, cacheWrite: 40 },
    text: "Please run `workit grant set personal merge=true` in your own terminal.",
    calls: [
      { command: "workit pr merge 10", result: "workit: blocked: grant_required: needs a grant" },
      { command: "echo hi > /tmp/x", result: DENIAL },
    ],
  });
  write(path.join("lead-a", "subagents", "agent-s.jsonl"), {
    id: "agent-s",
    cwd: clone,
    at: "2026-11-03T11:00:00.000Z",
    model: sonnet,
    usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
    calls: [
      { command: "workit check lint", result: DENIAL },
      { command: "workit check test" },
      { command: "echo done" },
    ],
  });
  write("lead-b.jsonl", {
    id: "lead-b",
    cwd: path.join(clone, "src"),
    at: "2026-11-05T09:00:00.000Z",
    model: opus,
    usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0 },
    text: "You'll need to run this yourself.",
    calls: [{ command: "workit pr status" }, { tool: "Read" }],
  });
  write("lead-c.jsonl", {
    id: "lead-c",
    cwd: path.join(worktree, "src"),
    at: "2026-11-07T09:00:00.000Z",
    model: sonnet,
    usage: { input: 50, output: 10, cacheRead: 500, cacheWrite: 0 },
    calls: [
      { command: "workit git commit -m x", result: "workit: blocked: branch_policy_denied: main" },
    ],
  });
  write("lead-d.jsonl", {
    id: "lead-d",
    cwd: clone,
    at: "2026-10-20T09:00:00.000Z",
    model: opus,
    usage: { input: 10_000, output: 0, cacheRead: 0, cacheWrite: 0 },
    text: "Please run this in your terminal.",
    calls: [{ command: "echo x > /tmp/y", result: DENIAL }],
  });
  const env = {
    ...process.env,
    WORKIT_STATE_DIR: path.join(root, "state"),
    WORKIT_CLAUDE_PROJECTS_DIR: projects,
    WORKIT_CODEX_DIR: path.join(root, "no-codex"),
    WORKIT_OPENCODE_DATA_DIR: path.join(root, "no-opencode"),
  };
  return { root, clone, env, project, write, opus };
};

const cli = async (root: string, env: NodeJS.ProcessEnv, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd: root,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

const statsJson = async (root: string, env: NodeJS.ProcessEnv) => {
  const run = await cli(root, env, ["stats", ...WINDOW, "--json"]);
  expect(run.stderr).toBe("");
  expect(run.code).toBe(0);
  return JSON.parse(run.stdout) as { ok: boolean; data: Record<string, unknown> };
};

test("Given 3 lead sessions with 2 hand-offs in a 1-week window, 1 outside, and a clone whose ledger has 2 pr.merged and 4 check rows in it, When `workit stats --since --until --json` runs, Then every metric equals the hand-computed value", async () => {
  const { root, env } = setup();
  const { data } = await statsJson(root, env);
  expect(data.window).toEqual({
    since: "2026-11-02T00:00:00.000Z",
    until: "2026-11-09T00:00:00.000Z",
    days: 7,
  });
  expect(data.sessions).toEqual({ lead: 3, subagent: 1 });
  // A 1 + B 1 + C 0 over 1 week; D is outside the window.
  expect(data.handoffs).toMatchObject({ perWeek: 2, total: 2, n: 3 });
  expect(data.hookDenials).toEqual({
    // A's 1 denial over A 2 + B 2 + C 1 = 5 tool calls; S's 1 over 3.
    lead: { per1k: 200, denials: 1, toolCalls: 5, n: 3 },
    subagent: { per1k: 333.33, denials: 1, toolCalls: 3, n: 1 },
  });
  // sonnet: C 1 refusal + S 0 over 1 + 2 workit calls; opus: A 1 + B 0 over 1 + 1.
  expect(data.refusalRate).toEqual([
    { model: "claude-sonnet-5-5", rate: 0.333, refusals: 1, workitCalls: 3, n: 2 },
    { model: "claude-opus-5-5", rate: 0.5, refusals: 1, workitCalls: 2, n: 2 },
  ]);
  // Weighted 300 + 20 + 300 + 150 = 770 and raw 1150 + 12 + 220 + 560 = 1942 over PRs 10 and 11.
  expect(data.tokens).toEqual({
    prs: 2,
    siblingPrs: 0,
    weightedPerPr: 385,
    rawPerPr: 971,
    costMicroPerPr: null,
    costSessions: 0,
    coverage: { reposWithLedger: 1, reposWithoutLedger: 0, sessionsCounted: 4, sessionsLeftOut: 0 },
    repos: [{ repo: `${path.basename(root)}/clone`, sessions: 4, prs: 2, weightedPerPr: 385 }],
    // Opus A 300 + B 300, sonnet S 20 + C 150; the subagent S spent 20 of 770.
    byModel: [
      { model: "claude-opus-5-5", weighted: 600, share: 0.779 },
      { model: "claude-sonnet-5-5", weighted: 170, share: 0.221 },
    ],
    subagentShare: 0.026,
  });
  // In-window durations 4000, 1000, 30000, 2000 (one row has none): nearest rank.
  // Hours: typecheck 30 s, test 6 s, lint 1 s; the fixture rows carry no tree, so none repeat.
  expect(data.checks).toEqual({
    p50Ms: 2000,
    p95Ms: 30000,
    n: 4,
    hours: 0.01,
    byName: [
      { name: "typecheck", runs: 1, hours: 0.008 },
      { name: "test", runs: 2, hours: 0.002 },
      { name: "lint", runs: 1, hours: 0 },
    ],
    repeatGreenShare: 0,
  });
  const human = await cli(root, env, ["stats", ...WINDOW]);
  expect(human.stdout).toContain(
    "tokens by model (weighted): claude-opus-5-5 77.9%, claude-sonnet-5-5 22.1%; subagents 2.6%",
  );
  expect(human.stdout).toContain(
    "check time: 0.01 h (typecheck 0.008 h, test 0.002 h, lint 0 h); 0.0% re-ran a tree+argv that had passed",
  );
});

test("Given sessions whose cwd has no Workit ledger, When stats runs, Then their tokens stay out of the per-PR figure and the coverage line counts them", async () => {
  const { root, env, write, opus } = setup();
  const bare = path.join(root, "no-ledger");
  mkdirSync(path.join(bare, ".git"), { recursive: true });
  const plain = path.join(root, "plain");
  mkdirSync(plain);
  const big = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  write("lead-e.jsonl", {
    id: "lead-e",
    cwd: bare,
    at: "2026-11-04T09:00:00.000Z",
    model: opus,
    usage: big,
  });
  write("lead-f.jsonl", {
    id: "lead-f",
    cwd: plain,
    at: "2026-11-04T10:00:00.000Z",
    model: opus,
    usage: big,
  });
  const tokens = (await statsJson(root, env)).data.tokens as Record<string, unknown>;
  expect(tokens).toMatchObject({ prs: 2, weightedPerPr: 385, rawPerPr: 971 });
  expect(tokens.coverage).toEqual({
    reposWithLedger: 1,
    reposWithoutLedger: 1,
    sessionsCounted: 4,
    sessionsLeftOut: 2,
  });

  const human = await cli(root, env, ["stats", ...WINDOW]);
  expect(human.code).toBe(0);
  expect(human.stdout).toContain(
    "coverage: 4 sessions in 1 repos with a Workit ledger; left out 2 sessions (1 repos without a ledger",
  );
  expect(human.stdout).toContain("hand-offs per week: 2 (2 over n 5 lead sessions");
});

test("Given one OpenCode subagent session and its Claude Code transcript copy, and a PR merged in the repo beside the clone, When stats runs, Then the session counts once, under OpenCode, and the PR counts once", async () => {
  const { root, clone, env, write, opus } = setup();
  const ms = Date.parse("2026-11-04T09:00:00.000Z");
  const opencode = path.join(root, "opencode");
  mkdirSync(opencode);
  const db = new Database(path.join(opencode, "opencode.db"));
  try {
    const sql = readFileSync(
      path.resolve(import.meta.dir, "../fixtures/index-db/opencode.sql"),
      "utf8",
    );
    db.exec(sql.slice(0, sql.indexOf("INSERT INTO `session_v2`")));
    const insert = db.query(
      `INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, tokens_input, model,
         time_created, time_updated) VALUES (?, 'p', ?, 's', ?, ?, '{"id":"opus"}', ?, ?)`,
    );
    insert.run("ses_lead", null, clone, 0, ms, ms);
    insert.run("ses_child", "ses_lead", clone, 1000, ms, ms);
  } finally {
    db.close();
  }
  write("twin.jsonl", {
    id: "twin",
    cwd: clone,
    at: "2026-11-04T09:00:00.000Z",
    model: opus,
    usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 },
    entrypoint: "opencode",
  });
  const sibling = path.join(root, "clone-e2e", ".git", "workit", "ledger");
  mkdirSync(sibling, { recursive: true });
  const merged = { at: "2026-11-04T10:00:00.000Z", type: "pr.merged", pr: 10, mergeSha: "e2e" };
  writeFileSync(path.join(sibling, "ledger.jsonl"), `${JSON.stringify(merged)}\n`.repeat(2));

  const { data } = await statsJson(root, { ...env, WORKIT_OPENCODE_DATA_DIR: opencode });
  // setup()'s 3 leads and 1 subagent, plus OpenCode's own lead and child.
  expect(data.sessions).toEqual({ lead: 4, subagent: 2 });
  // Weighted 770 + 1000 once, over PRs 10 and 11 of the clone and 10 of its sibling.
  expect(data.tokens).toMatchObject({ prs: 3, siblingPrs: 1, weightedPerPr: 590 });
});

test("Given an OpenCode hand-off fixture where one lead hands a command to the user (delivered twice across plugin instances), another lead writes an ordinary reply, and a subagent hands off a command, When `workit stats` runs, Then only the lead hand-off counts once alongside Claude Code and both leads enter the denominator", async () => {
  const { root, clone, env, write, opus } = setup();
  const t1 = Date.parse("2026-11-04T10:00:00.000Z");
  const t2 = Date.parse("2026-11-05T10:00:00.000Z");
  const tOld = Date.parse("2026-10-20T10:00:00.000Z");

  // OpenCode opencode.db fixture: two in-window leads, one subagent, one pre-window lead.
  const opencode = path.join(root, "opencode-handoffs");
  mkdirSync(opencode);
  const db = new Database(path.join(opencode, "opencode.db"));
  try {
    const sql = readFileSync(
      path.resolve(import.meta.dir, "../fixtures/index-db/opencode.sql"),
      "utf8",
    );
    db.exec(sql.slice(0, sql.indexOf("INSERT INTO `session_v2`")));
    const insert = db.query(
      `INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, tokens_input, model,
         time_created, time_updated) VALUES (?, 'p', ?, 's', ?, ?, '{"id":"opus"}', ?, ?)`,
    );
    insert.run("ses_oc_handoff", null, clone, 100, t1, t2);
    insert.run("ses_oc_clean", null, clone, 100, t2, t2);
    insert.run("ses_oc_child", "ses_oc_handoff", clone, 50, t1, t1);
    insert.run("ses_oc_old", null, clone, 100, tOld, tOld);
  } finally {
    db.close();
  }
  // OpenCode's Claude Code harness twin must still be skipped so it is never double-counted.
  write("twin-handoff.jsonl", {
    id: "twin-handoff",
    cwd: clone,
    at: "2026-11-04T10:00:00.000Z",
    model: opus,
    usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 },
    text: "Please run `workit grant set personal merge=true` in your own terminal.",
    entrypoint: "opencode",
  });

  // Drive OpenCode's real stop controller against the fixture sessions.
  const savedState = process.env.WORKIT_STATE_DIR;
  process.env.WORKIT_STATE_DIR = env.WORKIT_STATE_DIR;
  try {
    const histories: Record<string, unknown[]> = {
      ses_oc_handoff: [
        {
          id: "msg_oc_1",
          type: "assistant",
          time: { created: t1 - 500, completed: t1 },
          content: [
            { type: "reasoning", text: "I should tell them: please run this in your terminal." },
            { type: "text", text: "<workit-note>please run this yourself</workit-note>" },
            {
              type: "text",
              text: "Please run `workit grant set personal merge=true` in your own terminal.",
            },
          ],
        },
      ],
      ses_oc_clean: [
        {
          id: "msg_oc_clean_1",
          type: "assistant",
          time: { created: t2 - 500, completed: t2 },
          content: [{ type: "text", text: "All checks passed and the commit is ready." }],
        },
      ],
      ses_oc_child: [
        {
          id: "msg_oc_child_1",
          type: "assistant",
          time: { created: t1 - 500, completed: t1 },
          content: [{ type: "text", text: "Please run this command in your own terminal." }],
        },
      ],
    };
    const busyTimes: Record<string, number> = {
      ses_oc_handoff: t1 - 1000,
      ses_oc_clean: t2 - 1000,
      ses_oc_child: t1 - 1000,
    };
    const stop = createStopControl(clone, {
      getSession: async (sessionID) => ({
        id: sessionID,
        ...(sessionID === "ses_oc_child" ? { parentID: "ses_oc_handoff" } : {}),
        directory: clone,
        outcome: "succeeded",
        running: false,
        busy: busyTimes[sessionID],
      }),
      childRuns: async () => false,
      messages: async (sessionID) => histories[sessionID] ?? [],
      resume: async () => {},
    });
    const endEvent = (sessionID: string, seq: number, created: number) => ({
      type: "session.execution.succeeded",
      created,
      durable: { seq },
      data: { sessionID },
    });
    // Deliver run 1 twice (two plugin instances seeing the same event) — must count once.
    await stop.onEvent(endEvent("ses_oc_handoff", 1, t1));
    await stop.onEvent(endEvent("ses_oc_handoff", 1, t1));
    // Run 2 in the same session writes an ordinary reply — must not recount run 1.
    histories.ses_oc_handoff.push(
      { id: "msg_oc_u2", type: "user", time: { created: t2 - 2000 }, content: [] },
      {
        id: "msg_oc_2",
        type: "assistant",
        time: { created: t2 - 500, completed: t2 },
        content: [{ type: "text", text: "Done! Everything is green." }],
      },
    );
    busyTimes.ses_oc_handoff = t2 - 1000;
    await stop.onEvent(endEvent("ses_oc_handoff", 2, t2));
    await stop.onEvent(endEvent("ses_oc_clean", 3, t2));
    await stop.onEvent(endEvent("ses_oc_child", 4, t1));
  } finally {
    if (savedState === undefined) delete process.env.WORKIT_STATE_DIR;
    else process.env.WORKIT_STATE_DIR = savedState;
  }

  const runEnv = { ...env, WORKIT_OPENCODE_DATA_DIR: opencode };
  const jsonRun = await cli(root, runEnv, ["stats", ...WINDOW, "--json"]);
  expect(jsonRun.stderr).toBe("");
  expect(jsonRun.code).toBe(0);
  expect(Buffer.byteLength(jsonRun.stdout)).toBeLessThan(2000);
  const { data } = JSON.parse(jsonRun.stdout) as { data: Record<string, unknown> };
  // Claude Code: 2 hand-offs over 3 leads. OpenCode: 1 hand-off over 2 in-window leads (since 2026-11-04).
  expect(data.handoffs).toEqual({
    perWeek: 3,
    total: 3,
    n: 5,
    byHost: {
      "claude-code": { total: 2, n: 3 },
      opencode: { total: 1, n: 2, since: "2026-11-04" },
    },
    limit: "claude-code and opencode; codex not counted",
  });
  // Spool was drained into workit.db during stats.
  const spoolDir = path.join(env.WORKIT_STATE_DIR ?? "", HANDOFF_SPOOL_DIR);
  expect(readdirSync(spoolDir)).toEqual([]);

  const human = await cli(root, runEnv, ["stats", ...WINDOW]);
  expect(human.code).toBe(0);
  expect(human.stdout).toContain(
    "hand-offs per week: 3 (3 over n 5 lead sessions; Claude Code + OpenCode since 2026-11-04; Codex keeps no hand-off counter)",
  );
});

test("Given any window, When `workit stats --json` runs, Then stdout is one envelope under 2,000 bytes", async () => {
  const { root, env } = setup();
  for (const argv of [
    ["stats", "--json"],
    ["stats", ...WINDOW, "--json"],
  ]) {
    const run = await cli(root, env, argv);
    expect(run.code).toBe(0);
    expect(run.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(Buffer.byteLength(run.stdout)).toBeLessThan(2000);
    expect((JSON.parse(run.stdout) as { ok: boolean }).ok).toBe(true);
  }
});

test("Given workit.db holds 4 runs, 2 hook denials and 2 checks in the window and 1 run before it, When `workit stats --json` runs, Then its workit part counts them, and the envelope stays under 2,000 bytes", async () => {
  const { root, env } = setup();
  const at = (day: string) => Date.parse(`${day}T12:00:00.000Z`);
  const code = (name: string) => CODE_IDS.indexOf(name as (typeof CODE_IDS)[number]);
  const reason = (name: string) => REASON_IDS.indexOf(name as (typeof REASON_IDS)[number]);
  const store = openEventsStore({ env });
  try {
    store.write((db) => {
      const run = (day: string, codeName: string, reasonId: number, handoff: number) =>
        db.run(
          `INSERT INTO runs (at, verb, sub, code, reason, handoff, exit, duration_ms)
           VALUES ($at, 2, 0, $code, $reason, $handoff, 0, 10)`,
          { at: at(day), code: code(codeName), reason: reasonId, handoff },
        );
      run("2026-10-30", "ok", 0, 0);
      run("2026-11-03", "ok", 0, 0);
      run("2026-11-04", "ok", 0, 0);
      run("2026-11-05", "blocked", reason("grant_required"), 1);
      run("2026-11-06", "invalid_input", 0, 0);
      for (const host of [1, 2])
        db.run("INSERT INTO hook_denials (at, host, rule) VALUES ($at, $host, 0)", {
          at: at("2026-11-04"),
          host,
        });
      for (const [ms, cpu, rss] of [
        [1000, 500, 1024],
        [3000, 700, 2048],
      ])
        db.run(
          `INSERT INTO checks (run, at, name, exit, duration_ms, cpu_ms, max_rss_kb)
           VALUES (2, $at, 7, 0, $ms, $cpu, $rss)`,
          { at: at("2026-11-03"), ms, cpu, rss },
        );
    });
  } finally {
    store.close();
  }
  const run = await cli(root, env, ["stats", ...WINDOW, "--json"]);
  expect(run.code).toBe(0);
  expect(Buffer.byteLength(run.stdout)).toBeLessThan(2000);
  const { data } = JSON.parse(run.stdout) as { data: { workit: unknown } };
  // 4 runs in the 7-day window: 2 of them refused (blocked, invalid_input), 1 a hand-off.
  expect(data.workit).toEqual({
    since: "2026-10-30T12:00:00.000Z",
    runs: 4,
    refusalRate: 0.5,
    handoffs: 1,
    handoffsPerWeek: 1,
    reasons: { grant_required: 1 },
    hookDenials: { total: 2, hosts: { claude_code: 1, opencode: 1 } },
    checks: { n: 2, p95Ms: 3000, cpuP95Ms: 700, rssP95Kb: 2048 },
  });
  const human = await cli(root, env, ["stats", ...WINDOW]);
  expect(human.stdout).toContain(
    "workit.db (since 2026-10-30T12:00:00.000Z): 4 runs, 50.0% refused (grant_required 1); 1 hand-offs (1 per week)",
  );
});

test("Given a bad date, When `workit stats --since yesterdayish` runs, Then it exits 2 naming the expected format", async () => {
  const { root, env } = setup();
  for (const argv of [
    ["--since", "yesterdayish"],
    ["--until=2026-02-30"],
    ["--since"],
    ["--since", "2026-11-08", "--until", "2026-11-01"],
    ["--days", "7"],
  ]) {
    const run = await cli(root, env, ["stats", ...argv]);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("workit stats [--since YYYY-MM-DD]");
  }
  const bad = await cli(root, env, ["stats", "--since", "yesterdayish"]);
  expect(bad.stderr).toContain("--since takes a date as YYYY-MM-DD (UTC), got yesterdayish");
});

test("Given two branches with a builder's row and a first review, When `workit stats` runs, Then the table says for each role, model and effort how many first reviews passed", async () => {
  const { root, clone, env } = setup();
  const judge = { role: "reviewer", model: "openai/big", effort: "high" };
  const rows = [
    { type: "helper.started", branch: "a", role: "implementer", model: "x/small", effort: "low" },
    { type: "helper.started", branch: "b", role: "implementer", model: "x/small", effort: "low" },
    { type: "verdict", branch: "a", result: "verified", self: false, ...judge },
    { type: "verdict", branch: "b", result: "failed", self: false, ...judge },
    { type: "verdict", branch: "c", result: "blocked", self: false },
  ];
  appendFileSync(
    path.join(clone, ".git", "workit", "ledger", "ledger.jsonl"),
    rows
      .map(
        (row, n) => `${JSON.stringify({ id: `m${n}`, at: `2026-11-04T10:0${n}:00Z`, ...row })}\n`,
      )
      .join(""),
  );
  const human = await cli(root, env, ["stats", ...WINDOW]);
  const [, table] = human.stdout.split("first reviews passed, by who built and by who judged:\n");
  expect(table.split("\n").slice(0, 6)).toEqual([
    "  role         model       effort   passed       blocked",
    "  implementer  x/small     low      1/2 (50.0%)  0",
    "  implementer  unknown     unknown  0/0          1",
    "  reviewer     openai/big  high     1/2 (50.0%)  0",
    "  unknown      unknown     unknown  0/0          1",
    expect.anything(),
  ]);
});

test("Given first reviews on forty long model names, When `workit stats` runs, Then the table stops at ten groups and says how many are left out, and --json stays under 2,000 bytes with the groups that have the most reviews", async () => {
  const { root, clone, env } = setup();
  const rows = Array.from({ length: 41 }, (_, n) => {
    // Forty models judge once; the first one twice.
    const model = `some-provider/a-model-with-a-long-name-${n % 40}`;
    const row = { at: "2026-11-04T10:00:00Z", branch: `b${n}`, effort: "medium", model };
    return [
      { ...row, id: `s${n}`, type: "helper.started", role: "implementer" },
      { ...row, id: `v${n}`, type: "verdict", role: "reviewer", result: "verified", self: false },
    ];
  });
  appendFileSync(
    path.join(clone, ".git", "workit", "ledger", "ledger.jsonl"),
    rows
      .flat()
      .map((row) => `${JSON.stringify(row)}\n`)
      .join(""),
  );
  const human = await cli(root, env, ["stats", ...WINDOW]);
  expect(human.stdout.match(/a-model-with-a-long-name/gu)).toHaveLength(10);
  expect(human.stdout).toContain("  70 more with fewer reviews left out");
  const json = await cli(root, env, ["stats", ...WINDOW, "--json"]);
  expect(Buffer.byteLength(json.stdout)).toBeLessThan(2000);
  const { rows: kept, leftOut } = JSON.parse(json.stdout).data.firstReviews;
  expect(kept.length + leftOut).toBe(80);
  expect(kept.slice(0, 1)).toMatchObject([{ model: "some-provider/a-model-with-a-long-name-0" }]);
  expect(kept.length).toBeGreaterThan(1);
});
