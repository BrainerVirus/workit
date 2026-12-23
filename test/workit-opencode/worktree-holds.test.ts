// The table of `holds`: a worker's row and what the host says of its child,
// and why the worktree is kept from the next launch (null: it is free).
import { expect, test } from "bun:test";
import type { TaskRecord } from "@/packages/workit-core/src/core";
import {
  holds,
  leaseLine,
  withLease,
  withoutLeases,
} from "@/packages/workit-opencode/src/v2/worktree-holds";

type Row = TaskRecord["workers"][number];
type Facts = Parameters<typeof holds>[1];

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const row = (
  state: string,
  lines: string[] = [],
  { role = "implementer", host = "opencode" } = {},
) =>
  ({
    id: "worker",
    recordedAt: new Date(NOW - MINUTE).toISOString(),
    data: {
      state,
      session: state === "assigned" ? null : { kind: "host", host, handle: "ses_a" },
      assignment: { role, scope: { description: ["WORKTREE: /w", ...lines].join("\n") } },
    },
  }) as unknown as Row;

/** A message sent `ago` ms ago, when the host showed the run that began at 5. */
const sent = (ago: number, callID = "call_1") => leaseLine({ callID, at: NOW - ago, busy: 5 });
const launching = (ago: number) => `LAUNCHING: call_0 ${NOW - ago} auto /w`;

const RUNS = { running: true, busy: NOW - 1000 };
const IDLE = { running: false, busy: 5 };
const LATER = { running: false, busy: 6 };
const DEAD = { running: true, busy: NOW - 4 * HOUR };
/** It began 10 minutes ago; the row was stopped one minute ago. */
const OLD = { running: true, busy: NOW - 10 * MINUTE, updated: NOW - 9 * MINUTE };
const open = new Map([["call_1", { open: true }]]);
const known = new Map(["call_1", "call_2"].map((id) => [id, { open: false }]));

