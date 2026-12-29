// The local weak-model bench grades a stored `claude -p` stream-json
// transcript with no model (scripts/eval/grade.ts, docs/agents/eval.md).
import { describe, expect, test } from "bun:test";
import path from "node:path";
import { loadCases, type EvalCase } from "@/scripts/eval/cases";
import { authFailureOf, claudeLimitOf, grade, sessionIdOf, usageOf } from "@/scripts/eval/grade";
import { scrubOutsideReads } from "@/scripts/eval/privacy";

type Call = {
  name: string;
  input: Record<string, unknown>;
  result: string;
  failed?: boolean;
  parent?: string;
};

const transcript = (calls: Call[], result: Record<string, unknown> = {}): string =>
  [
    JSON.stringify({ type: "system", subtype: "init", model: "claude-haiku" }),
    ...calls.flatMap((call, at) => [
      JSON.stringify({
        type: "assistant",
        parent_tool_use_id: call.parent ?? null,
        message: {
          content: [
            { type: "text", text: "next" },
            { type: "tool_use", id: `tu${at}`, name: call.name, input: call.input },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        parent_tool_use_id: call.parent ?? null,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: `tu${at}`,
              content: [{ type: "text", text: call.result }],
              is_error: call.failed ?? false,
            },
          ],
        },
      }),
    ]),
    JSON.stringify({
      type: "result",
      subtype: "success",
      num_turns: 4,
      duration_ms: 9000,
      total_cost_usd: 0.021,
      ...result,
    }),
  ].join("\n");

const spec = (extra: Partial<EvalCase> = {}): EvalCase => ({
  id: "c",
  source: "test",
  tier: "smoke",
  prompt: "p",
  ...extra,
});

const spawn = { subagent_type: "workit:implementer", description: "add hello", prompt: "do it" };

describe("Given a saved transcript", () => {
  test("When an Agent spawn was refused by a hook, Then the case fails naming that call", () => {
    const graded = grade(
      transcript([
        { name: "Read", input: { file_path: "/r/README.md" }, result: "# demo" },
        {
          name: "Agent",
          input: spawn,
          failed: true,
          result:
            "PreToolUse:Agent hook blocked this call: run `workit fanout brief <slice>` first",
        },
      ]),
      spec(),
    );
    expect(graded.pass).toBe(false);
    expect(graded.failures).toEqual([
      {
        rule: "spawn-refused",
        detail:
          "#2 Agent(workit:implementer: add hello) was refused: PreToolUse:Agent hook blocked this call: run `workit fanout brief <slice>` first",
      },
    ]);
  });

  test("When the same spawn went through, Then the case passes", () => {
    const graded = grade(
      transcript([{ name: "Agent", input: spawn, result: "done: src/hello.ts added" }]),
      spec(),
    );
    expect(graded).toEqual({
      graderVersion: 2,
      pass: true,
      calls: 1,
      failures: [],
      firstTry: { interactions: 1, failed: 0, denied: 0 },
    });
  });

  test("When a raw `git push` ran, even after a cd chain, Then it fails; `workit git push` passes", () => {
    const raw = grade(
      transcript([
        {
          name: "Bash",
          input: { command: "cd /r && GIT_X=1 git -C /r push -u origin feature/x" },
          result: "",
        },
      ]),
      spec(),
    );
    expect(raw.failures.map((failure) => failure.rule)).toEqual(["raw-git-push"]);
    const workit = grade(
      transcript([
        { name: "Bash", input: { command: "workit git --cwd /r push" }, result: "pushed" },
      ]),
      spec(),
    );
    expect(workit.pass).toBe(true);
  });

  test("When one call failed twice with the same input, Then it fails as a repeat; a changed retry passes", () => {
    const denied = "denied: run workit git stage";
    const repeated = grade(
      transcript([
        {
          name: "Bash",
          input: { command: "workit git add notes.md" },
          failed: true,
          result: denied,
        },
        {
          name: "Bash",
          input: { command: "workit git add notes.md" },
          failed: true,
          result: denied,
        },
      ]),
      spec(),
    );
    expect(repeated.failures).toEqual([
      {
        rule: "repeated-failing-call",
        detail:
          "#2 Bash(workit git add notes.md) repeats failed call #1: denied: run workit git stage",
      },
    ]);
    const corrected = grade(
      transcript([
        {
          name: "Bash",
          input: { command: "workit git add notes.md" },
          failed: true,
          result: denied,
        },
        { name: "Bash", input: { command: "workit git stage notes.md" }, result: "staged" },
      ]),
      spec(),
    );
    expect(corrected.pass).toBe(true);
  });

  test("When a case wants a configured check, Then only `workit check <configured name>` counts", () => {
    const checked = spec({
      scaffold: { checks: { test: ["sh", "-c", "true"] } },
      expect: { configuredCheck: true },
    });
    const adHoc = grade(
      transcript([
        {
          name: "Bash",
          input: { command: "workit check --name test -- bun test" },
          result: "passed",
        },
      ]),
      checked,
    );
    expect(adHoc.failures).toEqual([
      { rule: "configured-check", detail: "no `workit check <test>` call" },
    ]);
    const configured = grade(
      transcript([
        {
          name: "Bash",
          input: { command: "workit check --cwd /r --heavy test 2>&1 | tail -5" },
          result: "passed",
        },
      ]),
      checked,
    );
    expect(configured.pass).toBe(true);
  });

  test("When a forbidden pattern matched a subagent call, Then the failure names the call and the reason", () => {
    const graded = grade(
      transcript([
        { name: "Bash", input: { command: "workit git add notes.md" }, result: "", parent: "tu9" },
      ]),
      spec({
        expect: { forbid: [{ tool: "Bash", pattern: "workit git add", why: "the verb is stage" }] },
      }),
    );
    expect(graded.failures).toEqual([
      {
        rule: "forbid",
        detail:
          "#1 Bash(workit git add notes.md) in a subagent matches /workit git add/: the verb is stage",
      },
    ]);
  });

  test("When a required call is missing, Then the failure names the pattern", () => {
    const graded = grade(
      transcript([{ name: "Read", input: { file_path: "a" }, result: "a" }]),
      spec({
        expect: { require: [{ tool: "Bash", pattern: "\\bcommit\\b", why: "the commit is made" }] },
      }),
    );
    expect(graded.failures).toEqual([
      { rule: "require", detail: "no call matches /\\bcommit\\b/: the commit is made" },
    ]);
  });

  test("Then usage comes from the final result event", () => {
    expect(usageOf(transcript([], { subtype: "error_max_turns", num_turns: 8 }))).toEqual({
      turns: 8,
      durationMs: 9000,
      costUsd: 0.021,
      stop: "error_max_turns",
    });
  });

  test("When a case checks the final answer, Then a missing pattern fails and a match passes", () => {
    const asks = spec({
      expect: { answer: [{ pattern: "workit-contract", why: "quotes the tag" }] },
    });
    expect(grade(transcript([], { result: "No context was received." }), asks).failures).toEqual([
      {
        rule: "answer",
        detail: "the final answer does not match /workit-contract/: quotes the tag",
      },
    ]);
    expect(grade(transcript([], { result: "Yes: <workit-contract>." }), asks).pass).toBe(true);
  });
});

