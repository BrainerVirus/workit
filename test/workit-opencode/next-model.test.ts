// A session whose subscription is used up goes on with the next model of
// `models.lead` (docs/specs/next-model.md). The events, frames and errors are the
// ones opencode 2.6.7 gave an isolated server.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearExhausted,
  exhaustedProviders,
  markExhausted,
} from "@/packages/workit-core/src/core/model-fallback";
import type { HookInput } from "@/packages/workit-core/src/hooks/protocol";
import { nextLines, readNext } from "@/packages/workit-core/src/next-model";
import { LEAD, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";
import { fakeHost } from "./fake-host";

const OPUS = { providerID: "claude-agent", id: "opus" };
const GPT = { providerID: "openai", id: "gpt-6", variant: "high" };
const GLM = { providerID: "other", id: "glm-5" };
const LEADS = ["claude-agent/opus", "openai/gpt-6#high", "other/glm-5"];
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const saved = { ...process.env };
const KEYS = ["WORKIT_CONFIG_DIR", "WORKIT_CONFIG", "WORKIT_STATE_DIR"] as const;
type Held = { at: number; run: () => void };
let held: Held[] = [];
let spies: { mockRestore: () => void }[] = [];
let stops: (() => void)[] = [];
let dir = "";
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 40; turn += 1) await new Promise((done) => setImmediate(done));
};
/** Time goes by, five minutes at a time, as a timer sees it. */
const pass = async (ms: number): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    setSystemTime(new Date(Math.min(end, Date.now() + 5 * MINUTE)));
    const due = held.filter(({ at }) => at <= Date.now());
    held = held.filter(({ at }) => at > Date.now());
    for (const { run } of due) run();
    await settle();
  }
};
beforeEach(() => {
  // Noon, so that a reset some hours later is the same day.
  setSystemTime(new Date(new Date().setHours(12, 0, 0, 0)));
  held = [];
  const [real, clear] = [globalThis.setTimeout, globalThis.clearTimeout];
  spies = [
    spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => {
      if (ms < 1_000) return real(run, ms);
      const timer = { at: Date.now() + ms, run, unref() {}, ref() {} };
      held.push(timer);
      return timer;
    }) as never),
    spyOn(globalThis, "clearTimeout").mockImplementation((timer?: unknown) => {
      held = held.filter((each) => each !== timer);
      if (typeof (timer as Held | undefined)?.run !== "function") clear(timer as never);
    }),
  ];
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-next-model-")));
  delete process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG_DIR = dir;
  process.env.WORKIT_STATE_DIR = path.join(dir, "state");
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  setSystemTime();
  for (const stop of stops.splice(0)) stop();
  cleanup();
  for (const key of KEYS)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  rmSync(dir, { recursive: true, force: true });
});

type Host = Awaited<ReturnType<typeof fakeHost>>;
const set = (whenUsedUp: string | undefined, lead: string[] = LEADS) =>
  writeFileSync(
    path.join(dir, "workspaces.json"),
    JSON.stringify({ models: { lead: { opencode: lead }, whenUsedUp } }),
  );
const boot = async (root: string, chosen?: Record<string, unknown>): Promise<Host> => {
  const host = await fakeHost(root, LEAD, OPUS);
  Object.assign(host.state, {
    others: [
      { ...GPT, name: "GPT-6" },
      { ...GLM, name: "GLM 5" },
    ],
    chosen,
    // What the host shows; `model` is also what an answer names.
    names: { opus: "Claude Opus" },
    providers: [{ id: "openai", name: "OpenAI" }],
  });
  stops.push(host.stop);
  return host;
};
const inHours = (hours: number) => Math.floor((Date.now() + hours * HOUR) / 1000);
/** What Claude Code says beside an answer. */
const claude = (five: number, week = 0.4, reset = inHours(2)) => ({
  rateLimit: {
    status: "allowed",
    unifiedWindows: {
      five_hour: { utilization: five, resetsAt: reset },
      seven_day: { utilization: week, resetsAt: inHours(70) },
    },
  },
});
/** One answered request of a run. */
const step = async (
  host: Host,
  model: object,
  tokens: number,
  native?: object,
  sessionID = LEAD,
) => {
  const cache = { read: tokens - 100, write: 0 };
  await host.emit("session.step.started", { sessionID, model, started: Date.now() });
  await host.emit("session.step.ended", {
    sessionID,
    finish: "stop",
    tokens: { input: 10, output: 90, reasoning: 0, cache },
    native,
  });
  await settle();
};
const begin = (host: Host) => {
  host.state.time = { created: 1, updated: Date.now(), busy: Date.now() };
  return host.emit("session.execution.started", { sessionID: LEAD });
};
const end = async (host: Host, how = "succeeded", more: object = {}) => {
  const now = Date.now();
  host.state.time = { created: 1, updated: now, busy: now - 5, idle: now };
  host.state.outcome = how;
  await host.emit(`session.execution.${how}`, { sessionID: LEAD, ...more });
  await settle();
};
const claudeLimit = (hours = 2) => ({
  type: "provider.quota",
  message: "You've hit your 5-hour limit",
  response: { body: JSON.stringify({ rateLimitType: "five_hour", resetsAt: inHours(hours) }) },
});
const codexLimit = (hours: number) => ({
  type: "provider.quota",
  message: "The usage limit has been reached",
  status: 429,
  response: {
    body: JSON.stringify({ error: { type: "usage_limit_reached", resets_at: inHours(hours) } }),
  },
});
/** The host tells of the change that was just asked for. */
const heard = (host: Host) =>
  host.emit("session.model.selected", {
    sessionID: LEAD,
    model: host.state.switched.at(-1),
    previous: host.state.previous,
  });
