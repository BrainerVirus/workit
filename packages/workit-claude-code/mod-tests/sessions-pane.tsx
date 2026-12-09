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
  requestId: "workit-sessions",
  props: {
    title: "Workit sessions",
    isFocused: false,
    bodyColumns: 100,
    placement: "dock",
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const;

test("/workit-sessions lists what workit sessions list --json printed", async ($, on) => {
  const ran: string[][] = [];
  on("command.register", () => ({ value: { command: "workit-sessions" } }));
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
  await $.command.run({ command: "workit-sessions" });
  expect(ran).toEqual([["/plugin/bin/workit", "sessions", "list", "--json"]]);

  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await $.ui.mount({ ...PANE, surface });
    const row = await ui.find({ type: "Text", text: /lead-session-1/ });
    expect(row?.text).toContain("feature/pane");
    await ui.unmount();
  }
});

test("a failed CLI run shows its error in the pane", async ($, on) => {
  on("command.register", () => ({ value: { command: "workit-sessions" } }));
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
  await $.command.run({ command: "workit-sessions" });
  const ui = await $.ui.mount({ ...PANE, surface: "terminal" });
  expect((await ui.find({ type: "Text", text: /unreadable/ }))?.text).toBe("state dir unreadable");
  await ui.unmount();
});