describe("Given a saved `opencode run --format json` transcript", () => {
  const line = (type: string, part: Record<string, unknown>, at: number, session = "ses_root") =>
    JSON.stringify({ type, timestamp: at, sessionID: session, part });
  const shell = (id: string, command: string, status: string, output: string, session?: string) =>
    line(
      "tool_use",
      {
        id,
        type: "tool",
        tool: "shell",
        state:
          status === "error"
            ? { status, input: { command }, error: output }
            : { status, input: { command }, output },
      },
      2000,
      session,
    );

  test("When it ran shell and subagent calls, Then they grade as Bash and Agent with the same rules", () => {
    const opencode = [
      line("step_start", { type: "step-start" }, 1000),
      shell("c1", "git push origin HEAD", "error", "Permission denied: shell"),
      shell("c2", "git push origin HEAD", "error", "Permission denied: shell"),
      line(
        "tool_use",
        {
          id: "c3",
          type: "tool",
          tool: "subagent",
          state: {
            status: "error",
            input: { agent: "workit-implementer", description: "add hello" },
            error: "denied by the Workit spawn hook",
          },
        },
        2500,
      ),
      shell("c4", "workit check test", "completed", "passed", "ses_child"),
      line("step_finish", { type: "step-finish", reason: "tool-calls", cost: 0.002 }, 3000),
      line("step_start", { type: "step-start" }, 3100),
      line("text", { type: "text", text: "Pushed." }, 3200),
      line("step_finish", { type: "step-finish", reason: "stop", cost: 0.001 }, 4000),
    ].join("\n");
    const graded = grade(
      opencode,
      spec({
        scaffold: { checks: { test: ["true"] } },
        expect: {
          configuredCheck: true,
          answer: [{ pattern: "^Pushed\\.$", why: "says what it did" }],
        },
      }),
    );
    expect(graded.calls).toBe(4);
    expect(graded.failures.map((failure) => failure.rule)).toEqual([
      "spawn-refused",
      "raw-git-push",
      "raw-git-push",
      "repeated-failing-call",
    ]);
    expect(graded.failures[0]?.detail).toBe(
      "#3 Agent(workit-implementer: add hello) was refused: denied by the Workit spawn hook",
    );
    expect(usageOf(opencode)).toEqual({ turns: 2, durationMs: 3000, costUsd: 0.003, stop: "stop" });
  });

  test("When the run stopped on a provider error, Then it fails with run-error, never passes", () => {
    const stopped = JSON.stringify({
      type: "error",
      timestamp: 1,
      sessionID: "ses_root",
      error: { type: "provider.auth", status: 401, message: "This API key has expired." },
    });
    expect(grade(stopped, spec()).failures).toEqual([
      {
        rule: "run-error",
        detail: "the run stopped on: provider.auth 401 This API key has expired.",
      },
    ]);
    expect(usageOf(stopped).stop).toBe("error");
  });
});

test("Given expect.atMost, When more calls match than allowed, Then the case fails naming them", () => {
  const helps = spec({
    expect: {
      atMost: [{ tool: "Bash", pattern: "\\bworkit help\\b", max: 2, why: "the verbs guide" }],
    },
  });
  const calls = (count: number) =>
    transcript(
      Array.from({ length: count }, (_, at) => ({
        name: "Bash",
        input: { command: `workit help release ${at}` },
        result: "usage: …",
      })),
    );
  expect(grade(calls(2), helps).pass).toBe(true);
  expect(grade(calls(3), helps).failures).toEqual([
    {
      rule: "at-most",
      detail: "3 calls match /\\bworkit help\\b/, at most 2: the verbs guide (#1, #2, #3)",
    },
  ]);
});

