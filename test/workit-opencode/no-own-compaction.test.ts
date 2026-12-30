// When a long session compacts is OpenCode's own setting: Workit starts none,
// also with what 5.0.1 left behind, and adds the same to each one as before
// (docs/specs/after-compaction.md). The events are the ones 2.6.7 sends.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendObserved } from "@/packages/workit-core/src/ledger";
import { sessionMarkerFile } from "@/packages/workit-core/src/hooks/session-marker";
import { LEAD, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";
import { checkpoint, fakeHost, textOf, user } from "./fake-host";

const MODEL = { id: "opus", providerID: "claude-agent" };
const MINUTE = 60_000;
const KEYS = ["WORKIT_CONFIG_DIR", "WORKIT_CONFIG", "WORKIT_STATE_DIR"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const stops: (() => void)[] = [];
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "workit-no-own-compaction-"));
  delete process.env.WORKIT_CONFIG;
  process.env.WORKIT_CONFIG_DIR = path.join(dir, "config");
  process.env.WORKIT_STATE_DIR = path.join(dir, "state");
  for (const each of ["config", "state"]) mkdirSync(path.join(dir, each));
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  cleanup();
  for (const key of KEYS)
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  rmSync(dir, { recursive: true, force: true });
});

const boot = async (root: string, known?: Parameters<typeof fakeHost>[3]) => {
  const host = await fakeHost(root, LEAD, MODEL, known);
  stops.push(host.stop);
  return host;
};
type Host = Awaited<ReturnType<typeof boot>>;
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 40; turn += 1) await new Promise((done) => setImmediate(done));
};
const used = (tokens: number) => ({
  input: 10,
  output: 90,
  reasoning: 0,
  cache: { read: tokens - 100, write: 0 },
});
const run = async (host: Host, tokens: number): Promise<void> => {
  const now = Date.now();
  await host.emit("session.execution.started", { sessionID: LEAD });
  host.state.stored.push(
    { type: "user", time: { created: now - 10 * MINUTE } },
    { type: "assistant", model: MODEL, tokens: used(tokens), time: { created: now } },
  );
  host.state.time = { created: 1, updated: now, busy: now - 5, idle: now };
  await host.emit("session.step.started", { sessionID: LEAD, model: MODEL, started: now });
  await host.emit("session.step.ended", { sessionID: LEAD, tokens: used(tokens) });
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await settle();
};
const actor = { host: "opencode" as const, session: LEAD, agentId: null };

/** What the plugin of 5.0.1 kept of a session, beside its marker. */
const oldState = (root: string, state: string): string => {
  const input = {
    host: "opencode" as const,
    cwd: root,
    session: { id: LEAD, agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" as const },
  };
  const file = `${sessionMarkerFile(input, LEAD)}.break`;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, state);
  return file;
};

const now = Date.now();
const BEGUN = { idle: now - 1_000, at: now - 1_000, settings: '["auto",null]' };
test.each([
  ["nothing of 5.0.1", null],
  [
    "a tidy-up of 5.0.1 that is pending",
    JSON.stringify({ ...BEGUN, fails: 1, pending: { before: 410_000, soon: false } }),
  ],
  ["one that gave up", JSON.stringify({ ...BEGUN, fails: 2, told: true })],
  ["a state file cut short", '{"at":17'],
])(
  "Given `breaks: auto` and %s, When a session of 410,000 tokens ends a run, its PR lands and it is idle over a restart, Then Workit starts no compaction, says nothing and sets no timer for one; the host's own then has its recap",
  async (_name, left) => {
    const { root } = standingRepo();
    const config = path.join(dir, "config", "config.json");
    writeFileSync(config, JSON.stringify({ breaks: "auto", breaksSetAt: "2026-12-01T00:00:00Z" }));
    writeFileSync(path.join(dir, "state", "breaks-told"), "");
    const file = left === null ? null : oldState(root, left);
    const timers = spyOn(globalThis, "setTimeout");
    try {
      let host = await boot(root);
      await host.question("Tabs or one page?");
      appendObserved(root, { type: "pr.merged", pr: 12, title: "fix: a", branch: "fix/a", actor });
      await run(host, 410_000);
      const { stored, time } = host.state;
      expect([host.state.compacted, host.state.sent]).toEqual([[], []]);
      stops.splice(0).forEach((stop) => stop());
      host = await boot(root, { stored, time });
      await settle();
      await run(host, 420_000);
      expect([host.state.compacted, host.state.sent]).toEqual([[], []]);
      // The moments were a minute and more away.
      expect(timers.mock.calls.filter(([, ms]) => (ms ?? 0) >= MINUTE)).toEqual([]);

      const asked = await host.compaction([user("hello", "msg_1")]);
      expect(textOf(asked.messages.at(-1))).toContain("## For the record");
      await host.emit("session.compaction.ended", { sessionID: LEAD, text: "## Objective\n- a" });
      await host.emit("session.execution.succeeded", { sessionID: LEAD });
      await settle();
      const { messages } = await host.request([checkpoint("msg_c", "## Objective\n- a")]);
      expect(textOf(messages[1])).toContain("Tabs or one page?");
      expect(host.state.sent).toEqual([]);
      // Nothing of the person's setup is touched.
      expect(JSON.parse(readFileSync(config, "utf8")).breaks).toBe("auto");
      if (file) expect(readFileSync(file, "utf8")).toBe(left as string);
      expect(existsSync(path.join(dir, "state", "breaks-told"))).toBe(true);
    } finally {
      timers.mockRestore();
    }
  },
);

/** As 5.0.1 left it in a session: the text and the mark are written out here on purpose. */
const OLD_LINE = {
  ...user("(a line of Workit on the screen of the user, not a message)", "msg_line"),
  metadata: { workitLine: true },
};
/** The one that this version sends. */
const newLine = async (host: Host) => {
  host.state.stored.push({ type: "assistant", model: MODEL, tokens: used(1_000) });
  await host.command("workit-next-model");
  await settle();
  const { text, metadata } = host.state.sent[0];
  expect(text).not.toMatch(/turn|word|answer|nothing to do/iu);
  return { ...user(text, "msg_line"), metadata };
};
const person = "do it in the other file please";
test.each([
  ["a message", [user(person, "msg_2")]],
  ["a helper's result", [user("<background-result>done</background-result>", "msg_2")]],
])(
  "Given a line on the screen, of this version or left by 5.0.1, and then %s, Then the model reads nothing of the line",
  async (_name, after) => {
    const host = await boot(standingRepo().root);
    const start = [user("before", "msg_1"), { ...user("ok", "msg_a"), role: "assistant" }];
    for (const line of [OLD_LINE, await newLine(host)])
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

test("Given a `/compact` that finds a line waiting, of this version or left by 5.0.1, Then the turn it starts is told to end; the next message is not", async () => {
  const host = await boot(standingRepo().root);
  for (const line of [OLD_LINE, await newLine(host)]) {
    const history = [checkpoint("msg_c", "x"), line];
    const alone = (await host.request(history)).messages;
    expect(textOf(alone.at(-1))).toContain("the user wrote nothing");
    const next = [...history, { ...user("ok", "msg_a"), role: "assistant" }, user(person, "msg_2")];
    expect(JSON.stringify((await host.request(next)).messages)).not.toContain(
      "the user wrote nothing",
    );
  }
});
