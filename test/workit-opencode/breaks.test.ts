// A long session on OpenCode tidies up once per moment, never in the person's
// way (docs/specs/smart-breaks.md). The events are the ones 2.6.7 sends.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeBreakMode, type BreakMode } from "@/packages/workit-core/src/breaks";
import { appendObserved } from "@/packages/workit-core/src/ledger";
import { LEAD, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";
import { checkpoint, fakeHost, textOf, user } from "./fake-host";

const MODEL = { id: "opus", providerID: "claude-agent" };
const stops: (() => void)[] = [];
const before = { config: process.env.WORKIT_CONFIG_DIR, legacy: process.env.WORKIT_CONFIG };
beforeEach(() => {
  delete process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), "workit-breaks-"));
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  cleanup();
  if (before.config === undefined) delete process.env.WORKIT_CONFIG_DIR;
  else process.env.WORKIT_CONFIG_DIR = before.config;
  if (before.legacy !== undefined) process.env.WORKIT_CONFIG = before.legacy;
});

type Host = Awaited<ReturnType<typeof fakeHost>>;
const boot = async (
  root: string,
  mode: BreakMode | null = "auto",
  known?: Parameters<typeof fakeHost>[3],
): Promise<Host> => {
  if (mode) writeBreakMode(mode, null);
  const host = await fakeHost(root, LEAD, MODEL, known);
  stops.push(host.stop);
  return host;
};
const used = (tokens: number) => ({
  input: 10,
  output: 90,
  reasoning: 0,
  cache: { read: tokens - 100, write: 0 },
});
const answer = (tokens: number, created: number) => ({
  type: "assistant",
  model: MODEL,
  tokens: used(tokens),
  time: { created },
});
/** One run of `tokens` that the person's message, `typed` ms ago, may have started. */
const run = async (host: Host, tokens: number, typed?: number): Promise<void> => {
  const now = Date.now();
  await host.emit("session.execution.started", { sessionID: LEAD });
  if (typed !== undefined) host.state.stored.push({ type: "user", time: { created: now - typed } });
  host.state.stored.push(answer(tokens, now));
  host.state.time = { created: 1, updated: now, busy: now - 5, idle: now };
  await host.emit("session.step.ended", { sessionID: LEAD, tokens: used(tokens) });
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await Bun.sleep(60);
};
/** The host carries out the compaction that was asked for. */
const compacted = async (host: Host, id = "msg_c"): Promise<void> => {
  const now = Date.now();
  host.state.stored = [{ type: "compaction", id, status: "completed", time: { created: now } }];
  host.state.time = { created: 1, updated: now, busy: now - 5, idle: now };
  await host.emit("session.execution.started", { sessionID: LEAD });
  await host.emit("session.compaction.ended", {
    sessionID: LEAD,
    text: "## Objective\n- Probe",
    tokens: { ...used(410_000), output: 9_000 },
  });
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await Bun.sleep(60);
};

test("Given `auto` and a large session, Then it is compacted once, the person sees two lines after it, and in the next 20 requests nothing further is taken away: also over a restart, a long idle time and a message in the middle of a run", async () => {
  const { root } = standingRepo();
  let host = await boot(root);
  await run(host, 410_000, 600_000);
  expect(host.state.compacted).toEqual([{ sessionID: LEAD, delivery: "queue" }]);
  // A notice that waits beside a compaction would start a model turn.
  expect(host.state.sent).toEqual([]);
  await compacted(host);
  expect(host.state.sent).toHaveLength(1);
  expect(host.state.sent[0]).toMatchObject({ sessionID: LEAD, resume: false });
  expect(host.state.sent[0].description.split("\n")).toHaveLength(2);
  expect(host.state.sent[0].description).toContain("410,000 tokens before, now a summary of 9,000");

  const { compacted: calls, sent } = host.state;
  const history = [checkpoint("msg_c", "## Objective\n- Probe")];
  let last = (await host.request(history)).messages;
  for (let nth = 0; nth < 20; nth += 1) {
    if (nth === 5) {
      const { stored, time } = host.state;
      stops.splice(0).forEach((stop) => stop());
      host = await boot(root, null, { stored, time });
      Object.assign(host.state, { compacted: calls, sent });
    }
    // The session was idle for three hours: its cache is cold, and stays the person's to use.
    if (nth === 10) host.state.time.idle = Date.now() - 3 * 3_600_000;
    if (nth === 12) await host.prompt("and this too", "msg_typed");
    history.push(user(`step ${nth}`, `msg_${nth}`));
    const { messages } = await host.request(history);
    expect(messages.slice(0, last.length)).toEqual(last);
    last = messages;
    await run(host, 80_000 + nth * 5_000, 600_000);
  }
  expect(calls).toHaveLength(1);
  expect(sent).toHaveLength(1);
});

test("Given a large session that was idle for hours when OpenCode started again, Then neither the start nor the runs after it take it away twice", async () => {
  const { root } = standingRepo();
  const now = Date.now();
  const host = await boot(root, "auto", {
    stored: [answer(410_000, 1)],
    time: { created: 1, updated: 1, busy: now - 9_000_000, idle: now - 8_000_000 },
  });
  await Bun.sleep(60);
  expect(host.state.compacted).toEqual([]);
  await run(host, 411_000, 600_000);
  expect(host.state.compacted).toHaveLength(1);
  // The same end of a run, heard again.
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await Bun.sleep(60);
  expect(host.state.compacted).toHaveLength(1);
});