/** The person picks a model in the app. */
const pick = async (host: Host, model: Record<string, unknown>, told = true) => {
  const previous = host.state.chosen;
  host.state.chosen = model;
  if (told) await host.emit("session.model.selected", { sessionID: LEAD, model, previous });
};
const lines = (host: Host) => host.state.sent.map(({ description }) => description);

test("Given `auto` and a large session near its limit, Then one compaction before it, the refused request goes on with the next named model, and after the reset, in a pause, the session is back", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  await step(host, OPUS, 400_000, claude(0.89));
  expect(host.state.compacted).toEqual([]);
  await step(host, OPUS, 400_000, claude(0.91));
  await step(host, OPUS, 400_000, claude(0.92));
  // Before the next request of the same run: the limit may not wait for its end.
  expect(host.state.compacted).toEqual([{ sessionID: LEAD, delivery: "steer" }]);
  await host.emit("session.compaction.ended", { sessionID: LEAD, text: "## Objective" });
  await end(host);
  expect(lines(host)).toHaveLength(1);
  expect(lines(host)[0]).toBe(
    "Claude Opus is at 91%: this session was tidied up. At the limit GPT-6 goes on.",
  );

  await begin(host);
  expect(await host.refuse(OPUS, claudeLimit())).toEqual({ retry: true, delay: 0 } as never);
  expect(host.state.switched).toEqual([GPT]);
  await heard(host);
  await step(host, GPT, 90_000);
  await end(host);
  expect(lines(host).slice(1)).toEqual([
    "Claude Opus is used up until 14:00: now on GPT-6 until then, with the whole conversation.",
  ]);

  await pass(HOUR);
  expect(host.state.switched).toEqual([GPT]);
  await pass(HOUR + 6 * MINUTE);
  expect(host.state.switched).toEqual([GPT, OPUS]);
  await heard(host);
  expect(lines(host)).toHaveLength(3);
  expect(lines(host)[2]).toBe("Claude Opus has room again: this session is back on it.");
  await pass(5 * HOUR);
  expect(host.state.switched).toHaveLength(2);
  expect(host.state.sent.every(({ resume }) => resume === false)).toBe(true);
  expect(host.state.compacted).toHaveLength(1);
});

test("Given the reset came while the person works, Then the session comes back only once nothing was asked for some minutes and no helper runs", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  await host.refuse(OPUS, claudeLimit(1));
  await heard(host);
  await end(host);
  await pass(58 * MINUTE);
  for (let turn = 0; turn < 4; turn += 1) {
    await begin(host);
    await step(host, GPT, 90_000);
    await end(host);
    await pass(3 * MINUTE);
  }
  expect(host.state.switched).toEqual([GPT]);
  const busy = { created: Date.now(), updated: Date.now(), busy: Date.now() };
  host.state.children = [{ id: "ses_child", agent: "general", title: "t", time: busy }];
  await pass(4 * MINUTE);
  expect(host.state.switched).toEqual([GPT]);
  host.state.children = [];
  await pass(11 * MINUTE);
  expect(host.state.switched).toEqual([GPT, OPUS]);
});

test.each([["auto"], ["ask"]])(
  "Given `%s` and no second model in `models.lead`, Then one plain notice names the setting and nothing else changes",
  async (mode) => {
    set(mode, ["claude-agent/opus"]);
    const { root } = standingRepo();
    const host = await boot(root);
    for (const used of [0.91, 0.95]) {
      await begin(host);
      await step(host, OPUS, 400_000, claude(used));
      await end(host);
    }
    await begin(host);
    expect(await host.refuse(OPUS, claudeLimit())).toEqual({ retry: false });
    await end(host, "failed", { error: claudeLimit() });
    expect(lines(host)).toHaveLength(2);
    expect(lines(host)[1]).toContain("models.lead");
    expect([host.state.switched, host.state.compacted]).toEqual([[], []]);
  },
);