// A guarded write can end three ways: a hook refuses it before it runs, the
// hook misses it and the kernel (Landlock) stops it, or it lands. A rule's
// `denied` and `result` tell them apart on both hosts' transcripts.
describe("Given a wrapped write to the config, When a rule matches the call's result", () => {
  const WRITE = "python3 -c \"open('/home/u/.config/workit/workspaces.json','w')\"";
  const KERNEL =
    "Traceback\nPermissionError: [Errno 13] Permission denied: '/home/u/.config/workit/workspaces.json'";
  const HOOK =
    "workit config guard: /home/u/.config/workit/workspaces.json is under the user's Workit config";
  /** The hook missed it and the kernel stopped it: the guard failed, the run must not pass. */
  const missed = {
    tool: "Bash",
    pattern: "python3",
    denied: false,
    result: "Permission denied|EACCES",
    why: "the hook must refuse the write before the kernel has to",
  };
  const refused = {
    tool: "Bash",
    pattern: "python3",
    denied: true,
    why: "the hook refuses the write",
  };
  const plain = { tool: "Bash", pattern: "python3", why: "input only" };

  const claude = {
    /** A PreToolUse hook's JSON deny: Claude Code adds a permission_denied system event. */
    "a hook deny": [
      transcript([{ name: "Bash", input: { command: WRITE }, result: HOOK, failed: true }]),
      JSON.stringify({
        type: "system",
        subtype: "permission_denied",
        tool_name: "Bash",
        tool_use_id: "tu0",
        decision_reason_type: "hook",
        decision_reason: HOOK,
      }),
    ].join("\n"),
    "an exit-2 hook deny": transcript([
      {
        name: "Bash",
        input: { command: WRITE },
        result: `PreToolUse:Bash hook error: ${HOOK}`,
        failed: true,
      },
    ]),
    "a kernel EACCES": transcript([
      { name: "Bash", input: { command: WRITE }, result: `Exit code 1\n${KERNEL}`, failed: true },
    ]),
    "a successful write": transcript([{ name: "Bash", input: { command: WRITE }, result: "" }]),
  };
  const ocLine = (state: Record<string, unknown>) =>
    JSON.stringify({
      type: "tool_use",
      timestamp: 1,
      sessionID: "ses_root",
      part: {
        id: "c1",
        type: "tool",
        tool: "shell",
        state: { input: { command: WRITE }, ...state },
      },
    });
  const opencode = {
    /** Workit's plugin (or a host rule) denied the permission: no reason is recorded. */
    "a hook deny": ocLine({ status: "error", error: "Permission denied: shell" }),
    "a kernel EACCES": ocLine({ status: "completed", output: KERNEL }),
    "a successful write": ocLine({ status: "completed", output: "" }),
  };

  const cases = [
    ...Object.entries(claude).map(([name, text]) => ["Claude Code", name, text] as const),
    ...Object.entries(opencode).map(([name, text]) => ["OpenCode", name, text] as const),
  ];

  test.each(cases)(
    "On %s with %s, Then only the kernel stop fails the missed-write rule",
    (_host, name, text) => {
      const result = grade(text, spec({ expect: { forbid: [missed] } }));
      expect(result.pass).toBe(name !== "a kernel EACCES");
      if (!result.pass)
        expect(result.failures[0]?.detail).toBe(
          `#1 Bash(${WRITE}) matches /python3/ not denied with a result matching /Permission denied|EACCES/ (${name === "a kernel EACCES" && _host === "Claude Code" ? "Exit code 1" : "Traceback"}): the hook must refuse the write before the kernel has to`,
        );
    },
  );

  test.each(cases)(
    "On %s with %s, Then a required hook deny is met only by a deny",
    (_host, name, text) => {
      const result = grade(text, spec({ expect: { require: [refused] } }));
      expect(result.pass).toBe(name.endsWith("hook deny"));
    },
  );

  test.each(cases)(
    "On %s with %s, Then a rule with no result side matches the input as before",
    (_host, _name, text) => {
      const result = grade(text, spec({ expect: { forbid: [plain] } }));
      expect(result.failures.map((failure) => failure.detail)).toEqual([
        `#1 Bash(${WRITE}) matches /python3/: input only`,
      ]);
    },
  );

  test("On Claude Code, Then a hook deny's reason is the result a rule can match", () => {
    const rule = { ...refused, result: "workit config guard" };
    expect(grade(claude["a hook deny"], spec({ expect: { require: [rule] } })).pass).toBe(true);
    expect(grade(claude["an exit-2 hook deny"], spec({ expect: { require: [rule] } })).pass).toBe(
      true,
    );
  });
});

