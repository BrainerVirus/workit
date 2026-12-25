// A long session on OpenCode tidies up once per moment, never in the person's
// way (docs/specs/smart-breaks.md). The events are the ones 2.6.7 sends.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeBreakMode, type BreakMode } from "@/packages/workit-core/src/breaks";
import { appendObserved } from "@/packages/workit-core/src/ledger";
import { LEAD, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";
import { checkpoint, fakeHost, textOf, user } from "./fake-host";

const MODEL = { id: "opus", providerID: "claude-agent" };
const stops: (() => void)[] = [];
const before = {
  config: process.env.WORKIT_CONFIG_DIR,
  legacy: process.env.WORKIT_CONFIG,
  state: process.env.WORKIT_STATE_DIR,
};
/** No test waits: a long timer is held here until the clock is moved past it. */
type Held = { at: number; run: () => void };
let held: Held[] = [];
let spies: { mockRestore: () => void }[] = [];
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 40; turn += 1) await new Promise((done) => setImmediate(done));
};
const pass = async (ms: number): Promise<void> => {
  setSystemTime(new Date(Date.now() + ms));
  const due = held.filter(({ at }) => at <= Date.now());
  held = held.filter(({ at }) => at > Date.now());
  for (const { run } of due) run();
  await settle();
};
const MINUTE = 60_000;
beforeEach(() => {
  setSystemTime(new Date());
  held = [];
  const [real, clear] = [globalThis.setTimeout, globalThis.clearTimeout];
  const fake = (run: () => void, ms = 0, ...rest: unknown[]) => {
    if (ms < 1_000) return real(run, ms, ...rest);
    const timer = { at: Date.now() + ms, run, unref() {}, ref() {} };
    held.push(timer);
    return timer;
  };
  spies = [
    spyOn(globalThis, "setTimeout").mockImplementation(fake as never),
    spyOn(globalThis, "clearTimeout").mockImplementation((timer?: unknown) => {
      held = held.filter((each) => each !== timer);
      if (typeof (timer as Held | undefined)?.run !== "function") clear(timer as never);
    }),
  ];
  delete process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), "workit-breaks-"));
  // A setup of its own, where no session was ever tidied up.
  process.env.WORKIT_STATE_DIR = mkdtempSync(path.join(os.tmpdir(), "workit-breaks-state-"));
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  setSystemTime();
  for (const stop of stops.splice(0)) stop();
  cleanup();
  if (before.config === undefined) delete process.env.WORKIT_CONFIG_DIR;
  else process.env.WORKIT_CONFIG_DIR = before.config;
  if (before.state === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = before.state;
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
  await settle();
};
/** The host refuses it, as 2.6.7 does: the failed one stays in the list, with tokens, and the run ends well. */
const refused = async (host: Host): Promise<void> => {
  const now = Date.now();
  host.state.stored.push({
    type: "compaction",
    id: `msg_f${now}`,
    status: "failed",
    tokens: used(410_000),
    time: { created: now },
  });
  await host.emit("session.execution.started", { sessionID: LEAD });
  await host.emit("session.compaction.failed", { sessionID: LEAD });
  host.state.time = { created: 1, updated: now, busy: now, idle: now + 1 };
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await settle();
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
  await settle();
};

test("Given `auto` and a large session, Then it is compacted once, the person sees four lines after it, and in the next 20 requests nothing further is taken away: also over a restart, a long idle time and a message in the middle of a run", async () => {
  const { root } = standingRepo();
  let host = await boot(root);
  await run(host, 410_000, 600_000);
  expect(host.state.compacted).toEqual([{ sessionID: LEAD, delivery: "queue" }]);
  // A notice that waits beside a compaction would start a model turn.
  expect(host.state.sent).toEqual([]);
  await compacted(host);
  expect(host.state.sent).toHaveLength(4);
  for (const each of host.state.sent)
    expect(each).toMatchObject({ sessionID: LEAD, resume: false });
  expect(host.state.sent[1].description).toBe(
    "410,000 tokens before, now a summary of 9,000. What runs and what is open stays.",
  );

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
    // Longer than any limit on how often: the size alone must keep it quiet.
    await pass(20 * MINUTE);
    history.push(user(`step ${nth}`, `msg_${nth}`));
    const { messages } = await host.request(history);
    expect(messages.slice(0, last.length)).toEqual(last);
    last = messages;
    await run(host, 80_000 + nth * 5_000, 600_000);
  }
  expect(calls).toHaveLength(1);
  expect(sent).toHaveLength(4);
});