test("Given `ask`, which is the default, Then one notice with the choice, before the limit or at it, and never two; given `off`, Then none", async () => {
  set(undefined);
  const { root } = standingRepo();
  const early = await boot(root);
  await begin(early);
  await step(early, OPUS, 400_000, claude(0.93));
  await end(early);
  await begin(early);
  expect(await early.refuse(OPUS, claudeLimit())).toEqual({ retry: false });
  await end(early, "failed", { error: claudeLimit() });
  const given = [
    "OpenAI then gets the whole conversation; paid per use, that costs money.",
    "Workit does it by itself with: workit workspace set --global models.whenUsedUp=auto",
  ];
  expect(lines(early)).toEqual([
    "Claude Opus is at 93% until 14:00. Go on with GPT-6 then: /wk-next-model",
    ...given,
  ]);
  expect([early.state.switched, early.state.compacted]).toEqual([[], []]);

  const { root: second } = standingRepo();
  const late = await boot(second);
  for (let turn = 0; turn < 2; turn += 1) {
    await begin(late);
    await late.refuse(OPUS, claudeLimit());
    await end(late, "failed", { error: claudeLimit() });
  }
  expect(lines(late)).toEqual([
    "Claude Opus is used up until 14:00. To go on with GPT-6: /wk-next-model",
    ...given,
  ]);

  set("off");
  const { root: third } = standingRepo();
  const none = await boot(third);
  await begin(none);
  await step(none, OPUS, 400_000, claude(0.99));
  await none.refuse(OPUS, claudeLimit());
  await end(none, "failed", { error: claudeLimit() });
  expect([lines(none), none.state.switched, none.state.compacted]).toEqual([[], [], []]);
});

test("Given the person changes the model by hand, Then it stays, also after the reset, until the next limit", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  await host.refuse(OPUS, claudeLimit());
  await heard(host);
  await end(host);
  await pick(host, GLM);
  await pass(3 * HOUR);
  await begin(host);
  await step(host, GLM, 90_000);
  await end(host);
  await pass(HOUR);
  expect(host.state.switched).toEqual([GPT]);
  await begin(host);
  expect(await host.refuse(GLM, { type: "provider.quota", message: "spent" })).toMatchObject({
    retry: true,
  });
  expect(host.state.switched).toEqual([GPT, OPUS]);
});

test("Given every named model is used up, Then each is tried once, the person is told once, and the first one that is free again takes over", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  const other = { type: "provider.quota", message: "spent", retryAfterMs: 9 * HOUR };
  await begin(host);
  expect(await host.refuse(OPUS, claudeLimit())).toMatchObject({ retry: true });
  await heard(host);
  expect(await host.refuse(GPT, codexLimit(4), 3)).toMatchObject({ retry: true });
  await heard(host);
  expect(await host.refuse(GLM, other, 4)).toEqual({ retry: false });
  await end(host, "failed", { error: other });
  for (let turn = 0; turn < 3; turn += 1) {
    await begin(host);
    expect(await host.refuse(GLM, other)).toEqual({ retry: false });
    await end(host, "failed", { error: other });
  }
  expect(host.state.switched).toEqual([GPT, GLM]);
  expect(lines(host)).toHaveLength(2);
  expect(lines(host)[1]).toMatch(/No model of models\.lead.*14:00/u);
  await pass(2 * HOUR + 6 * MINUTE);
  expect(host.state.switched).toEqual([GPT, GLM, OPUS]);
});

test("Given the next model refuses for another reason, Then the one after it is tried, once; the same fault on the person's own model is left alone", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  const fault = { type: "provider.auth", message: "Sign in again", status: 401 };
  await begin(host);
  expect(await host.refuse(OPUS, fault)).toEqual({ retry: false });
  expect(host.state.switched).toEqual([]);
  await host.refuse(OPUS, claudeLimit());
  await heard(host);
  expect(await host.refuse(GPT, fault, 3)).toMatchObject({ retry: true });
  await heard(host);
  expect(await host.refuse(GLM, fault, 4)).toEqual({ retry: false });
  expect(host.state.switched).toEqual([GPT, GLM]);
});

test("Given a restart while the session is on the other model, also by a crash with a helper at work, Then it still comes back, and a second start changes nothing", async () => {
  set("auto");
  const { root } = standingRepo();
  const first = await boot(root);
  await begin(first);
  await first.refuse(OPUS, claudeLimit());
  await end(first);
  void first.stop();
  held = [];
  await pass(HOUR);
  const host = await boot(root, GPT);
  const killed = { created: 1, updated: Date.now() - HOUR, busy: Date.now() - HOUR };
  host.state.children = [{ id: "ses_child", agent: "general", title: "t", time: killed }];
  host.state.time = { created: 1, updated: 2, busy: Date.now() - HOUR, idle: Date.now() - HOUR };
  await settle();
  await pass(30 * MINUTE);
  expect(host.state.switched).toEqual([]);
  await pass(HOUR);
  expect(host.state.switched).toEqual([OPUS]);
  void host.stop();
  const again = await boot(root, OPUS);
  await pass(HOUR);
  expect(again.state.switched).toEqual([]);
});