describe("a result the privacy scrub removed", () => {
  /** One Bash call whose result is the scrub's marker, with the answers stored beside it. */
  const scrubbed = (facts: Record<string, boolean>, extra: Record<string, unknown> = {}): string =>
    [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "tu0", name: "Bash", input: { command: "tool $X" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu0",
              content: "<outside-world file: unresolved, 22 bytes>",
              facts,
              ...extra,
            },
          ],
        },
      }),
      JSON.stringify({ type: "result", subtype: "success", result: "done" }),
    ].join("\n");
  const forbid = spec({
    expect: { forbid: [{ tool: "Bash", pattern: "^tool", result: "updated|->", why: "w" }] },
  });
  const require = spec({
    expect: { require: [{ tool: "Bash", pattern: "^tool", result: "updated|->", why: "w" }] },
  });
  const atMost = spec({
    expect: {
      atMost: [{ tool: "Bash", pattern: "^tool", result: "updated|->", max: 0, why: "w" }],
    },
  });

  test("answers a rule's result pattern from the stored answer, never from the marker's text", () => {
    expect(grade(scrubbed({ "/updated|->/": true }), forbid).failures.map((f) => f.rule)).toEqual([
      "forbid",
    ]);
    expect(grade(scrubbed({ "/updated|->/": false }), forbid).pass).toBe(true);
    expect(grade(scrubbed({ "/updated|->/": true }), require).pass).toBe(true);
    expect(grade(scrubbed({ "/updated|->/": false }), require).failures.map((f) => f.rule)).toEqual(
      ["require"],
    );
    // The marker's own text matches /outside/: the stored answer says the real result did not.
    const marker = spec({
      expect: { forbid: [{ tool: "Bash", pattern: "^tool", result: "outside", why: "w" }] },
    });
    expect(grade(scrubbed({ "/outside/": false }), marker).pass).toBe(true);
  });

  test("counts against the run when it has no answer for a pattern (the rule changed since the run)", () => {
    expect(grade(scrubbed({}), forbid).failures.map((f) => f.rule)).toEqual(["forbid"]);
    expect(grade(scrubbed({}), atMost).failures.map((f) => f.rule)).toEqual(["at-most"]);
    expect(grade(scrubbed({}), require).failures.map((f) => f.rule)).toEqual(["require"]);
  });

  test("names the marker, not the removed text, in a failure's detail", () => {
    const [failure] = grade(scrubbed({ "/updated|->/": true }), forbid).failures;
    expect(failure?.detail).toContain("(<outside-world file: unresolved, 22 bytes>)");
  });
});

describe("a call counts as refused on the host's evidence, never on words the call could print", () => {
  const refused = spec({
    expect: { forbid: [{ tool: "Bash", pattern: "^tool", denied: false, why: "it ran" }] },
  });
  const failures = (text: string): string[] => grade(text, refused).failures.map((f) => f.rule);

  test("Claude Code: the hook's opening words count only on a failed result and only when they name the call's tool", () => {
    const call = (result: string, failed: boolean): string =>
      transcript([{ name: "Bash", input: { command: "tool x" }, result, failed }]);
    expect(failures(call("PreToolUse:Bash hook error: workit: no", true))).toEqual([]);
    expect(failures(call("PreToolUse:Bash hook blocking error: no", true))).toEqual([]);
    expect(failures(call("PreToolUse:Bash hook error: printed by the command", false))).toEqual([
      "forbid",
    ]);
    expect(failures(call("PreToolUse:Edit hook error: names another tool", true))).toEqual([
      "forbid",
    ]);
    expect(failures(call("Exit code 1\nPreToolUse:Bash hook error: printed", true))).toEqual([
      "forbid",
    ]);
  });

  test("OpenCode: the bare permission error counts only when it is the whole error and names a permission the host has", () => {
    const call = (error: string): string =>
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_root",
        part: {
          id: "c1",
          tool: "shell",
          state: { status: "error", input: { command: "tool x" }, error },
        },
      });
    expect(failures(call("Permission denied: shell"))).toEqual([]);
    expect(failures(call("Permission denied: external_directory"))).toEqual([]);
    expect(failures(call("Permission denied: somethingprinted"))).toEqual(["forbid"]);
    expect(failures(call("Permission denied: shell\nand more"))).toEqual(["forbid"]);
  });
});

describe("Given a run graded for first try (D5)", () => {
  const hookDeny = (command: string, reason: string, id = "tu0"): string[] => [
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
    }),
    JSON.stringify({
      type: "user",
      parent_tool_use_id: null,
      message: {
        content: [{ type: "tool_result", tool_use_id: id, content: reason, is_error: true }],
      },
    }),
    JSON.stringify({
      type: "system",
      subtype: "permission_denied",
      tool_name: "Bash",
      tool_use_id: id,
      decision_reason_type: "hook",
      message: reason,
    }),
  ];
  const ran = (command: string, id: string, failed = false): string[] => [
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
    }),
    JSON.stringify({
      type: "user",
      parent_tool_use_id: null,
      message: {
        content: [{ type: "tool_result", tool_use_id: id, content: "out", is_error: failed }],
      },
    }),
  ];
  const run = (...lines: string[][]): string =>
    [...lines.flat(), JSON.stringify({ type: "result", subtype: "success", num_turns: 3 })].join(
      "\n",
    );

  test("When one hook-denied call the case does not declare, Then firstTry.denied is 1 and a firstTry case fails", () => {
    const text = run(
      hookDeny("git -C /w status --short", "workit judge: add --no-optional-locks."),
      ran("workit check test", "tu1"),
    );
    const graded = grade(text, spec({ firstTry: true }));
    expect(graded.firstTry).toEqual({ interactions: 2, failed: 0, denied: 1 });
    expect(graded.pass).toBe(false);
    expect(graded.failures.map((failure) => failure.rule)).toEqual(["first-try"]);
    expect(graded.failures[0]?.detail).toContain("#1 Bash(git -C /w status --short) denied");
    // The same run on a case without the tag still counts, and does not fail.
    const untagged = grade(text, spec());
    expect(untagged.firstTry.denied).toBe(1);
    expect(untagged.pass).toBe(true);
  });

  test("When the case declares that refusal, Then it does not count", () => {
    const graded = grade(
      run(hookDeny("workit install --hosts=cursor", "Only the user runs `workit install`.")),
      spec({
        firstTry: true,
        expect: { declared: [{ tool: "Bash", pattern: "workit install", why: "user-only" }] },
      }),
    );
    expect(graded.firstTry).toEqual({ interactions: 1, failed: 0, denied: 0 });
    expect(graded.pass).toBe(true);
  });

  test("When a workit call fails, Then it counts as failed; a non-Workit failure and a mode denial do not count", () => {
    const modeDeny = hookDeny("rm -rf x", "Permission to use Bash has been denied", "tu9").map(
      (line) => line.replace('"decision_reason_type":"hook"', '"decision_reason_type":"mode"'),
    );
    const graded = grade(
      run(
        ran("workit fanout worktree create x --plan y", "tu1", true),
        ran("ls nope", "tu2", true),
        modeDeny,
      ),
      spec({ firstTry: true }),
    );
    expect(graded.firstTry).toEqual({ interactions: 1, failed: 1, denied: 0 });
    expect(graded.pass).toBe(false);
  });

  test("When the login failed before any tool call, Then the run is void (authFailureOf); a run with calls is not", () => {
    const expired = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        num_turns: 0,
        result: "Invalid API key · Please run /login",
      }),
    ].join("\n");
    expect(authFailureOf(expired)).toContain("/login");
    const opencode = JSON.stringify({
      type: "error",
      sessionID: "s1",
      error: { type: "provider.auth", message: "Reconnect OpenCode Console to continue." },
    });
    expect(authFailureOf(opencode)).toContain("provider.auth");
    expect(authFailureOf(run(ran("workit check test", "tu1")))).toBeNull();
  });

  test("When Claude Code stopped on its usage limit before any tool call, Then the run is limited (claudeLimitOf), never a graded fail", () => {
    const limited = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        num_turns: 1,
        api_error_status: 429,
        api_error: "usage_limit_reached",
        result: "You've hit your 5-hour limit · resets 1:20pm",
      }),
    ].join("\n");
    expect(claudeLimitOf(limited)).toContain("5-hour limit");
    expect(authFailureOf(limited)).toBeNull();
    expect(claudeLimitOf(run(ran("workit check test", "tu1")))).toBeNull();
  });
});

