// The hook's own deadline (issue #309): past it the host gets a minimal valid
// result naming the skip instead of a killed hook, and each skip is recorded.
// Slow steps are faked (a handler that never settles, a clock already past the
// deadline), never slept.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  claudeCodeAdapter,
  codexAdapter,
  dispatchHook,
  runHookProcess,
  type HostAdapter,
} from "@/packages/workit-core/src/hooks/index";
import {
  recordHookSkip,
  type HookDeadline,
  type HookSkip,
} from "@/packages/workit-core/src/hooks/deadline";
import { fixture, tempRoot } from "./hook-fixtures";

/** What a loaded runner may take until the judgement starts: with 20 ms a call was late before it began. */
const MARGIN_MS = 500;

// This file tests the hosts' own deadlines: drop the run-wide long one the
// test preload sets (test/shared/state-isolation.ts) while it runs.
// A confined verifier's payload below: its own WORKIT_STATE_DIR keeps any
// state the hook writes out of the run-wide one (state-isolation.test.ts).
const runWide = process.env.WORKIT_HOOK_DEADLINE_MS;
const runWideState = process.env.WORKIT_STATE_DIR;
const fileState = mkdtempSync(path.join(tmpdir(), "workit-deadline-file-state-"));
beforeAll(() => {
  delete process.env.WORKIT_HOOK_DEADLINE_MS;
  process.env.WORKIT_STATE_DIR = fileState;
});
afterAll(() => {
  if (runWide !== undefined) process.env.WORKIT_HOOK_DEADLINE_MS = runWide;
  if (runWideState === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = runWideState;
  rmSync(fileState, { recursive: true, force: true });
});

const roots: string[] = [];
const root = () => {
  const dir = tempRoot("workit-deadline-");
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const SKIP = "workit context skipped: host under load";
const NEVER = () => new Promise<never>(() => {});

type Run = { json: Record<string, unknown>; exitCode: number; stderr: string; skips: HookSkip[] };

const run = async (
  adapter: HostAdapter,
  payload: unknown,
  deadline: Omit<HookDeadline, "record">,
  stdin?: AsyncIterable<unknown>,
): Promise<Run> => {
  let stdout = "";
  let stderr = "";
  const skips: HookSkip[] = [];
  const exitCode = await runHookProcess(
    adapter,
    stdin ?? [JSON.stringify(payload)],
    { write: (chunk: string) => (stdout += chunk) },
    { write: (chunk: string) => (stderr += chunk) },
    process.env,
    { ...deadline, record: (skip) => skips.push(skip) },
  );
  return { json: stdout ? JSON.parse(stdout) : null, exitCode, stderr, skips };
};

const slow = { deadlineMs: 20, startedAt: Date.now(), dispatch: NEVER };

test("Given a Claude Code UserPromptSubmit whose handler overruns the deadline, When it returns, Then Claude gets additionalContext naming the skip and the skip is recorded", async () => {
  const cwd = root();
  const out = await run(claudeCodeAdapter, fixture("claude-code", "user-prompt-submit", cwd), {
    ...slow,
    startedAt: Date.now(),
  });
  expect(out.exitCode).toBe(0);
  expect(out.json).toEqual({
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: SKIP },
  });
  expect(out.stderr).toContain("past the 20 ms hook deadline");
  expect(out.skips).toEqual([
    expect.objectContaining({
      host: "claude_code",
      event: "context.turn",
      outcome: "skip",
      stage: "dispatch",
    }),
  ]);
});

test("Given a Claude Code Stop past the deadline, When it returns, Then the answer is the empty no-decision result (no continuation)", async () => {
  const out = await run(claudeCodeAdapter, fixture("claude-code", "stop", root()), {
    ...slow,
    startedAt: Date.now(),
  });
  expect(out.json).toEqual({});
  expect(out.skips[0]).toMatchObject({ event: "stop", outcome: "skip" });
});

test("Given a Codex PreToolUse past the deadline, When it returns, Then Codex gets its PreToolUse output naming the skip", async () => {
  const out = await run(codexAdapter, fixture("codex", "pre-tool-use-bash", root()), {
    ...slow,
    startedAt: Date.now(),
  });
  expect(out.exitCode).toBe(0);
  expect(out.json).toEqual({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: SKIP },
  });
  expect(out.skips[0]).toMatchObject({ host: "codex_cli", event: "shell.pre" });
});

