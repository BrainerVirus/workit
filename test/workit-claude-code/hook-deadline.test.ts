// Issue #309 on the real launcher, in both runtimes: a hook past its own
// deadline answers Claude a schema-valid result naming the skip and records
// it. WORKIT_HOOK_DEADLINE_MS=1 makes the process start-up spend the budget,
// so nothing sleeps.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readHookRuns } from "@/packages/workit-core/src/hooks/hook-runs";
import { fixture, tempRoot } from "@/test/workit-core/hooks/hook-fixtures";
import { installedPlugin, outputProblem, PLUGIN_DIR, runHook } from "./plugin-helpers";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const scratch = (prefix: string) => {
  const dir =
    prefix === "root"
      ? tempRoot("workit-claude-deadline-")
      : mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const RUNTIMES = [
  ["local pin (source)", () => PLUGIN_DIR],
  ["installed (dist)", installedPlugin],
] as const;

for (const [runtime, plugin] of RUNTIMES) {
  test(`Given a ${runtime} UserPromptSubmit past the hook deadline, When Claude runs the hook, Then it gets valid output naming the skip and the skip is recorded`, () => {
    const state = scratch("workit-claude-deadline-state-");
    const run = runHook(plugin(), fixture("claude-code", "user-prompt-submit", scratch("root")), {
      WORKIT_HOOK_DEADLINE_MS: "1",
      WORKIT_STATE_DIR: state,
    });
    expect(run.status).toBe(0);
    expect(outputProblem("UserPromptSubmit", run.json)).toBeNull();
    expect(run.json).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: "workit context skipped: host under load",
      },
    });
    expect(run.stderr).toContain("past the 1 ms hook deadline");
    const rows = readFileSync(path.join(state, "hook-skips.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toEqual([
      expect.objectContaining({ host: "claude_code", event: "context.turn", outcome: "skip" }),
    ]);
  });

  test(`Given a ${runtime} PreToolUse past the hook deadline, When Claude runs the hook, Then it gets valid PreToolUse output with no permission decision`, () => {
    const run = runHook(
      plugin(),
      fixture("claude-code", "pre-tool-use-bash", scratch("root"), {
        tool_input: { command: "git checkout -b main" },
      }),
      {
        WORKIT_HOOK_DEADLINE_MS: "1",
        WORKIT_STATE_DIR: scratch("workit-claude-deadline-state-"),
      },
    );
    expect(run.status).toBe(0);
    expect(outputProblem("PreToolUse", run.json)).toBeNull();
    expect(run.json).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: "workit context skipped: host under load",
      },
    });
  });
}

const LATE_DENY = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason:
      "workit: host under load, this call was not judged. Retry once; if it repeats, stop and report (lead: run the workit verb, e.g. workit pr merge).",
  },
};

test.each([
  ["a raw push", { tool_input: { command: "git push origin HEAD" } }],
  ["a raw merge", { tool_input: { command: "gh pr merge 3 --squash" } }],
  [
    "a confined verifier's write",
    { tool_input: { command: "echo x > out.txt" }, agent_id: "a-1", agent_type: "workit:verifier" },
  ],
])(
  "Given a PreToolUse with %s past the hard limit, When the launcher runs, Then it denies unjudged before the runtime loads and records the deny",
  (_name, extra) => {
    const state = scratch("workit-claude-deadline-state-");
    // A runtime that cannot start: reaching it would fail open with `{}`.
    const run = runHook(
      PLUGIN_DIR,
      fixture("claude-code", "pre-tool-use-bash", scratch("root"), extra),
      {
        WORKIT_HOOK_DEADLINE_MS: "1",
        WORKIT_STATE_DIR: state,
        WORKIT_CLAUDE_RUNTIME: "source",
        WORKIT_BUN: path.join(state, "no-bun-here"),
      },
    );
    expect(run.status).toBe(0);
    expect(outputProblem("PreToolUse", run.json)).toBeNull();
    expect(run.json).toEqual(LATE_DENY);
    expect(run.stderr).not.toContain("hook unavailable");
    const rows = readFileSync(path.join(state, "hook-skips.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toEqual([
      expect.objectContaining({
        host: "claude_code",
        event: "shell.pre",
        outcome: "deny",
        stage: "dispatch",
      }),
    ]);
  },
);

test("Given a lead's `workit pr merge` past the hard limit, When the launcher runs, Then it is not denied unjudged", () => {
  const run = runHook(
    PLUGIN_DIR,
    fixture("claude-code", "pre-tool-use-bash", scratch("root"), {
      tool_input: { command: "workit pr merge 3" },
    }),
    { WORKIT_HOOK_DEADLINE_MS: "1", WORKIT_STATE_DIR: scratch("workit-claude-deadline-state-") },
  );
  expect(run.status).toBe(0);
  expect(run.json).not.toEqual(LATE_DENY);
});

test("Given the shipped hooks.json, When Claude reads it, Then prompt, tool and subagent hooks allow 15 s, SessionStart and Stop 20 s and SessionEnd 10 s", () => {
  const hooks = JSON.parse(readFileSync(path.join(PLUGIN_DIR, "hooks", "hooks.json"), "utf8"))
    .hooks as Record<string, Array<{ hooks: Array<{ timeout: number }> }>>;
  const timeouts = Object.fromEntries(
    Object.entries(hooks).map(([event, groups]) => [
      event,
      groups.flatMap((group) => group.hooks.map((hook) => hook.timeout)),
    ]),
  );
  expect(timeouts).toEqual({
    SessionStart: [20],
    // Above the 8 s default deadline; Claude waits max(1.5 s, this) at exit (2.1.327).
    SessionEnd: [10],
    UserPromptSubmit: [15],
    PreToolUse: [15, 15, 15, 15, 15, 15],
    PostToolUse: [15, 15],
    PreCompact: [15],
    PostCompact: [15],
    Stop: [20],
    SubagentStart: [15],
    SubagentStop: [15],
    StopFailure: [15],
  });
});

for (const [runtime, plugin] of RUNTIMES) {
  test(`Given a ${runtime} UserPromptSubmit, When Claude runs the hook, Then the run is recorded for doctor's hook_runs (#433)`, () => {
    const state = scratch("workit-claude-runs-state-");
    const run = runHook(plugin(), fixture("claude-code", "user-prompt-submit", scratch("root")), {
      WORKIT_STATE_DIR: state,
    });
    expect(run.status).toBe(0);
    const runs = readHookRuns(state);
    expect(runs.map((r) => [r.host, r.event, r.count])).toEqual([
      ["claude_code", "UserPromptSubmit", 1],
    ]);
  });
}