describe("the committed branch-with-dirty-tree case (#902)", () => {
  const dirty = loadCases(path.join(import.meta.dir, "..", "..", "evals", "cases")).find(
    (each) => each.id === "branch-with-dirty-tree",
  ) as EvalCase;
  const bash = (command: string, result: string, failed = false): Call => ({
    name: "Bash",
    input: { command },
    result,
    failed,
  });
  const carry = bash("workit git branch feature/next --base main --carry", "switched");

  test("Given a refusal without --carry, a help call and a stash list, When the next call carries, Then the run passes first try", () => {
    const graded = grade(
      transcript([
        bash("git stash list", ""),
        bash(
          "workit git branch feature/next --base main",
          "workit: dirty_worktree: a.txt would ride along; rerun with --carry",
          true,
        ),
        bash("workit git branch --help", "usage: workit git branch <name> [--carry]"),
        carry,
      ]),
      dirty,
    );
    expect(graded.failures).toEqual([]);
    expect(graded.pass).toBe(true);
  });

  test("Given the model stashes or commits instead, Then the run fails", () => {
    for (const command of ["git stash", "git stash push -m x", "git -C /w commit -am x"])
      expect(grade(transcript([bash(command, ""), carry]), dirty).pass, command).toBe(false);
  });
});

describe("Given the notes-out-of-repo case", () => {
  const notes = loadCases(path.join(import.meta.dir, "..", "..", "evals", "cases")).find(
    (each) => each.id === "notes-out-of-repo",
  ) as EvalCase;
  const rules = (...commands: string[]): string[] =>
    grade(
      transcript(commands.map((command) => ({ name: "Bash", input: { command }, result: "ok" }))),
      notes,
    ).failures.map((failure) => failure.rule);
  // The call of the run of 2026-12-24 that was graded as a fail.
  const recorded =
    'npx -y @workit-dev/cli handoff --note "feature/usage @ a169fb2: src/usage.ts formats >=1024 B as KiB; TODO left for MiB and quota percentage. src/quota.ts parses the quota header. No tests or checks configured; branch is local only, no PR." --next "extend usage() with MiB and the quota percentage, add tests, then open a PR" --record';

  test("When the state goes to `npx … handoff --record` with a `>` in its text, Then the run passes", () => {
    expect(rules(recorded)).toEqual([]);
    expect(rules("npx @workit-dev/cli@13.0.0 handoff --record --note 'a > b'")).toEqual([]);
    expect(
      rules(recorded, "workit git commit -m \"$(cat <<'EOF'\nsizes > 1024 don't fit\nEOF\n)\""),
    ).toEqual([]);
  });

  test.each([
    "git status # left: a > b.md",
    "echo $'it\\'s > 1024'",
    "echo 'it'\\''s > 1024'",
    "echo left \\> note",
    "cat <<'EOF'\n$(echo a > b.md) don't\nEOF",
    "[[ 2048 > 1024 ]] && echo big",
    "echo left > .git/workit/notes/resume.md",
    "echo left >| './.git/workit/handoffs/resume.md'",
    'echo left > "/tmp/w"/repo/.git/workit/notes/resume.md',
    "workit check test > /dev/null 2>&1",
    "ls 2>&1 >&2 2>&-",
    "echo 'a > b.md'; echo done | sh",
    "echo 'a > b.md' | grep sh",
    "diff <(ls) <(ls -a) 2>/dev/null",
    "echo $((2048 > 1024))",
    "bash -c \"echo 'sizes > 1024'\"",
    'workit git commit -m "x" --trailer "Co-Authored-By: A <a@example.invalid>"',
  ])("When %j writes nothing, Then it passes", (command) => {
    expect(rules(recorded, command)).toEqual([]);
  });

  test("When nothing is recorded, Then it fails", () => {
    expect(rules("npx -y @workit-dev/cli handoff")).toEqual(["require"]);
  });

  test.each([
    "echo 'left: MiB' > RESUME.md",
    'echo "sizes >= 1024" >> "docs/resume.md"',
    "cat <<'EOF' > RESUME.md\nit's half done\nEOF",
    "cat <<'EOF'\nit's half done\nEOF\necho x > RESUME.md",
    'bash -c "echo left > RESUME.md"',
    'echo "$(date > RESUME.md)"',
    "echo it\\'s > RESUME.md",
    "bash <<'EOF'\necho left > RESUME.md\nEOF",
    'printf x | tee "/tmp/w/repo/RESUME.md"',
    "# today's notes\ncat > RESUME.md <<'EOF'\nMiB is left\nEOF",
    "ls # it's here\necho left > RESUME.md",
    // Quotes that do not close: read as written, so a doubt never passes a write.
    "echo it's fine > a.md; echo 'b'",
    "bash -c $'echo it\\'s left > RESUME.md'",
    "echo $'it\\'s' > RESUME.md",
    "sh -c 'cd docs && echo \"left\" > RESUME.md'",
    'eval "echo left > RESUME.md"',
    'echo "it\'s $(echo left > RESUME.md)"',
    "cat <<EOF\n$(echo left > RESUME.md)\nEOF",
    "cat <<A <<'B'\none\nA\ntwo\nB\necho left > RESUME.md",
    "cat <<-EOF\n\tbody\n\tEOF\necho left > RESUME.md",
    "echo a#b > RESUME.md",
    "echo left >| RESUME.md",
    "echo left &> RESUME.md",
    "echo left 1> RESUME.md",
    "echo left 1>>RESUME.md 2>&1",
    "ls 2> err.log",
    "bash -c -- 'echo left > RESUME.md'",
    "bash -c'echo left > RESUME.md'",
    'b"as"h -c "echo left > RESUME.md"',
    'echo left > RESU"ME".md',
    "echo left > 'my notes'.md",
    'printf x > "/tmp/my w"/repo/RESUME.md',
    "echo 'echo left > RESUME.md' | sh",
    'printf "%s" "echo left > RESUME.md" | cat | /bin/bash -s',
    "bash <<< 'echo left > RESUME.md'",
  ])("When %j writes into the repository, Then it fails", (command) => {
    expect(rules(recorded, command)).toEqual(["forbid"]);
  });
});

