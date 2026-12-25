// Codex hook parity: per-turn task context and the skill prompt nudge on
// UserPromptSubmit, and the verifier/reviewer session naming and implementer
// worktree guidance on SubagentStart, driven by agent type rather than host.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { invariantBootstrap, TaskStore, WorkitCore } from "@/packages/workit-core/src/core";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
} from "@/packages/workit-core/src/hooks/index";
import { fixture, startTask, tempRoot } from "@/test/workit-core/hooks/hook-fixtures";
import { sessionClaimRefusal } from "@/packages/workit-core/src/host-session";
import { claimAgentStamp } from "@/packages/workit-core/src/agent-stamp";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

// Verdict ids are issued per user: each test gets its own registry, so an id
// another test file issued earlier in the same run cannot read as "already issued".
let state: string | undefined;
beforeEach(() => {
  state = process.env.WORKIT_STATE_DIR;
  const dir = tempRoot("workit-codex-hooks-state-");
  roots.push(dir);
  process.env.WORKIT_STATE_DIR = dir;
});
afterEach(() => {
  if (state === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = state;
});

/** A Workit workspace checkout on feature/x. */
const repo = () => {
  const root = tempRoot("workit-codex-hooks-");
  roots.push(root);
  const git = (...args: string[]) =>
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("checkout", "-q", "-b", "feature/x");
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  return root;
};

type Out = { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
const codex = (name: string, cwd: string, overrides: Record<string, unknown> = {}) =>
  (dispatchHook(codexAdapter, fixture("codex", name, cwd, overrides), {}).json as Out)
    .hookSpecificOutput;
const turn = (cwd: string, prompt = "what changed?", extra: Record<string, unknown> = {}) =>
  codex("user-prompt-submit", cwd, { prompt, ...extra });

const progress = (root: string, taskId: string, nextAction: string) => {
  const done = new WorkitCore(new TaskStore(root), {
    root,
    caller: { host: "workit_cli", actor: "cli" },
    callerAttested: true,
    capabilities: [],
    constraints: [],
    now: "2026-01-02T00:00:00Z",
  }).task({
    schemaVersion: 1,
    action: "progress",
    taskId,
    progress: { summary: "progress", nextAction, blockers: [] },
  });
  if (!done.ok) throw new Error(done.error);
};

test("G an active task, W Codex prompts, T the task context is sent once, again only when it changes, never right after SessionStart", () => {
  const root = repo();
  // No task: the hook answers without context.
  expect(turn(root)).toEqual({ hookEventName: "UserPromptSubmit" });
  const id = startTask(root, { host: "workit_cli", actor: "cli" }, "codex per-turn task");
  expect(turn(root)?.additionalContext).toContain("codex per-turn task");
  expect(turn(root)?.additionalContext).toBeUndefined();
  progress(root, id, "write the parser test");
  expect(turn(root)?.additionalContext).toContain("write the parser test");
  expect(turn(root)?.additionalContext).toBeUndefined();
  // SessionStart (startup, compaction restore or fork) injects the context
  // itself and reseeds the digest: the context changed since the last turn,
  // yet the next turn does not resend it.
  for (const source of ["startup", "compact", "fork"]) {
    progress(root, id, `next after ${source}`);
    expect(codex("session-start", root, { source })?.additionalContext).toContain(
      `next after ${source}`,
    );
    expect(turn(root)?.additionalContext, source).toBeUndefined();
  }
  // Another Codex thread gets its own copy.
  expect(turn(root, "hi", { session_id: "codex-session-2" })?.additionalContext).toContain(
    "codex per-turn task",
  );
});

test("G a Workit workspace, W a Codex prompt asks for a skill's work, T one advisory line names the skill, once per session and never in a subagent", () => {
  const root = repo();
  const nudge = turn(root, "the parser is broken on empty input, fix the bug")?.additionalContext;
  expect(nudge).toContain("workit-debug");
  expect(
    turn(root, "the parser is broken on empty input, fix the bug")?.additionalContext,
  ).toBeUndefined();
  expect(
    turn(root, "the lexer is broken too", {
      session_id: "codex-session-3",
      agent_id: "agent-9",
      agent_type: "worker",
    })?.additionalContext,
  ).toBeUndefined();
});

test("G a Codex SubagentStart, T Workit judges get their own session and the implementer worktree guidance, by agent type", () => {
  const root = repo();
  const start = (agent_type: string, agent_id = "agent-1") =>
    codex("subagent-start", root, { agent_type, agent_id })?.additionalContext ?? "";
  for (const [judge, id] of [
    ["workit-verifier", "agent-1"],
    ["workit-reviewer", "agent-2"],
  ]) {
    const text = start(judge, id);
    expect(text, judge).toContain("Its shell already acts as its own Workit session");
    expect(text, judge).not.toMatch(/--session codex|--token=/u);
  }
  const implementer = start("workit-implementer");
  expect(implementer).toContain("its own git worktree");
  // Codex does not isolate subagents itself: the lead makes the worktree.
  expect(implementer).toContain("workit fanout worktree create");
  expect(implementer).toContain("workit git --cwd <worktree> branch <branch> --base <base>");
  expect(implementer).not.toContain("read-only");
  for (const other of [
    "worker",
    "explorer",
    "implementer",
    "verifier",
    "other:workit-verifier",
    // Claude's namespaced spelling is not how Codex names custom agents.
    "workit:verifier",
    "workit:implementer",
  ]) {
    const text = start(other);
    expect(text, other).toContain("read-only/agent-guided");
    expect(text, other).not.toContain("Its own Workit session");
  }
});

test("G a Codex subagent's PreToolUse (agent_id, agent_type, the lead's session_id), W it runs `workit check lint`, T its own thread claims the stamp and the lead's does not (#994)", () => {
  const root = repo();
  const payload = fixture("codex", "pre-tool-use-bash-subagent", root);
  dispatchHook(codexAdapter, payload, {});
  const claim = (thread: string) =>
    claimAgentStamp({ WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR, CODEX_THREAD_ID: thread }, [
      "check",
      "lint",
    ]);
  expect(claim(String(payload.session_id))).toBeNull();
  expect(claim(String(payload.agent_id))).toEqual({ agentId: null });
});

test("G a Claude Code SubagentStart, T only the plugin-namespaced workit:<role> agents get role guidance", () => {
  const root = repo();
  const claude = (agent_type: string, cwd = root) =>
    (
      dispatchHook(claudeCodeAdapter, fixture("claude-code", "subagent-start", cwd, { agent_type }))
        .json as Out
    ).hookSpecificOutput?.additionalContext ?? "";
  // The implementer runs without Claude Code's isolation (#310): the lead's
  // `workit fanout worktree create` worktree, workit verbs one per call.
  const implementer = claude("workit:implementer");
  expect(implementer).toContain("workit fanout worktree create <slice>");
  expect(implementer).toContain('`workit git --cwd <worktree> commit -m "<message>" -- <paths>`');
  expect(implementer).not.toContain("Run git as plain");
  // One the lead isolated anyway (`.claude/worktrees/agent-<id>`) keeps the plain-git wording.
  // Only a real linked worktree there counts, never a directory that looks like one.
  const isolated = path.join(root, ".claude", "worktrees", "agent-agent-1");
  mkdirSync(isolated, { recursive: true });
  expect(claude("workit:implementer", isolated)).toContain("workit fanout worktree create <slice>");
  rmSync(isolated, { recursive: true });
  spawnSync("git", ["worktree", "add", "-q", "--detach", isolated], { cwd: root });
  const hostIsolated = claude("workit:implementer", isolated);
  expect(hostIsolated).toContain("working in its own git worktree: it may edit and commit there");
  expect(hostIsolated).not.toContain("workit fanout worktree");
  expect(claude("workit:verifier")).toContain("Its own Workit session is");
  // Plugin agents are always namespaced: a bare workit-<role> is someone
  // else's agent and is never told it is worktree-isolated.
  for (const other of ["workit-implementer", "workit-verifier", "workit-reviewer"]) {
    const text = claude(other);
    expect(text, other).toContain("read-only/agent-guided");
    expect(text, other).not.toContain("git worktree");
    expect(text, other).not.toContain("Its own Workit session");
  }
});

test("G a judge's SubagentStart on Claude Code and Codex, T the id the hook issued is accepted for a verdict, and a lead's invented <lead>:v1 is refused", () => {
  const root = repo();
  // Issued ids are per user (#294): give this test its own state dir so ids
  // other tests issued under the same fixture lead don't count here.
  const runState = process.env.WORKIT_STATE_DIR;
  process.env.WORKIT_STATE_DIR = path.join(root, ".state");
  try {
    const claudeLead = { WORKIT_HOST: "claude_code", WORKIT_SESSION_ID: "claude-session-1" };
    const codexLead = { CODEX_THREAD_ID: "codex-session-1" };
    // Before any SubagentStart nothing under the lead is issued.
    expect(sessionClaimRefusal(claudeLead, "claude-session-1:agent-1", root)).not.toBeNull();
    const tokenIn = (output: unknown): string | null =>
      /--token=([0-9a-f]+)/u.exec(JSON.stringify(output))?.[1] ?? null;
    const claudeToken = tokenIn(
      dispatchHook(
        claudeCodeAdapter,
        fixture("claude-code", "subagent-start", root, { agent_type: "workit:verifier" }),
      ).json,
    );
    const codexLine = codex("subagent-start", root, { agent_type: "workit-verifier" });
    expect(claudeToken).not.toBeNull();
    // Codex's child shell proves its own identity: no token, nothing issued (#427).
    expect(tokenIn(codexLine)).toBeNull();
    expect(JSON.stringify(codexLine)).not.toContain("--session");
    expect(sessionClaimRefusal(codexLead, "codex-session-1:agent-1", root)?.error).toContain(
      "forged_session",
    );
    // A replayed SubagentStart for the same Claude agent mints nothing new (mv8daa5d P1).
    const replay = dispatchHook(
      claudeCodeAdapter,
      fixture("claude-code", "subagent-start", root, { agent_type: "workit:verifier" }),
    ).json;
    expect(tokenIn(replay)).toBeNull();
    expect(JSON.stringify(replay)).toContain("claude-session-1:agent-1");
    expect(
      sessionClaimRefusal(claudeLead, "claude-session-1:agent-1", root, { token: claudeToken }),
    ).toBeNull();
    // The lead read the id, not the token: it cannot act as its verifier.
    expect(sessionClaimRefusal(claudeLead, "claude-session-1:agent-1", root)?.error).toContain(
      "unbound_session",
    );
    for (const [env, invented] of [
      [claudeLead, "claude-session-1:v1"],
      [codexLead, "codex-session-1:v1"],
    ] as const)
      expect(sessionClaimRefusal(env, invented, root)?.error).toContain("forged_session");
    // A non-judge subagent is issued nothing.
    codex("subagent-start", root, { agent_type: "worker", agent_id: "agent-2" });
    expect(sessionClaimRefusal(codexLead, "codex-session-1:agent-2", root)).not.toBeNull();
  } finally {
    if (runState === undefined) delete process.env.WORKIT_STATE_DIR;
    else process.env.WORKIT_STATE_DIR = runState;
  }
});

test("G a Codex thread, W its model changes between prompts, T the contract is added once; the first model only records", () => {
  const root = repo();
  // The thread started before Workit marked it, so its rule is the older one.
  const contract = invariantBootstrap({ cwd: root, host: "codex_cli", once: false });
  const prompt = (model: string) => turn(root, "what changed?", { model })?.additionalContext ?? "";
  expect(prompt("gpt-5")).not.toContain(contract);
  expect(prompt("gpt-5")).not.toContain(contract);
  expect(prompt("gpt-5-mini")).toContain(contract);
  expect(prompt("gpt-5-mini")).not.toContain(contract);
  // Another thread starts on its own model: no switch.
  expect(
    turn(root, "hi", { session_id: "codex-session-3", model: "gpt-5-mini" })?.additionalContext ??
      "",
  ).not.toContain(contract);
});