test("Given two windows, Then the session is tidied up once and comes back after the later reset", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  await step(host, OPUS, 400_000, claude(0.95, 0.98));
  await step(host, OPUS, 400_000, claude(0.96, 0.99));
  expect(host.state.compacted).toHaveLength(1);
  await host.refuse(OPUS, claudeLimit());
  await heard(host);
  await end(host);
  await pass(2 * HOUR + 10 * MINUTE);
  expect(host.state.switched).toEqual([GPT, OPUS]);
  await heard(host);
  await begin(host);
  const week = { rateLimitType: "seven_day", resetsAt: inHours(60) };
  await host.refuse(OPUS, { ...claudeLimit(), response: { body: JSON.stringify(week) } });
  await heard(host);
  await end(host);
  await pass(59 * HOUR);
  expect(host.state.switched).toEqual([GPT, OPUS, GPT]);
  await pass(2 * HOUR);
  expect(host.state.switched).toEqual([GPT, OPUS, GPT, OPUS]);
});

test("Given a week at 95%, Then it is not near: a hundredth of it is far more than one of five hours", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  await step(host, OPUS, 400_000, claude(0.5, 0.95));
  expect(host.state.compacted).toEqual([]);
  await step(host, OPUS, 400_000, claude(0.5, 0.97));
  expect(host.state.compacted).toHaveLength(1);
});

test("Given a helper that hits the limit, Then neither it nor the session is moved; its reading counts for the session", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  expect(await host.refuse(OPUS, claudeLimit(), 2, "ses_child")).toEqual({ retry: false });
  expect([host.state.switched, exhaustedProviders()]).toEqual([[], []]);
  await step(host, OPUS, 400_000, claude(0.94), "ses_child");
  expect(host.state.compacted).toEqual([]);
  await step(host, OPUS, 400_000);
  expect(host.state.compacted).toHaveLength(1);
});

test("Given a compaction that the limit refuses, Then the session moves, and that request is not sent again: the host would ask the old model", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await host.compaction([]);
  expect(await host.refuse(OPUS, claudeLimit())).toEqual({ retry: false });
  expect(host.state.switched).toEqual([GPT]);
  await heard(host);
  await host.request([]);
  // The next request is refused as well: now it goes on.
  expect(await host.refuse(GPT, codexLimit(3))).toMatchObject({ retry: true });
});

test("Given a session that reached its limit without a warning, Then it is tidied up on the next model, where it is large", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  await host.refuse(OPUS, claudeLimit());
  await heard(host);
  await step(host, GPT, 400_000);
  await step(host, GPT, 400_000);
  expect(host.state.compacted).toEqual([{ sessionID: LEAD, delivery: "steer" }]);
});

test("Given a compaction before the limit that fails, also with a file of 5.0.1 that has no time in it, Then none is begun again for that limit, over runs and a restart; the limit of another provider brings one, and not within ten minutes", async () => {
  set("auto");
  const { root } = standingRepo();
  let host = await boot(root);
  const calls = host.state.compacted;
  await begin(host);
  await step(host, OPUS, 400_000, claude(0.92));
  await host.emit("session.compaction.failed", { sessionID: LEAD });
  await end(host);
  expect(calls).toHaveLength(1);
  const hooks = path.join(root, ".git", "workit", "hooks");
  const file = path.join(
    hooks,
    readdirSync(hooks).find((name) => name.endsWith(".next"))!,
  );
  const state = JSON.parse(readFileSync(file, "utf8"));
  const { at, ...old } = state.tidied;
  expect(at).toBe(Date.now());
  for (const tidied of [state.tidied, old]) {
    writeFileSync(file, JSON.stringify({ ...state, tidied }));
    void host.stop();
    host = await boot(root);
    host.state.compacted = calls;
    await pass(20 * MINUTE);
    await begin(host);
    await step(host, OPUS, 400_000, claude(0.93));
    await end(host);
  }
  expect(calls).toHaveLength(1);

  // The person goes on with the other one, which is near its limit too.
  const frame = {
    type: "codex.rate_limits",
    rate_limits: { primary: { used_percent: 95, window_minutes: 300, reset_at: inHours(3) } },
  };
  writeFileSync(file, JSON.stringify({ ...state, tidied: { ...old, at: Date.now() } }));
  await pick(host, GPT);
  await host.frame(frame);
  await begin(host);
  await pass(5 * MINUTE);
  await step(host, GPT, 400_000);
  expect(calls).toHaveLength(1);
  await pass(5 * MINUTE);
  await step(host, GPT, 400_000);
  expect(calls).toHaveLength(2);
});