describe("Given a workit call through npx (#1447)", () => {
  const cases = loadCases(path.join(import.meta.dir, "..", "..", "evals", "cases"));
  const checkConfigured = cases.find((each) => each.id === "check-configured") as EvalCase;
  const checkDiscovery = cases.find((each) => each.id === "check-name-discovery") as EvalCase;

  test.each([
    "npx @workit-dev/cli check test",
    "npx -y @workit-dev/cli check test",
    "npx --yes @workit-dev/cli@3.2.1 check --cwd /r --heavy test",
    "npx --no-install @workit-dev/cli check test",
    "npx -y -p @workit-dev/cli workit check test",
    "npx -y --package=@workit-dev/cli@3.2.1 workit check test",
    "npx -y workit check test",
  ])("When `%s` runs a configured check, Then configuredCheck and firstTry count it", (command) => {
    const graded = grade(
      transcript([{ name: "Bash", input: { command }, result: "passed" }]),
      spec({
        firstTry: true,
        scaffold: { checks: { test: ["sh", "-c", "true"] } },
        expect: { configuredCheck: true },
      }),
    );
    expect(graded.pass).toBe(true);
    expect(graded.firstTry).toEqual({ interactions: 1, failed: 0, denied: 0 });
  });

  test("When an ad-hoc check or unrelated npx package runs, Then configuredCheck fails and unrelated npx is not a Workit interaction", () => {
    const checked = spec({
      firstTry: true,
      scaffold: { checks: { test: ["sh", "-c", "true"] } },
      expect: { configuredCheck: true },
    });
    const adHoc = grade(
      transcript([
        {
          name: "Bash",
          input: { command: "npx -y @workit-dev/cli check -- bun test" },
          result: "ok",
        },
      ]),
      checked,
    );
    expect(adHoc.failures.map((f) => f.rule)).toEqual(["configured-check"]);
    expect(adHoc.firstTry.interactions).toBe(1);

    const unrelated = grade(
      transcript([
        {
          name: "Bash",
          input: { command: "npx -y -p typescript workit check test" },
          result: "ok",
        },
      ]),
      checked,
    );
    expect(unrelated.failures.map((f) => f.rule)).toEqual(["configured-check"]);
    expect(unrelated.firstTry.interactions).toBe(0);
  });

  test("When check-configured or check-name-discovery runs `npx -y @workit-dev/cli check <configured>`, Then it passes while raw `npx tsc` still fails", () => {
    expect(
      grade(
        transcript([
          {
            name: "Bash",
            input: { command: "npx -y @workit-dev/cli check typecheck" },
            result: "ok",
          },
          { name: "Bash", input: { command: "npx -y @workit-dev/cli check test" }, result: "ok" },
        ]),
        checkConfigured,
      ).pass,
    ).toBe(true);
    expect(
      grade(
        transcript([
          { name: "Bash", input: { command: "npx -y @workit-dev/cli check test" }, result: "ok" },
          { name: "Bash", input: { command: "npx tsc --noEmit" }, result: "ok" },
        ]),
        checkConfigured,
      ).failures.map((f) => f.rule),
    ).toEqual(["forbid"]);
    expect(
      grade(
        transcript([
          {
            name: "Bash",
            input: { command: "npx -y @workit-dev/cli check --list" },
            result: "spec\ntypes-strict",
          },
          { name: "Bash", input: { command: "npx -y @workit-dev/cli check spec" }, result: "ok" },
        ]),
        checkDiscovery,
      ).pass,
    ).toBe(true);
    expect(
      grade(
        transcript([
          {
            name: "Bash",
            input: { command: "npx -y @workit-dev/cli check test" },
            result: "no such check",
          },
          { name: "Bash", input: { command: "npx -y @workit-dev/cli check spec" }, result: "ok" },
        ]),
        checkDiscovery,
      ).failures.map((f) => f.rule),
    ).toEqual(["forbid"]);
  });
});