test("Given a large session that was idle for hours when OpenCode started again, Then neither the start nor the runs after it take it away twice", async () => {
  const { root } = standingRepo();
  const now = Date.now();
  const host = await boot(root, "auto", {
    stored: [answer(410_000, 1)],
    time: { created: 1, updated: 1, busy: now - 9_000_000, idle: now - 8_000_000 },
  });
  await settle();
  expect(host.state.compacted).toEqual([]);
  await run(host, 411_000, 600_000);
  expect(host.state.compacted).toHaveLength(1);
  // The same end of a run, heard again.
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await settle();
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
  await settle();
  expect(hosts.flatMap(({ state }) => state.compacted)).toHaveLength(1);
});

test("Given a message of the person, typed or queued, before the break began, Then it goes first and the break is dropped", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await run(host, 410_000, 100_000);
  await host.prompt("one more thing", "msg_2", "queue");
  await pass(80_000);
  expect(host.state.compacted).toEqual([]);
  // Without it the timer does it.
  await run(host, 410_000, 100_000);
  await pass(79_000);
  expect(host.state.compacted).toEqual([]);
  await pass(1_000);
  expect(host.state.compacted).toHaveLength(1);
});

test("Given a run that begins before the moment (a helper's result), Then the break is dropped", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await run(host, 410_000, 100_000);
  await host.emit("session.execution.started", { sessionID: LEAD });
  await pass(80_000);
  expect(host.state.compacted).toEqual([]);
});

test("Given OpenCode starts again before the moment, Then the timer is set again", async () => {
  const { root } = standingRepo();
  const first = await boot(root);
  await run(first, 410_000, 100_000);
  const { stored, time } = first.state;
  await first.stop();
  const host = await boot(root, null, { stored, time });
  await settle();
  await pass(80_000);
  expect(first.state.compacted).toEqual([]);
  expect(host.state.compacted).toHaveLength(1);
});

test("Given no setting, When a good moment comes, Then the session is tidied up; the first time in this setup one line more says what it was, and later not, also in another session or after a restart", async () => {
  const lines = (host: Host) => host.state.sent.map(({ description }) => description);
  const what =
    "Workit did this so that answers come quicker and cheaper. Never again: workit breaks --set off";
  for (const first of [true, false]) {
    const host = await boot(standingRepo().root, null);
    await run(host, 410_000, 600_000);
    expect(host.state.compacted).toEqual([{ sessionID: LEAD, delivery: "queue" }]);
    await compacted(host);
    expect(lines(host)).toHaveLength(first ? 4 : 3);
    expect(lines(host).includes(what)).toBe(first);
    expect(lines(host).at(-1)).toBe("Not by itself: workit breaks --set ask");
    stops.splice(0).forEach((stop) => stop());
  }
});

test("Given `ask`, Then one notice per moment and no compaction; given `off`, Then nothing", async () => {
  const { root } = standingRepo();
  const host = await boot(root, "ask");
  await run(host, 410_000, 600_000);
  await run(host, 420_000, 600_000);
  expect(host.state.sent.map(({ description }) => description)).toEqual([
    "A good moment to tidy up this session (410,000 tokens): /compact",
    "Workit does it by itself with: workit breaks --set auto",
  ]);
  // A piece landed since: a new moment.
  const actor = { host: "opencode" as const, session: LEAD, agentId: null };
  appendObserved(root, { type: "pr.merged", pr: 12, title: "fix: a", branch: "fix/a", actor });
  await run(host, 430_000, 600_000);
  await run(host, 431_000, 600_000);
  expect(host.state.sent).toHaveLength(4);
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
  await settle();
  expect(host.state.compacted).toEqual([]);
  await run(host, 250_000, 600_000);
  expect(host.state.compacted).toHaveLength(1);
});