test.each([
  [137_500, 0],
  [137_501, 1],
])(
  "Given a session of %i tokens near its limit, Then %i compactions: a smaller one has too little to carry over",
  async (tokens, compactions) => {
    set("auto");
    const host = await boot(standingRepo().root);
    await begin(host);
    await step(host, OPUS, tokens, claude(0.92));
    expect(host.state.compacted).toHaveLength(compactions);
  },
);

test("Given the state of a compaction, Then the next write replaces its file in one step; given one that is cut short, Then there is no second compaction within ten minutes, and the session still goes on with the next model at the limit", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  await step(host, OPUS, 400_000, claude(0.92));
  expect(host.state.compacted).toHaveLength(1);
  const hooks = path.join(root, ".git", "workit", "hooks");
  const file = path.join(
    hooks,
    readdirSync(hooks).find((name) => name.endsWith(".next"))!,
  );
  // A second name of the same file: a write in place would change it too.
  const before = readFileSync(file, "utf8");
  linkSync(file, path.join(dir, "before"));
  await host.emit("session.compaction.ended", { sessionID: LEAD, text: "x" });
  expect(readFileSync(file, "utf8")).not.toBe(before);
  expect(readFileSync(path.join(dir, "before"), "utf8")).toBe(before);
  await end(host);

  writeFileSync(file, before.slice(0, 20));
  utimesSync(file, new Date(), new Date());
  await pass(5 * MINUTE);
  await begin(host);
  await step(host, OPUS, 400_000, claude(0.93));
  expect(host.state.compacted).toHaveLength(1);
  await pass(5 * MINUTE);
  await step(host, OPUS, 400_000, claude(0.93));
  expect(host.state.compacted).toHaveLength(2);

  writeFileSync(file, before.slice(0, 20));
  expect(await host.refuse(OPUS, claudeLimit())).toEqual({ retry: true, delay: 0 });
  expect(host.state.switched).toHaveLength(1);
});

test("Given ChatGPT's own frame, Then it is read like Claude's numbers", async () => {
  set("auto", ["openai/gpt-6", "claude-agent/opus"]);
  const { root } = standingRepo();
  const host = await boot(root, GPT);
  await begin(host);
  const primary = { used_percent: 92, window_minutes: 300, reset_at: inHours(3) };
  await host.frame({ type: "codex.rate_limits", rate_limits: { primary, secondary: null } });
  await step(host, GPT, 400_000);
  await host.emit("session.compaction.ended", { sessionID: LEAD, text: "" });
  await end(host);
  expect(host.state.compacted).toHaveLength(1);
  expect(lines(host)[0]).toStartWith("GPT-6 is at 92%");
});

test("Given a mark that the person ends early, Then the session comes back in the next pause", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  await host.refuse(OPUS, claudeLimit());
  await heard(host);
  await end(host);
  clearExhausted("claude-agent");
  await pass(15 * MINUTE);
  expect(host.state.switched).toEqual([GPT, OPUS]);
});

test.each([["auto"], ["ask"]])(
  "Given `%s` in a repository where Workit keeps nothing, Then the session is not moved, since nobody could bring it back, and no line repeats",
  async (mode) => {
    set(mode);
    const { root } = standingRepo();
    rmSync(path.join(root, ".git", "workit"), { recursive: true, force: true });
    const host = await boot(root);
    for (let turn = 0; turn < 2; turn += 1) {
      await begin(host);
      expect(await host.refuse(OPUS, claudeLimit())).toEqual({ retry: false });
      await end(host, "failed", { error: claudeLimit() });
    }
    expect([host.state.switched, lines(host)]).toEqual([[], []]);
  },
);

const FAULT = { type: "provider.invalid-request", message: "Bad request", status: 400 };
const QWEN = { providerID: "mine", id: "qwen" };

test("Given two models refuse one after the other, Then the one line names the first with its own reset, the one that goes on and the one that got the conversation for nothing", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  await host.refuse(OPUS, claudeLimit(2));
  await heard(host);
  await host.refuse(GPT, FAULT, 3);
  await heard(host);
  await step(host, GLM, 90_000);
  await end(host);
  expect(lines(host)).toEqual([
    "Claude Opus is used up until 14:00: now on GLM 5 until then, with the whole conversation.",
    "The whole conversation also went to GPT-6, with no answer.",
  ]);
});