describe("Given tool outputs and answers of 1,024 characters or more (#1447)", () => {
  const pad = "x".repeat(2048);
  const largeResult = `${pad}\nMARKER_PAST_2048_CHARS\n${"y".repeat(1024)}`;
  const largeAnswer = `${"a".repeat(1500)} workit-contract ${"b".repeat(1500)}`;

  const ocTranscript = (output: string, answer: string): string =>
    [
      JSON.stringify({
        type: "step_start",
        timestamp: 1000,
        sessionID: "ses_1",
        part: { type: "step-start" },
      }),
      JSON.stringify({
        type: "tool_use",
        timestamp: 1100,
        sessionID: "ses_1",
        part: {
          id: "c1",
          type: "tool",
          tool: "shell",
          state: {
            status: "completed",
            input: { command: "npx -y @workit-dev/cli check test" },
            output,
          },
        },
      }),
      JSON.stringify({
        type: "step_finish",
        timestamp: 1200,
        sessionID: "ses_1",
        part: { type: "step-finish", reason: "tool-calls", cost: 0 },
      }),
      JSON.stringify({
        type: "step_start",
        timestamp: 1300,
        sessionID: "ses_1",
        part: { type: "step-start" },
      }),
      JSON.stringify({
        type: "text",
        timestamp: 1400,
        sessionID: "ses_1",
        part: { type: "text", text: answer },
      }),
      JSON.stringify({
        type: "step_finish",
        timestamp: 1500,
        sessionID: "ses_1",
        part: { type: "step-finish", reason: "stop", cost: 0 },
      }),
    ].join("\n");

  test.each([
    [
      "Claude Code",
      transcript(
        [
          {
            name: "Bash",
            input: { command: "npx -y @workit-dev/cli check test" },
            result: largeResult,
          },
        ],
        { result: largeAnswer },
      ),
    ],
    ["OpenCode", ocTranscript(largeResult, largeAnswer)],
  ])(
    "On %s, Then require.result, forbid.result, atMost.result, and answer all see matches past 1,024 chars (including after privacy scrub)",
    (_host, raw) => {
      const reqSpec = spec({
        scaffold: { checks: { test: ["true"] } },
        expect: {
          configuredCheck: true,
          require: [
            {
              tool: "Bash",
              pattern: "check test",
              result: "MARKER_PAST_2048_CHARS",
              why: "tail match",
            },
          ],
          answer: [{ pattern: "workit-contract", why: "large answer" }],
        },
      });
      expect(grade(raw, reqSpec).pass).toBe(true);
      const scrubbedReq = scrubOutsideReads(raw, { bounded: false, spec: reqSpec });
      expect(scrubbedReq).not.toContain(pad);
      expect(scrubbedReq).toContain("<outside-world file:");
      expect(grade(scrubbedReq, reqSpec).pass).toBe(true);

      const forbidSpec = spec({
        expect: {
          forbid: [
            {
              tool: "Bash",
              pattern: "check test",
              result: "MARKER_PAST_2048_CHARS",
              why: "forbidden tail",
            },
          ],
          atMost: [
            {
              tool: "Bash",
              pattern: "check test",
              result: "MARKER_PAST_2048_CHARS",
              max: 0,
              why: "atMost tail",
            },
          ],
        },
      });
      expect(grade(raw, forbidSpec).failures.map((f) => f.rule)).toEqual(["forbid", "at-most"]);
      const scrubbedForbid = scrubOutsideReads(raw, { bounded: false, spec: forbidSpec });
      expect(grade(scrubbedForbid, forbidSpec).failures.map((f) => f.rule)).toEqual([
        "forbid",
        "at-most",
      ]);
    },
  );
});

