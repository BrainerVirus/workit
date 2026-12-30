// The mod's engine test, run by test/workit-claude-code/sessions-pane.test.ts
// through `claude plugin test` on a temp copy of the plugin, where it is named
// hooks/sessions-pane.test.tsx (not that name here: bun and tsc would load it).
import { expect, test } from "claude-code/testing";

const SESSIONS = JSON.stringify({
  ok: true,
  code: "ok",
  data: {
    sessions: [
      {
        host: "claude-code",
        id: "lead-session-1",
        subagent: false,
        updatedMs: Date.now(),
        model: "opus",
        branch: "feature/pane",
        toolCalls: 7,
      },
    ],
  },
});

const PANE = {
  plugin: "workit",
  component: "Pane",
  requestId: "wk-sessions",
  props: {
    title: "Workit sessions",
    isFocused: false,
    bodyColumns: 100,
    placement: "dock",
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const;

test("/wk-sessions lists what workit sessions list --json printed", async ($, on) => {
  const ran: string[][] = [];
  on("command.register", () => ({ value: { command: "wk-sessions" } }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("process.hookEnv", () => ({ value: { CLAUDE_PLUGIN_ROOT: "/plugin" } }));
  on("process.run", (_, e) => {
    ran.push([...e.argv]);
    return {
      value: {
        exitCode: 0,
        stdout: SESSIONS,
        stderr: "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });

  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await $.command.run({ command: "wk-sessions" });
  expect(ran).toEqual([["/plugin/bin/workit", "sessions", "list", "--json"]]);

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount({ ...PANE, surface });
    const row = await ui.find({ type: "Text", text: /lead-session-1/ });
    expect(row?.text).toContain("feature/pane");
    await ui.unmount();
  }
});

test("a failed CLI run shows its error in the pane", async ($, on) => {
  on("command.register", () => ({ value: { command: "wk-sessions" } }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("process.hookEnv", () => ({ value: { CLAUDE_PLUGIN_ROOT: "/plugin" } }));
  on("process.run", () => ({
    value: {
      exitCode: 1,
      stdout: JSON.stringify({ ok: false, error: "state dir unreadable" }),
      stderr: "",
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }));

  await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
  await $.command.run({ command: "wk-sessions" });
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" });
  expect((await ui.find({ type: "Text", text: /unreadable/ }))?.text).toBe("state dir unreadable");
  await ui.unmount();
});

for (const refuses of [false, true])
  test(`the names up to 5.0.1 ${refuses ? "are refused, and the new ones stand" : "work, and no menu lists them"}`, async ($, on) => {
    const listed: string[] = [];
    const hidden: string[] = [];
    const opened: string[] = [];
    on("command.register", (_, e) => {
      if (e.isHidden && refuses) throw new Error("unknown key isHidden");
      (e.isHidden ? hidden : listed).push(e.name);
      return { value: { command: e.name } };
    });
    on("ui.open", (_, e) => {
      opened.push(e.id);
      return { value: { isPlaced: true } };
    });
    on("session.start", (_, e) => ({ cwd: e.cwd }));
    on("process.hookEnv", () => ({ value: { CLAUDE_PLUGIN_ROOT: "/plugin" } }));
    on("process.run", () => ({
      value: {
        exitCode: 0,
        stdout: SESSIONS,
        stderr: "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }));

    await $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
    expect(listed).toEqual(["wk-sessions", "wk-catch-up"]);
    expect(hidden).toEqual(refuses ? [] : ["workit-sessions", "workit-catch-up"]);
    if (refuses) return;
    await $.command.run({ command: "workit-sessions" });
    expect(opened).toEqual(["wk-sessions"]);
  });