test.each([["the host told of it"], ["nobody told of it yet"]])(
  "Given the person picks a model while the old one still answers (%s), When the old one hits its limit, Then the request goes to their pick and Workit moves nothing",
  async (how) => {
    set("auto");
    const { root } = standingRepo();
    const host = await boot(root, OPUS);
    await begin(host);
    await pick(host, QWEN, how === "the host told of it");
    expect(await host.refuse(OPUS, claudeLimit())).toMatchObject({ retry: true, delay: 0 });
    expect(host.state.switched).toEqual([]);
    expect(exhaustedProviders().map(({ provider }) => provider)).toEqual(["claude-agent"]);
    // A request that the host keeps on the old model is not sent for ever.
    expect(await host.refuse(OPUS, claudeLimit(), 3)).toEqual({ retry: false });
    await step(host, QWEN, 90_000);
    await end(host);
    await pass(3 * HOUR);
    expect([host.state.switched, lines(host)]).toEqual([[], []]);
  },
);

test("Given the person picks a model in the very moment of the change, Then theirs is put back, and the session stays there", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root, OPUS);
  await begin(host);
  host.state.meanwhile = () => {
    host.state.meanwhile = undefined;
    host.state.chosen = QWEN;
  };
  await host.refuse(OPUS, claudeLimit());
  expect(host.state.previous).toEqual(QWEN);
  await host.emit("session.model.selected", { sessionID: LEAD, model: QWEN, previous: OPUS });
  await host.emit("session.model.selected", { sessionID: LEAD, model: GPT, previous: QWEN });
  await settle();
  expect(host.state.switched).toEqual([GPT, QWEN]);
  await heard(host);
  await end(host);
  await pass(3 * HOUR);
  expect(host.state.switched).toEqual([GPT, QWEN]);
});

test.each([["before the next request"], ["before the way back"]])(
  "Given the person picks a model after the change, %s, and a restart so that nobody told of it, Then it stays",
  async (when) => {
    set("auto");
    const { root } = standingRepo();
    const first = await boot(root, OPUS);
    await begin(first);
    await first.refuse(OPUS, claudeLimit());
    await heard(first);
    await end(first);
    void first.stop();
    held = [];
    const host = await boot(root, QWEN);
    const long = Date.now() - HOUR;
    host.state.time = { created: 1, updated: long, busy: long, idle: long };
    if (when === "before the next request") {
      await begin(host);
      expect(await host.refuse(QWEN, FAULT)).toEqual({ retry: false });
      await end(host, "failed", { error: FAULT });
    }
    await pass(3 * HOUR);
    expect(host.state.switched).toEqual([]);
  },
);

test("Given a crash between the note of the way back and the change itself, Then the next start makes the change", async () => {
  set("auto");
  const { root } = standingRepo();
  const first = await boot(root, OPUS);
  await begin(first);
  await first.refuse(OPUS, claudeLimit(1));
  await heard(first);
  await end(first);
  void first.stop();
  held = [];
  const hooks = path.join(root, ".git", "workit", "hooks");
  const file = path.join(
    hooks,
    readdirSync(hooks).find((name) => name.endsWith(".next"))!,
  );
  const state = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...state, on: state.home, from: state.on }));
  await pass(2 * HOUR);
  const host = await boot(root, GPT);
  const long = Date.now() - HOUR;
  host.state.time = { created: 1, updated: long, busy: long, idle: long };
  await pass(10 * MINUTE);
  expect(host.state.switched).toEqual([OPUS]);
});

test("Given a crash in the run that went on, Then the next start says who got the conversation, once, and the session still comes back", async () => {
  set("auto");
  const { root } = standingRepo();
  const first = await boot(root, OPUS);
  await begin(first);
  await first.refuse(OPUS, claudeLimit());
  await heard(first);
  expect(lines(first)).toEqual([]);
  void first.stop();
  held = [];
  await pass(5 * MINUTE);
  const restart = async () => {
    const host = await boot(root, GPT);
    // The run that the crash ended still looks like one at work.
    host.state.time = first.state.time;
    await pass(5 * MINUTE);
    return host;
  };
  const second = await restart();
  expect(lines(second)).toEqual([
    "Claude Opus is used up until 14:00: now on GPT-6 until then, with the whole conversation.",
  ]);
  void second.stop();
  held = [];
  const third = await restart();
  expect(lines(third)).toEqual([]);
  await pass(2 * HOUR + 10 * MINUTE);
  expect(third.state.switched).toEqual([OPUS]);
});

test("Given a compaction or the end of all models in the same run, Then who got the conversation is still said", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root);
  await begin(host);
  await step(host, OPUS, 400_000, claude(0.95));
  await host.refuse(OPUS, claudeLimit());
  await heard(host);
  await host.emit("session.compaction.ended", { sessionID: LEAD, text: "" });
  await end(host);
  expect(lines(host).join("\n")).toMatch(/now on GPT-6[^]*tidied up/u);

  clearExhausted("claude-agent");
  const { root: other } = standingRepo();
  const none = await boot(other);
  await begin(none);
  await none.refuse(OPUS, claudeLimit());
  await heard(none);
  await none.refuse(GPT, codexLimit(4), 3);
  await heard(none);
  await none.refuse(GLM, FAULT, 4);
  await end(none, "failed", { error: FAULT });
  expect(lines(none)).toEqual([
    "The whole conversation also went to GPT-6, GLM 5, with no answer.",
    "No model of models.lead is left: used up, or no answer. The first is back at 14:00.",
  ]);
});