test("Given a hook whose start-up already spent the budget, When it runs, Then the handler is never called", async () => {
  let called = false;
  const out = await run(
    claudeCodeAdapter,
    fixture("claude-code", "session-start-compact", root()),
    {
      deadlineMs: 8_000,
      startedAt: 0,
      now: () => 8_000,
      dispatch: () => {
        called = true;
        throw new Error("must not run");
      },
    },
  );
  expect(called).toBe(false);
  expect(out.json).toEqual({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: SKIP },
  });
});

test("Given a payload that never finishes arriving, When the deadline passes, Then the host still gets a valid empty answer", async () => {
  const stalled: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]: () => ({ next: NEVER }),
  };
  const out = await run(
    claudeCodeAdapter,
    null,
    { deadlineMs: 20, startedAt: Date.now() },
    stalled,
  );
  expect(out.json).toEqual({});
  expect(out.skips).toEqual([expect.objectContaining({ event: null, stage: "input" })]);
});

test("Given a normal fast hook, When it runs under the deadline, Then its output is the plain dispatch output and nothing is recorded", async () => {
  const cwd = root();
  const payload = fixture("codex", "pre-tool-use-bash", cwd, {
    tool_input: { command: "git checkout -b main" },
  });
  const out = await run(codexAdapter, payload, {});
  expect(out.json).toEqual(dispatchHook(codexAdapter, payload, process.env).json);
  expect(out.json).not.toEqual({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: SKIP },
  });
  expect(out.skips).toEqual([]);
});

test("Given a handler that finishes after the deadline, When it returns, Then its full answer is kept and recorded as late", async () => {
  let clock = 0;
  const out = await run(claudeCodeAdapter, fixture("claude-code", "stop", root()), {
    deadlineMs: 100,
    startedAt: 0,
    now: () => clock,
    dispatch: () => {
      clock = 150;
      return { json: { decision: "block", reason: "finish" }, exitCode: 0, error: null };
    },
  });
  expect(out.json).toEqual({ decision: "block", reason: "finish" });
  expect(out.skips).toEqual([
    expect.objectContaining({ outcome: "late", stage: "done", elapsedMs: 150 }),
  ]);
});

const RAN = { json: { ran: true }, exitCode: 0, error: null };
const startingAt = (elapsedMs: number) => ({
  startedAt: 0,
  now: () => elapsedMs,
  dispatch: () => RAN,
});

test.each([
  [
    "Claude Code UserPromptSubmit",
    claudeCodeAdapter,
    "claude-code",
    "user-prompt-submit",
    7_900,
    8_100,
  ],
  ["Claude Code Stop", claudeCodeAdapter, "claude-code", "stop", 15_900, 16_100],
  [
    "Claude Code SessionStart",
    claudeCodeAdapter,
    "claude-code",
    "session-start-compact",
    15_900,
    16_100,
  ],
  ["Codex PreToolUse", codexAdapter, "codex", "pre-tool-use-bash", 44_900, 45_100],
  ["Codex Stop", codexAdapter, "codex", "stop", 15_900, 16_100],
] as const)(
  "Given a %s, When its handler starts just inside or just past that host's deadline, Then it runs inside and skips past",
  async (_name, adapter, host, name, inside, past) => {
    const payload = fixture(host, name, root());
    const ran = await run(adapter, payload, startingAt(inside));
    expect(ran.json).toEqual({ ran: true });
    expect(ran.skips).toEqual([]);
    const skipped = await run(adapter, payload, startingAt(past));
    expect(skipped.json).not.toEqual({ ran: true });
    expect(skipped.skips).toEqual([expect.objectContaining({ outcome: "skip" })]);
  },
);