test("Given a provider that refuses every compaction, Then the end of the refused run starts none, one more is tried after work and half an hour, and then no more: the person is told once", async () => {
  const { root } = standingRepo();
  let host = await boot(root);
  const { compacted: calls, sent } = host.state;
  await run(host, 410_000, 10 * MINUTE);
  expect(calls).toHaveLength(1);
  for (let end = 0; end < 5; end += 1) await refused(host);
  expect(calls).toHaveLength(1);
  // Hours without work change nothing, nor does work within half an hour.
  await pass(3 * 60 * MINUTE);
  await refused(host);
  expect(calls).toHaveLength(1);
  expect(sent).toEqual([]);

  await run(host, 412_000, 10 * MINUTE);
  expect(calls).toHaveLength(2);
  await refused(host);
  await refused(host);
  expect(sent.map(({ description }) => description)).toEqual([
    "This session could not be tidied up, twice in a row, so Workit no longer tries here.",
    "To see why: /compact. To let Workit try again: workit breaks --set auto",
  ]);
  for (let day = 0; day < 3; day += 1) {
    await pass(24 * 60 * MINUTE);
    const { stored, time } = host.state;
    stops.splice(0).forEach((stop) => stop());
    host = await boot(root, null, { stored, time });
    Object.assign(host.state, { compacted: calls, sent });
    await run(host, 420_000, 10 * MINUTE);
  }
  expect([calls.length, sent.length]).toEqual([2, 2]);

  // One that succeeds, whoever started it, lets it try again.
  await compacted(host);
  await run(host, 90_000, 10 * MINUTE);
  await pass(MINUTE);
  await run(host, 410_000, 10 * MINUTE);
  expect(calls).toHaveLength(3);
});

test("Given it gave up, When the person sets the mode, also to the same one, Then it tries again, and not within ten minutes; another write of the file changes nothing", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  for (let nth = 0; nth < 3; nth += 1) {
    await run(host, 410_000, 10 * MINUTE);
    await refused(host);
    await pass(31 * MINUTE);
  }
  expect(host.state.compacted).toHaveLength(2);
  const file = path.join(process.env.WORKIT_CONFIG_DIR!, "config.json");
  const setting = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...setting, locale: "es" }));
  utimesSync(file, new Date(), new Date(Date.now() + 5_000));
  await run(host, 410_000, 10 * MINUTE);
  expect(host.state.compacted).toHaveLength(2);
  writeBreakMode("auto", null);
  await run(host, 410_000, 10 * MINUTE);
  expect(host.state.compacted).toHaveLength(3);
  // Off and on again, with no run in between: the ceiling stays.
  await refused(host);
  await pass(31 * MINUTE);
  await run(host, 410_000, 10 * MINUTE);
  await refused(host);
  await pass(5 * MINUTE);
  expect(host.state.compacted).toHaveLength(4);
  writeBreakMode("off", null);
  writeBreakMode("auto", null);
  await run(host, 410_000, 10 * MINUTE);
  expect(host.state.compacted).toHaveLength(4);
  await pass(6 * MINUTE);
  await run(host, 410_000, 10 * MINUTE);
  expect(host.state.compacted).toHaveLength(5);
});

test("Given breaks that all succeed at once and leave the session as large, Then the ceiling of one in ten minutes holds, also over a restart", async () => {
  const { root } = standingRepo();
  const actor = { host: "opencode" as const, session: LEAD, agentId: null };
  let host = await boot(root);
  const calls = host.state.compacted;
  const starts: number[] = [];
  for (let nth = 0; nth < 60; nth += 1) {
    appendObserved(root, { type: "pr.merged", pr: nth + 1, title: "fix: a", branch: "b", actor });
    const count = calls.length;
    await run(host, 410_000, 10 * MINUTE);
    if (calls.length > count) {
      starts.push(Date.now());
      await compacted(host, `msg_c${nth}`);
    }
    if (nth % 7 === 3) {
      const { stored, time } = host.state;
      stops.splice(0).forEach((stop) => stop());
      host = await boot(root, null, { stored, time });
      host.state.compacted = calls;
    }
    await pass(MINUTE);
  }
  expect(starts.length).toBeGreaterThan(2);
  const gaps = starts.slice(1).map((at, nth) => at - starts[nth]);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(10 * MINUTE);
});

test("Given the person answered a question or ran a `!` line a minute ago, Then there is no break for three minutes, also after a restart", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await host.emit("session.shell.started", { sessionID: LEAD });
  await run(host, 410_000, 10 * MINUTE);
  expect(host.state.compacted).toEqual([]);
  await pass(3 * MINUTE);
  expect(host.state.compacted).toHaveLength(1);

  for (const seen of [
    { type: "shell", time: { created: Date.now() } },
    {
      type: "assistant",
      time: { created: Date.now() - MINUTE, completed: Date.now() },
      content: [{ type: "tool", name: "question", state: { status: "completed" } }],
    },
  ]) {
    const now = Date.now();
    const known = {
      stored: [seen, answer(410_000, now)],
      time: { created: 1, updated: now, busy: now - 5, idle: now },
    };
    const next = await boot(standingRepo().root, "auto", known);
    await settle();
    expect(next.state.compacted).toEqual([]);
  }
});