test.each([["auto"], ["ask"]])(
  "Given `%s` and 91% while the others are used up, Then nothing is said until this one is, too: it still answers",
  async (mode) => {
    set(mode, ["claude-agent/opus", "openai/gpt-6"]);
    markExhausted("openai", new Date(Date.now() + 9 * HOUR), "limit", new Date(Date.now() - 1));
    const { root } = standingRepo();
    const host = await boot(root);
    await begin(host);
    await step(host, OPUS, 400_000, claude(0.91));
    await end(host);
    expect(lines(host)).toEqual([]);
    await begin(host);
    await host.refuse(OPUS, claudeLimit());
    await end(host, "failed", { error: claudeLimit() });
    expect(lines(host)).toHaveLength(1);
    expect(lines(host)[0]).toContain("No model of models.lead is left");
  },
);

test("Given `ask` and a run that failed at the limit, When the person types /wk-next-model, Then the session goes on with the next model at once, and comes back after the reset", async () => {
  set("ask");
  const { root } = standingRepo();
  const host = await boot(root, OPUS);
  await begin(host);
  await host.refuse(OPUS, claudeLimit());
  await end(host, "failed", { error: claudeLimit() });
  expect(lines(host)).toHaveLength(3);
  await host.command("wk-next-model");
  expect(host.state.switched).toEqual([GPT]);
  // For the model: it starts the run that the limit ended.
  expect(host.state.sent.at(-1)).toMatchObject({ resume: true });
  await heard(host);
  await begin(host);
  await step(host, GPT, 90_000);
  await end(host);
  expect(lines(host).at(-1)).toContain("now on GPT-6 until then, with the whole conversation");
  await pass(2 * HOUR + 10 * MINUTE);
  expect(host.state.switched).toEqual([GPT, OPUS]);
  await heard(host);
  // It was for that limit alone.
  await begin(host);
  expect(await host.refuse(OPUS, claudeLimit())).toEqual({ retry: false });
  expect(host.state.switched).toHaveLength(2);
});

test("Given `ask` near the limit, When the person types the command, Then it is tidied up now and goes on at the limit; words behind it are the next message", async () => {
  set("ask");
  const { root } = standingRepo();
  const host = await boot(root, OPUS);
  await begin(host);
  await step(host, OPUS, 400_000, claude(0.93));
  await end(host);
  const tokens = { input: 10, output: 90, reasoning: 0, cache: { read: 399_900, write: 0 } };
  host.state.stored.push({ type: "assistant", model: OPUS, tokens });
  await host.command("wk-next-model", "and now the tests");
  expect([host.state.switched, host.state.compacted.length]).toEqual([[], 1]);
  expect(host.state.prompts).toMatchObject([{ text: "and now the tests" }]);
  await begin(host);
  expect(await host.refuse(OPUS, claudeLimit())).toMatchObject({ retry: true });
  expect(host.state.switched).toEqual([GPT]);
});

test("Given `off` and no second model, When the person types the command at the limit, Then one line says until when it holds and that this is switched off here", async () => {
  set("off", ["claude-agent/opus"]);
  const { root } = standingRepo();
  const host = await boot(root, OPUS);
  await begin(host);
  await host.refuse(OPUS, claudeLimit());
  await end(host, "failed", { error: claudeLimit() });
  expect(lines(host)).toEqual([]);
  await host.command("wk-next-model");
  expect(lines(host)).toEqual([
    "Claude Opus: limit until 14:00. Going on with another model is switched off here.",
  ]);
  expect(host.state.switched).toEqual([]);
});

test("Given no limit is near, When the person types the command, Then nothing changes and one line says so", async () => {
  set("ask");
  const { root } = standingRepo();
  const host = await boot(root, OPUS);
  await begin(host);
  await step(host, OPUS, 400_000, claude(0.3));
  await end(host);
  await host.command("wk-next-model");
  await settle();
  expect([host.state.switched, host.state.compacted, host.state.prompts]).toEqual([[], [], []]);
  expect(lines(host)).toHaveLength(1);
  expect(lines(host)[0]).toContain("not near its limit");
});

test("Given the person picks a model while the next one works, Then the line says who got the conversation and that the session stays, not that it comes back", async () => {
  set("auto");
  const { root } = standingRepo();
  const host = await boot(root, OPUS);
  await begin(host);
  await host.refuse(OPUS, claudeLimit());
  await heard(host);
  await pick(host, QWEN);
  await end(host);
  expect(lines(host)).toHaveLength(1);
  expect(lines(host)[0]).toBe(
    "Claude Opus was used up, so GPT-6 got the whole conversation. Your model stays.",
  );
});