const noteWorthy = () =>
  fixture("claude-code", "pre-tool-use-bash", root(), {
    tool_input: { command: "git checkout -b main" },
  });

test("Given a Claude Code PreToolUse that starts past the deadline but before the hard limit, When it runs, Then the real judgement answers and a late row is recorded before it", async () => {
  const payload = noteWorthy();
  const judged = dispatchHook(claudeCodeAdapter, payload, process.env).json;
  expect(judged).toMatchObject({
    hookSpecificOutput: { additionalContext: expect.stringContaining("protected_ref") },
  });
  const order: string[] = [];
  let stdout = "";
  const skips: HookSkip[] = [];
  await runHookProcess(
    claudeCodeAdapter,
    [JSON.stringify(payload)],
    { write: (chunk: string) => (stdout += chunk) },
    { write: () => true },
    process.env,
    {
      startedAt: 0,
      now: () => 9_000,
      record: (skip) => {
        order.push("record");
        skips.push(skip);
      },
      dispatch: (adapter, raw, env) => {
        order.push("dispatch");
        return dispatchHook(adapter, raw, env);
      },
    },
  );
  expect(JSON.parse(stdout)).toEqual(judged);
  expect(order).toEqual(["record", "dispatch"]);
  expect(skips).toEqual([
    expect.objectContaining({
      host: "claude_code",
      event: "shell.pre",
      outcome: "late",
      stage: "dispatch",
      elapsedMs: 9_000,
    }),
  ]);
});

test("Given a Claude Code PreToolUse that starts past the hard limit, When it runs, Then it skips as before", async () => {
  let called = false;
  const out = await run(claudeCodeAdapter, noteWorthy(), {
    startedAt: 0,
    now: () => 12_100,
    dispatch: () => {
      called = true;
      return RAN;
    },
  });
  expect(called).toBe(false);
  expect(out.json).toEqual({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: SKIP },
  });
  expect(out.stderr).toContain("past the 8000 ms hook deadline");
  expect(out.skips).toEqual([expect.objectContaining({ outcome: "skip", stage: "dispatch" })]);
});

test("Given a late Claude Code PreToolUse whose judgement overruns the hard limit, When it returns, Then it skips naming the hard limit after the late row", async () => {
  const out = await run(claudeCodeAdapter, noteWorthy(), {
    startedAt: Date.now() - 12_000 + MARGIN_MS,
    dispatch: NEVER,
  });
  expect(out.json).toEqual({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: SKIP },
  });
  expect(out.stderr).toContain("past the 12000 ms hook deadline");
  expect(out.skips.map((skip) => [skip.outcome, skip.stage])).toEqual([
    ["late", "dispatch"],
    ["skip", "dispatch"],
  ]);
});

const LATE_DENY =
  "workit: host under load, this call was not judged. Retry once; if it repeats, stop and report (lead: run the workit verb, e.g. workit pr merge).";
const shellCall = (host: "claude-code" | "codex", command: string, extra = {}) =>
  fixture(host, "pre-tool-use-bash", root(), { tool_input: { command }, ...extra });

const CLASS_MEMBERS = [
  "gh pr merge 12 --squash",
  "glab mr merge 7",
  "git push origin HEAD",
  "gh api -X POST repos/o/r/pulls/1/reviews",
  "ytrack issue update APP-1 --state Done",
  "echo x > .git/workit/ledger/events.jsonl",
];

for (const [name, adapter, host, past] of [
  ["Claude Code", claudeCodeAdapter, "claude-code", 12_100],
  ["Codex", codexAdapter, "codex", 45_100],
] as const)
  test.each(CLASS_MEMBERS)(
    `Given a ${name} PreToolUse \`%s\` that starts past the hard limit, When it runs, Then it is denied unjudged and a deny row is recorded`,
    async (command) => {
      let called = false;
      const out = await run(adapter, shellCall(host, command), {
        startedAt: 0,
        now: () => past,
        dispatch: () => {
          called = true;
          return RAN;
        },
      });
      expect(called).toBe(false);
      expect(out.json).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: LATE_DENY,
        },
      });
      expect(out.exitCode).toBe(0);
      expect(out.skips).toEqual([
        expect.objectContaining({ event: "shell.pre", outcome: "deny", stage: "dispatch" }),
      ]);
    },
  );