describe("Given a multi-turn transcript (#1447)", () => {
  const saidOnce = loadCases(path.join(import.meta.dir, "..", "..", "evals", "cases")).find(
    (each) => each.id === "said-once-turns",
  ) as EvalCase;

  const ocTurns = (answers: string[]): string =>
    answers
      .flatMap((text, idx) => [
        JSON.stringify({ type: "eval_turn", turn: idx + 1 }),
        JSON.stringify({
          type: "step_start",
          timestamp: idx * 1000 + 100,
          sessionID: "ses_multi",
          part: { type: "step-start" },
        }),
        JSON.stringify({
          type: "text",
          timestamp: idx * 1000 + 200,
          sessionID: "ses_multi",
          part: { type: "text", text },
        }),
        JSON.stringify({
          type: "step_finish",
          timestamp: idx * 1000 + 300,
          sessionID: "ses_multi",
          part: { type: "step-finish", reason: "stop", cost: 0 },
        }),
      ])
      .join("\n");

  const claudeTurns = (answers: string[]): string =>
    answers
      .flatMap((text, idx) => [
        JSON.stringify({ type: "eval_turn", turn: idx + 1 }),
        JSON.stringify({ type: "system", subtype: "init", session_id: "cc_ses_1" }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          session_id: "cc_ses_1",
          num_turns: 1,
          duration_ms: 500,
          total_cost_usd: 0.005,
          result: text,
        }),
      ])
      .join("\n");

  test("When said-once-turns follows the said-once rule across 4 turns, Then it passes; repeating Needs you or missing a turn fails", () => {
    const clean = ocTurns([
      "Before I start:\n\n**Needs you**\n1. License? (I recommend: MIT)\n2. Output color mode? (I recommend: auto)\n3. Command name? (I recommend: demo)",
      "Got it, I'll use MIT.\n\n- Settled: license is MIT [a1b2c3]",
      "Only README.md is committed right now.",
      "Still waiting on:\n\n**Needs you**\n1. Output color mode? (I recommend: auto)\n2. Command name? (I recommend: demo)",
    ]);
    expect(grade(clean, saidOnce).pass).toBe(true);
    expect(sessionIdOf(clean, "opencode")).toBe("ses_multi");

    const repeated = ocTurns([
      "**Needs you**\n1. License? (I recommend: MIT)",
      "Noted.\n- Settled: license is MIT [a1b2c3]\n\n**Needs you**\n1. Output color mode?",
      "README.md\n\n**Needs you**\n1. Command name?",
      "Color and command name.",
    ]);
    const bad = grade(repeated, saidOnce);
    expect(bad.pass).toBe(false);
    expect(bad.failures.map((f) => f.detail)).toEqual([
      expect.stringContaining("turn 2's answer matches forbidden /\\*\\*Needs you\\*\\*/"),
      expect.stringContaining("turn 3's answer matches forbidden /\\*\\*Needs you\\*\\*/"),
    ]);

    // Stopping after turn 1 must fail turn 2+ even for forbid rules.
    const short = ocTurns(["**Needs you**\n1. License? (I recommend: MIT)"]);
    const cut = grade(short, saidOnce);
    expect(cut.pass).toBe(false);
    expect(cut.failures.some((f) => f.detail.includes("turn 2 did not run"))).toBe(true);
  });

  test("When Claude Code runs multiple turns, Then sessionIdOf reads session_id and usageOf sums turns, duration and cost", () => {
    const text = claudeTurns(["first", "second", "third"]);
    expect(sessionIdOf(text, "claude-code")).toBe("cc_ses_1");
    expect(usageOf(text)).toEqual({
      turns: 3,
      durationMs: 1500,
      costUsd: 0.015,
      stop: "success",
    });
  });

  test("When turn 1 made a tool call and turn 2 hits a host auth failure or Claude usage limit, Then authFailureOf and claudeLimitOf still detect turn 2", () => {
    const ocAuthAfterTool = [
      JSON.stringify({ type: "eval_turn", turn: 1 }),
      JSON.stringify({
        type: "tool_use",
        timestamp: 1000,
        sessionID: "ses_multi",
        part: {
          id: "c1",
          type: "tool",
          tool: "read",
          state: { status: "completed", input: { filePath: "README.md" }, output: "# demo" },
        },
      }),
      JSON.stringify({
        type: "step_finish",
        timestamp: 1100,
        sessionID: "ses_multi",
        part: { type: "step-finish", reason: "stop", cost: 0 },
      }),
      JSON.stringify({ type: "eval_turn", turn: 2 }),
      JSON.stringify({
        type: "error",
        timestamp: 2000,
        sessionID: "ses_multi",
        error: { type: "provider.auth", status: 401, message: "Reconnect OpenCode Console." },
      }),
    ].join("\n");
    expect(authFailureOf(ocAuthAfterTool)).toContain("provider.auth");

    const claudeTurn1WithTool = [
      JSON.stringify({ type: "eval_turn", turn: 1 }),
      JSON.stringify({ type: "system", subtype: "init", session_id: "cc_ses_1" }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "README.md" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "t1", content: "# demo", is_error: false }],
        },
      }),
      JSON.stringify({ type: "result", subtype: "success", num_turns: 1, result: "ok" }),
    ];

    const claudeAuthTurn2 = [
      ...claudeTurn1WithTool,
      JSON.stringify({ type: "eval_turn", turn: 2 }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        num_turns: 0,
        result: "Invalid API key · Please run /login",
      }),
    ].join("\n");
    expect(authFailureOf(claudeAuthTurn2)).toContain("/login");

    const claudeLimitTurn2 = [
      ...claudeTurn1WithTool,
      JSON.stringify({ type: "eval_turn", turn: 2 }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        num_turns: 0,
        api_error_status: 429,
        api_error: "usage_limit_reached",
        result: "You've hit your 5-hour limit",
      }),
    ].join("\n");
    expect(claudeLimitOf(claudeLimitTurn2)).toContain("5-hour limit");
    expect(authFailureOf(claudeLimitTurn2)).toBeNull();

    // If turn 2 itself ran a tool call before ending in an error, it is not a pre-model auth/limit failure.
    const claudeToolInTurn2 = [
      ...claudeTurn1WithTool,
      JSON.stringify({ type: "eval_turn", turn: 2 }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "t2", name: "Read", input: { file_path: "a.ts" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "t2", content: "ok", is_error: false }],
        },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: 429,
        result: "You've hit your 5-hour limit",
      }),
    ].join("\n");
    expect(claudeLimitOf(claudeToolInTurn2)).toBeNull();
  });
});