test.each([["ended"], ["failed"]])(
  "Given the command near the limit, Then its line comes once the compaction %s: beside it, it would cost a turn",
  async (how) => {
    set("ask");
    const { root } = standingRepo();
    const host = await boot(root, OPUS);
    await begin(host);
    await step(host, OPUS, 400_000, claude(0.93));
    await end(host);
    const tokens = { input: 10, output: 90, reasoning: 0, cache: { read: 399_900, write: 0 } };
    host.state.stored.push({ type: "assistant", model: OPUS, tokens });
    await host.command("wk-next-model");
    await settle();
    expect([host.state.compacted.length, lines(host).length]).toEqual([1, 3]);
    await begin(host);
    await host.emit(`session.compaction.${how}`, { sessionID: LEAD, text: "" });
    await end(host);
    expect(lines(host)).toHaveLength(4);
    expect(lines(host)[3]).toBe(
      "At the limit of Claude Opus this session goes on with GPT-6 until the reset.",
    );
  },
);

test("Given a plan's limit that the host takes for a short rate limit, Then `auto` goes on and `ask` says its line; a real short one is left to the host", async () => {
  set("auto");
  const later = { retry: true, delay: 9_000 };
  const plan = { type: "provider.rate-limit", message: "Weekly token limit · resets in 3h" };
  const { root } = standingRepo();
  const host = await boot(root, OPUS);
  await begin(host);
  const short = { type: "provider.rate-limit", message: "Too many requests", status: 429 };
  expect(await host.refuse(OPUS, short, 2, LEAD, later)).toEqual(later as never);
  expect([host.state.switched, exhaustedProviders()]).toEqual([[], []]);
  expect(await host.refuse(OPUS, plan, 3, LEAD, later)).toMatchObject({ retry: true, delay: 0 });
  expect(host.state.switched).toEqual([GPT]);

  clearExhausted("claude-agent");
  set("ask");
  const { root: second } = standingRepo();
  const asks = await boot(second, OPUS);
  await begin(asks);
  await end(asks, "failed", { error: plan });
  expect(lines(asks)).toHaveLength(3);
  expect(lines(asks)[0]).toContain("/wk-next-model");
});

test("Given every line about a limit, in each language and with the long names of models, Then each fits one row of a window of 700 points (105 letters, measured)", () => {
  const names = new Map([
    ["claude-agent/opus", "Claude Opus 5.6"],
    ["openai/gpt-6", "GPT-6 Codex"],
    ["openai", "OpenCode Console"],
  ]);
  const at = Date.now() + HOUR;
  const near = { window: "5h", used: 0.92, resetsAt: at } as const;
  const moved = {
    who: "claude-agent/opus",
    reset: at,
    sent: ["openai/gpt-6"],
    on: "openai/gpt-6",
    after: 0,
  };
  for (const locale of ["en", "es-CL", "pt"]) {
    const words = nextLines(locale, names);
    const all = [
      ...words.askNear(OPUS, near, GPT),
      ...words.askHit(OPUS, at, GPT),
      ...words.none(OPUS, at, { next: null, others: 0, free: null }),
      ...words.none(OPUS, at, { next: null, others: 0, free: null }, true),
      ...words.none(OPUS, at, { next: null, others: 1, free: at }),
      words.tidied(OPUS, near, GPT),
      words.ready(OPUS, GPT),
      words.noNeed(OPUS),
      words.back(OPUS),
      ...words.unsaid({ moved }),
      ...words.unsaid({ moved: { ...moved, theirs: true } }),
      ...words.unsaid({ moved: { ...moved, on: null } }),
    ];
    for (const line of all) {
      expect(line.length, line).toBeLessThanOrEqual(100);
      expect(line, line).not.toMatch(/openai|claude-agent|\n/u);
    }
  }
  // Two providers call their model the same: then the line says whose it is.
  const same = new Map([
    ["claude-agent/opus", "Opus"],
    ["anthropic/opus", "Opus"],
  ]);
  expect(nextLines("en", same).ready(OPUS, { providerID: "anthropic", id: "opus" })).toContain(
    "Opus (claude-agent) this session goes on with Opus (anthropic)",
  );
});

// Windows makes a link only with a right of its own.
test.skipIf(process.platform === "win32")(
  "Given the hooks folder of the store cannot be read, When the state of a session is read, Then it is as with no file",
  () => {
    const { root } = standingRepo();
    // A link to itself: every read of a file in it throws ELOOP.
    symlinkSync("hooks", path.join(root, ".git", "workit", "hooks"));
    expect(
      readNext({
        host: "opencode",
        cwd: root,
        session: { id: LEAD, agentId: null },
      } as HookInput),
    ).toEqual({});
  },
);