test("Given two instances of the plugin on one checkout, Then only one of them compacts", async () => {
  const { root } = standingRepo();
  const now = Date.now();
  const known = {
    stored: [answer(410_000, now)],
    time: { created: 1, updated: now, busy: now - 5, idle: now },
  };
  const hosts = [await boot(root, "auto", known), await boot(root, null, known)];
  await Promise.all(
    hosts.map(async (host) => {
      await host.emit("session.step.ended", { sessionID: LEAD, tokens: used(410_000) });
      await host.emit("session.execution.succeeded", { sessionID: LEAD });
    }),
  );
  await Bun.sleep(100);
  expect(hosts.flatMap(({ state }) => state.compacted)).toHaveLength(1);
});

test("Given a message of the person, typed or queued, before the break began, Then it goes first and the break is dropped", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  // Typed 3 minutes ago less 300 ms: the moment comes in 300 ms.
  await run(host, 410_000, 179_700);
  await host.prompt("one more thing", "msg_2", "queue");
  await Bun.sleep(500);
  expect(host.state.compacted).toEqual([]);
  // Without it the timer does it.
  await run(host, 410_000, 179_700);
  expect(host.state.compacted).toEqual([]);
  await Bun.sleep(500);
  expect(host.state.compacted).toHaveLength(1);
});

test("Given a run that begins before the moment (a helper's result), Then the break is dropped", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await run(host, 410_000, 179_700);
  await host.emit("session.execution.started", { sessionID: LEAD });
  await Bun.sleep(500);
  expect(host.state.compacted).toEqual([]);
});

test("Given OpenCode starts again before the moment, Then the timer is set again", async () => {
  const { root } = standingRepo();
  const first = await boot(root);
  await run(first, 410_000, 179_700);
  const { stored, time } = first.state;
  await first.stop();
  const host = await boot(root, null, { stored, time });
  await Bun.sleep(600);
  expect(first.state.compacted).toEqual([]);
  expect(host.state.compacted).toHaveLength(1);
});

test("Given `ask`, which is the default, Then one line per moment and no compaction; given `off`, Then nothing", async () => {
  const { root } = standingRepo();
  const host = await boot(root, null);
  await run(host, 410_000, 600_000);
  await run(host, 420_000, 600_000);
  expect(host.state.sent.map(({ description }) => description)).toEqual([
    "Workit: a good moment to tidy up this session (410,000 tokens). Type /compact, or let Workit do it from now on: workit breaks --set auto",
  ]);
  // A piece landed since: a new moment.
  const actor = { host: "opencode" as const, session: LEAD, agentId: null };
  appendObserved(root, { type: "pr.merged", pr: 12, title: "fix: a", branch: "fix/a", actor });
  await run(host, 430_000, 600_000);
  await run(host, 431_000, 600_000);
  expect(host.state.sent).toHaveLength(2);
  expect(host.state.compacted).toEqual([]);

  const quiet = await boot(standingRepo().root, "off");
  await run(quiet, 410_000, 600_000);
  expect([quiet.state.sent, quiet.state.compacted]).toEqual([[], []]);
});

test("Given a landed piece, Then helpers, background commands, a small window, an interrupted run or a helper's own session mean no break", async () => {
  const { root } = standingRepo();
  const actor = { host: "opencode" as const, session: LEAD, agentId: null };
  const host = await boot(root);
  appendObserved(root, { type: "pr.merged", pr: 12, title: "fix: a", branch: "fix/a", actor });
  const now = Date.now();
  const busy = { created: now, updated: now, busy: now, idle: now - 1 };
  host.state.children = [{ id: "ses_a", agent: "general", title: "a", time: busy }];
  await run(host, 250_000, 600_000);
  host.state.children = [];
  await host.emit("shell.created", {
    info: { id: "sh_1", command: "npm run dev", metadata: { sessionID: LEAD } },
  });
  await run(host, 250_000, 600_000);
  await host.emit("shell.exited", { id: "sh_1" });
  host.state.window = 128_000;
  await run(host, 127_000, 600_000);
  host.state.window = 200_000;
  await run(host, 190_000, 600_000);
  host.state.window = 1_000_000;
  host.state.outcome = "interrupted";
  await run(host, 250_000, 600_000);
  host.state.outcome = "succeeded";
  await host.emit("session.step.ended", { sessionID: "ses_child", tokens: used(400_000) });
  await host.emit("session.execution.succeeded", { sessionID: "ses_child" });
  await Bun.sleep(60);
  expect(host.state.compacted).toEqual([]);
  await run(host, 250_000, 600_000);
  expect(host.state.compacted).toHaveLength(1);
});

test("Given a compaction that failed, Then nobody is told of a break, and the next run may have its own", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await run(host, 410_000, 600_000);
  host.state.stored.push({ type: "compaction", id: "msg_x", status: "failed", time: {} });
  await host.emit("session.compaction.failed", { sessionID: LEAD });
  await run(host, 412_000, 600_000);
  expect(host.state.sent).toEqual([]);
  expect(host.state.compacted).toHaveLength(2);
});

test("Given a session of this checkout after its break, Then the recap of Workit stands behind the checkpoint", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await host.question("Tabs or one page?");
  await run(host, 410_000, 600_000);
  await compacted(host);
  const { messages } = await host.request([checkpoint("msg_c", "## Objective\n- Probe")]);
  expect(textOf(messages[1])).toContain("Tabs or one page?");
});