test.each([
  ["a lead's plain write", "echo hi > notes.txt"],
  ["a read-only command", "git status"],
  ["the workit merge verb", "workit pr merge 12"],
])(
  "Given a Claude Code PreToolUse with %s past the hard limit, When it runs, Then it skips as before",
  async (_name, command) => {
    const out = await run(claudeCodeAdapter, shellCall("claude-code", command), {
      ...startingAt(12_100),
    });
    expect(out.json).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: SKIP },
    });
    expect(out.skips).toEqual([expect.objectContaining({ outcome: "skip" })]);
  },
);

test("Given a confined verifier's Claude Code write past the hard limit, When it runs, Then it is denied unjudged; the lead's same write skips", async () => {
  const cwd = root();
  const write = (extra: Record<string, unknown>) =>
    fixture("claude-code", "pre-tool-use-write", cwd, extra);
  const verifier = await run(
    claudeCodeAdapter,
    write({ agent_id: "agent-1", agent_type: "workit:verifier" }),
    startingAt(12_100),
  );
  expect(verifier.json).toMatchObject({
    hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: LATE_DENY },
  });
  expect(verifier.skips).toEqual([
    expect.objectContaining({ event: "write.pre", outcome: "deny" }),
  ]);
  const lead = await run(claudeCodeAdapter, write({}), startingAt(12_100));
  expect(lead.skips).toEqual([expect.objectContaining({ outcome: "skip" })]);
});

test("Given a Codex verifier's shell write past the hard limit, When it runs, Then it is denied unjudged", async () => {
  const out = await run(
    codexAdapter,
    fixture("codex", "pre-tool-use-bash-subagent", root(), {
      agent_type: "workit-verifier",
      tool_input: { command: "echo x > out.txt" },
    }),
    startingAt(45_100),
  );
  expect(out.skips).toEqual([expect.objectContaining({ outcome: "deny" })]);
});

test.each([
  ["inside the hard limit", 9_000],
  ["at the hard limit", 12_000],
])(
  "Given a Claude Code raw push %s, When it runs, Then nothing is denied unjudged",
  async (_name, at) => {
    const out = await run(claudeCodeAdapter, shellCall("claude-code", "git push"), startingAt(at));
    expect(out.skips.map((skip) => skip.outcome)).not.toContain("deny");
  },
);

test("Given a late Claude Code raw push whose judgement overruns the hard limit, When it returns, Then it is denied unjudged after the late row", async () => {
  const out = await run(claudeCodeAdapter, shellCall("claude-code", "git push"), {
    startedAt: Date.now() - 12_000 + MARGIN_MS,
    dispatch: NEVER,
  });
  expect(out.json).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  expect(out.skips.map((skip) => [skip.outcome, skip.stage])).toEqual([
    ["late", "dispatch"],
    ["deny", "dispatch"],
  ]);
});

test("Given a Claude Code raw push whose in-time judgement overruns only the soft deadline, When it returns, Then it skips (under the hard limit)", async () => {
  const out = await run(claudeCodeAdapter, shellCall("claude-code", "git push"), {
    startedAt: Date.now() - 8_000 + MARGIN_MS,
    dispatch: NEVER,
  });
  expect(out.skips).toEqual([expect.objectContaining({ outcome: "skip" })]);
});

test.each([
  ["Claude Code UserPromptSubmit", "user-prompt-submit"],
  ["Claude Code PostToolUse", "post-tool-use-bash"],
  ["Claude Code PreCompact", "pre-compact"],
] as const)(
  "Given a %s past the hard limit, When it runs, Then it skips (context events are never denied)",
  async (_name, name) => {
    const out = await run(
      claudeCodeAdapter,
      fixture("claude-code", name, root(), { tool_input: { command: "git push" } }),
      startingAt(12_100),
    );
    expect(out.skips).toEqual([expect.objectContaining({ outcome: "skip" })]);
  },
);