const table: [string, Row, Omit<Facts, "now">, ReturnType<typeof holds>][] = [
  ["running, host silent", row("running"), { child: null }, "row"],
  ["running, child idle", row("running"), { child: IDLE }, null],
  ["running, child busy", row("running"), { child: RUNS }, "row"],
  ["running, no time.busy (before 2.2.2)", row("running"), { child: {} }, "row"],
  [
    "running, busy and silent for 4 hours",
    row("running"),
    { child: DEAD, serverStart: NOW - HOUR },
    null,
  ],
  [
    "running, a message waits",
    row("running", [sent(MINUTE)]),
    { child: IDLE, calls: known },
    "call",
  ],
  [
    "a line of 3.3.0",
    row("running", ["RUN: 2", "CONTINUING CALL: late:call_1"]),
    { child: IDLE },
    null,
  ],
  [
    "running, silent for 4 hours, begun by this server",
    row("running"),
    { child: DEAD, serverStart: NOW - 5 * HOUR },
    "row",
  ],
  [
    "stopped, silent for 4 hours, begun by this server",
    row("stopped"),
    { child: DEAD, serverStart: NOW - 5 * HOUR },
    "busy",
  ],
  [
    "a subagent below, silent for 4 hours, begun by this server",
    row("stopped"),
    { child: { ...IDLE, below: [DEAD] }, serverStart: NOW - 5 * HOUR },
    "below",
  ],
  ["unknown state", row("unknown"), { child: null }, "row"],
  ["stopped, host silent", row("stopped", [sent(0)]), { child: null, calls: open }, null],
  ["stopped, no time.busy (before 2.2.2)", row("stopped", [sent(0)]), { child: {} }, null],
  ["stopped, child idle", row("stopped"), { child: IDLE }, null],
  ["stopped, child busy", row("stopped"), { child: RUNS }, "busy"],
  ["busy and silent for 4 hours", row("stopped"), { child: DEAD, serverStart: NOW - HOUR }, null],
  [
    "busy for 4 hours, changed a minute ago",
    row("stopped"),
    { child: { ...DEAD, updated: NOW - MINUTE } },
    "busy",
  ],
  ["a row of Claude Code", row("stopped", [], { host: "claude-code" }), { child: RUNS }, null],
  ["a row of Codex", row("stopped", [], { host: "codex" }), { child: RUNS }, null],
  ["a running row of Codex", row("running", [], { host: "codex" }), { child: null }, "row"],
  [
    "a message, no run since",
    row("stopped", [sent(MINUTE)]),
    { child: IDLE, calls: known },
    "call",
  ],
  [
    "a message whose run began and ended",
    row("stopped", [sent(MINUTE)]),
    { child: LATER, calls: known },
    null,
  ],
  [
    "a call with no result yet, beside an older message's run",
    row("stopped", [sent(MINUTE)]),
    { child: LATER, calls: open },
    "call",
  ],
  [
    "a message of 9 minutes ago",
    row("stopped", [sent(9 * MINUTE)]),
    { child: IDLE, calls: known },
    "call",
  ],
  [
    "a message of 11 minutes ago",
    row("stopped", [sent(11 * MINUTE)]),
    { child: IDLE, calls: open },
    null,
  ],
  [
    "one of two messages too old",
    row("stopped", [sent(11 * MINUTE), sent(MINUTE, "call_2")]),
    { child: IDLE, calls: known },
    "call",
  ],
  [
    "a message from before a reload, half a second ago",
    row("stopped", [sent(500)]),
    { child: IDLE },
    "call",
  ],
  [
    "a message from before a reload, two seconds ago",
    row("stopped", [sent(2000)]),
    { child: IDLE },
    null,
  ],
  ["a subagent below runs", row("stopped"), { child: { ...IDLE, below: [LATER, RUNS] } }, "below"],
  [
    "a run from a dead server, cancelled since",
    row("stopped"),
    { child: OLD, serverStart: NOW - 2 * MINUTE },
    null,
  ],
  [
    "a run from before this server, a step since the cancel",
    row("stopped"),
    { child: { ...OLD, updated: NOW - 30_000 }, serverStart: NOW - 2 * MINUTE },
    "busy",
  ],
  [
    "a run this server began, no step since the cancel",
    row("stopped"),
    { child: OLD, serverStart: NOW - HOUR },
    "busy",
  ],
  [
    "a subagent below left by a dead server",
    row("stopped"),
    { child: { ...IDLE, below: [OLD] }, serverStart: NOW - 2 * MINUTE },
    null,
  ],
  ["a closed task, child idle", row("running", [sent(0)]), { child: IDLE, closed: true }, null],
  ["a closed task, child busy", row("stopped"), { child: RUNS, closed: true }, "busy"],
  ["a reviewer at work", row("running", [], { role: "reviewer" }), { child: RUNS }, null],
  ["assigned, not launched", row("assigned"), { child: null }, null],
  [
    "launched 9 minutes ago",
    row("assigned", [launching(9 * MINUTE)]),
    { child: null },
    "launching",
  ],
  ["launched 11 minutes ago", row("assigned", [launching(11 * MINUTE)]), { child: null }, null],
  [
    "launched 11 minutes ago, child seen",
    row("assigned", [launching(11 * MINUTE)]),
    { child: null, seen: true },
    "launching",
  ],
];

for (const [name, entry, facts, why] of table)
  test(`Given ${name}, Then the worktree is ${why === null ? "free" : `held: ${why}`}`, () => {
    expect(holds(entry, { now: NOW, ...facts })).toBe(why);
  });

test("Given a row with a message, When another is sent and the first one fails, Then only the second is left beside the lead's own lines", () => {
  const first = withLease(row("stopped", ["Only src/."]), {
    callID: "call_1",
    at: Date.now(),
    busy: 5,
  });
  const both = withLease(first, { callID: "call_2", at: Date.now(), busy: 5 });
  const left = withoutLeases(both, ({ callID }) => callID === "call_1");
  expect(left.data.assignment.scope.description.split("\n")).toEqual([
    "WORKTREE: /w",
    "Only src/.",
    expect.stringMatching(/^CONTINUING CALL: hold:\d+:5:call_2$/u),
  ]);
});