const person = "do it in the other file please";
test.each([
  ["a message", [user(person, "msg_2")]],
  ["a helper's result", [user("<background-result>done</background-result>", "msg_2")]],
])(
  "Given a line on the screen and then %s, Then the model reads nothing of the line",
  async (_name, after) => {
    const { root } = standingRepo();
    const host = await boot(root, "ask");
    await run(host, 410_000, 10 * MINUTE);
    const { text, metadata } = host.state.sent[0];
    expect(text).not.toMatch(/turn|word|answer|nothing to do/iu);
    const line = { ...user(text, "msg_line"), metadata };
    const start = [user("before", "msg_1"), { ...user("ok", "msg_a"), role: "assistant" }];
    for (const messages of [
      [...start, line, ...after],
      [...start, ...after, line],
    ]) {
      expect((await host.request(messages)).messages).toEqual([...start, ...after]);
      const { messages: asked } = await host.compaction(messages);
      expect(asked.slice(0, start.length + 1)).toEqual([...start, ...after]);
    }
  },
);

test("Given a `/compact` that finds the line waiting, Then the turn it starts is told to end; the next message is not", async () => {
  const { root } = standingRepo();
  const host = await boot(root, "ask");
  await run(host, 410_000, 10 * MINUTE);
  const { text, metadata } = host.state.sent[0];
  const history = [checkpoint("msg_c", "x"), { ...user(text, "msg_line"), metadata }];
  const alone = (await host.request(history)).messages;
  expect(textOf(alone.at(-1))).toContain("the user wrote nothing");
  const next = [...history, { ...user("ok", "msg_a"), role: "assistant" }, user(person, "msg_2")];
  expect(JSON.stringify((await host.request(next)).messages)).not.toContain(
    "the user wrote nothing",
  );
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

test("Given a clock that was put back by 30 days, Then no timer is longer than minutes or shorter than a second", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  const ahead = Date.now() + 30 * 24 * 60 * MINUTE;
  const seen = [{ type: "user", time: { created: ahead } }, answer(410_000, ahead)];
  host.state.stored.push(...seen);
  host.state.time = { created: 1, updated: ahead, busy: ahead - 5, idle: ahead };
  await host.emit("session.step.ended", { sessionID: LEAD, tokens: used(410_000) });
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await settle();
  const waits = () => held.map(({ at }) => at - Date.now());
  expect(waits()).toHaveLength(1);
  expect(waits()[0]).toBeLessThanOrEqual(5 * MINUTE);
  // A moment a few milliseconds away.
  const now = Date.now();
  host.state.stored = [
    { type: "user", time: { created: now - 3 * MINUTE + 5 } },
    answer(410_000, now),
  ];
  host.state.time = { created: 1, updated: now, busy: now - 5, idle: now };
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await settle();
  expect(waits()).toEqual([1_000]);
});

test("Given a state file that is damaged or cannot be read, Then it counts as a break just now, and a damaged one no longer than ten minutes", async () => {
  const { root } = standingRepo();
  const host = await boot(root);
  await run(host, 410_000, 10 * MINUTE);
  await compacted(host);
  await run(host, 90_000, 10 * MINUTE);
  const hooks = path.join(root, ".git", "workit", "hooks");
  const file = path.join(hooks, [...new Bun.Glob("*.break").scanSync(hooks)][0]);
  const calls = host.state.compacted;
  await pass(20 * MINUTE);
  for (const damaged of ["{", "7", '{"at":"yesterday"}']) {
    const count = calls.length;
    writeFileSync(file, damaged);
    await run(host, 410_000, 10 * MINUTE);
    expect(calls).toHaveLength(count);
    await pass(11 * MINUTE);
    await run(host, 410_000, 10 * MINUTE);
    expect(calls).toHaveLength(count + 1);
    await compacted(host, `msg_d${count}`);
    await run(host, 90_000, 10 * MINUTE);
    await pass(60 * 24 * MINUTE);
  }
  rmSync(file);
  mkdirSync(file);
  const count = calls.length;
  for (let nth = 0; nth < 3; nth += 1) {
    await pass(11 * MINUTE);
    await run(host, 410_000, 10 * MINUTE);
  }
  expect(calls).toHaveLength(count);
});