test.each([
  ["Claude Code UserPromptSubmit", "user-prompt-submit", 8_100],
  ["Claude Code PreCompact", "pre-compact", 8_100],
  ["Claude Code PostToolUse", "post-tool-use-bash", 8_100],
] as const)(
  "Given a %s past the deadline but before the hard limit, When it runs, Then it still skips (context events are not judged late)",
  async (_name, name, at) => {
    const out = await run(claudeCodeAdapter, fixture("claude-code", name, root()), startingAt(at));
    expect(out.json).not.toEqual({ ran: true });
    expect(out.skips).toEqual([expect.objectContaining({ outcome: "skip" })]);
  },
);

test("Given WORKIT_HOOK_DEADLINE_MS, When a Claude Code PreToolUse starts past it, Then the override sets the hard limit too and it skips", async () => {
  let stdout = "";
  const skips: HookSkip[] = [];
  await runHookProcess(
    claudeCodeAdapter,
    [JSON.stringify(noteWorthy())],
    { write: (chunk: string) => (stdout += chunk) },
    { write: () => true },
    { WORKIT_HOOK_DEADLINE_MS: "2000" },
    { ...startingAt(2_100), record: (skip) => skips.push(skip) },
  );
  expect(JSON.parse(stdout)).not.toEqual({ ran: true });
  expect(skips).toEqual([expect.objectContaining({ outcome: "skip" })]);
});

test("Given an explicit deadlineMs, When a PreToolUse starts past it, Then it skips with no hard-limit grace", async () => {
  const out = await run(claudeCodeAdapter, noteWorthy(), {
    ...startingAt(150),
    deadlineMs: 100,
  });
  expect(out.json).not.toEqual({ ran: true });
  expect(out.skips).toEqual([expect.objectContaining({ outcome: "skip" })]);
});

test("Given WORKIT_HOOK_DEADLINE_MS, When a Codex hook starts past it, Then the override wins over the host's deadline", async () => {
  let stdout = "";
  const skips: HookSkip[] = [];
  await runHookProcess(
    codexAdapter,
    [JSON.stringify(fixture("codex", "pre-tool-use-bash", root()))],
    { write: (chunk: string) => (stdout += chunk) },
    { write: () => true },
    { WORKIT_HOOK_DEADLINE_MS: "2000" },
    { ...startingAt(2_100), record: (skip) => skips.push(skip) },
  );
  expect(JSON.parse(stdout)).not.toEqual({ ran: true });
  expect(skips).toHaveLength(1);
});

test("Given a skip, When it is recorded, Then the state dir gets one JSON line per skip", () => {
  const state = mkdtempSync(path.join(tmpdir(), "workit-deadline-state-"));
  roots.push(state);
  const skip: HookSkip = {
    at: "2026-10-21T09:00:00.000Z",
    host: "codex_cli",
    event: "shell.pre",
    outcome: "skip",
    stage: "dispatch",
    elapsedMs: 46_000,
  };
  recordHookSkip(skip, state);
  recordHookSkip({ ...skip, outcome: "late", stage: "done" }, state);
  const lines = readFileSync(path.join(state, "hook-skips.jsonl"), "utf8").trim().split("\n");
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    skip,
    { ...skip, outcome: "late", stage: "done" },
  ]);
});

test("Given an unwritable state dir, When a skip is recorded, Then the hook is not broken by it", () => {
  const file = path.join(root(), "not-a-dir");
  writeFileSync(file, "");
  expect(() =>
    recordHookSkip(
      {
        at: "2026-10-21T09:00:00.000Z",
        host: "codex_cli",
        event: null,
        outcome: "skip",
        stage: "input",
        elapsedMs: 1,
      },
      file,
    ),
  ).not.toThrow();
});
