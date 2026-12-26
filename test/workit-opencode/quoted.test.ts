// A question answered with a quote in the chat of OpenCode (docs/specs/catch-up.md):
// the panel has the person's words as soon as the message arrives, and the end of
// the turn settles it. The shape of a quote is the one OpenCode Desktop 2.6.7 sent.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { recordAnswerAsks, type HookInput } from "@/packages/workit-core/src/hooks/index";
import { readAsks } from "@/packages/workit-core/src/needs-you";
import { LEAD, cleanup, standingRepo } from "../workit-core/hooks/standing-fixture";
import { fakeHost } from "./fake-host";

const MODEL = { providerID: "openai", id: "gpt-6" };
const ROWS = "Which rows do you want, A or B?";
const LABELS = "Shall I print the labels twice?";
const LINE = "- **A:** you can read everything right away.";
const ANSWER = `Two ways:\n${LINE}\n- **B:** one line each.\n\n**Needs you**\n1. ${ROWS} (I recommend: A, it is quick)`;
const QUOTED = "- A: you can read everything right away.";
const saved = { ...process.env };
let dir = "";
let stops: (() => void)[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "wk-quoted-"));
  process.env.WORKIT_CONFIG_DIR = dir;
  process.env.WORKIT_STATE_DIR = path.join(dir, "state");
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  cleanup();
  for (const key of ["WORKIT_CONFIG_DIR", "WORKIT_STATE_DIR"])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  rmSync(dir, { recursive: true, force: true });
});

type Row = {
  text: string;
  sign: string;
  note?: string;
  acts?: { label: string }[];
  quote?: string;
};
type Panel = { workitCatchUp: { tabs: { count: string; items: Row[] }[] } };

const setup = async (answer = ANSWER) => {
  const { root } = standingRepo();
  const told: number[] = [];
  let rpc: { catchUp: (input: object) => Promise<Panel> };
  const host = await fakeHost(root, LEAD, MODEL, {
    rpc: {
      register: async (_: object, methods: typeof rpc) => {
        rpc = methods;
        return { events: { emit: async () => void told.push(Date.now()) } };
      },
    },
  });
  stops.push(host.stop);
  const input: HookInput = {
    host: "opencode",
    cwd: root,
    session: { id: LEAD, agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  };
  const says = (text: string) =>
    host.state.stored.push({
      type: "assistant",
      time: { created: Date.now(), completed: Date.now() },
      finish: "stop",
      content: [{ type: "text", text }],
    });
  await host.prompt("plan the rows", "msg_1");
  says(answer);
  recordAnswerAsks(input, answer);
  const panel = async () =>
    (await rpc.catchUp({ sessionID: LEAD, left: true })).workitCatchUp.tabs[0];
  await panel();
  const inbox = (what: string, id: string, more: object = {}) =>
    host.emit(`session.inbox.${what}`, { sessionID: LEAD, inboxID: id, ...more });
  return {
    host,
    told,
    panel,
    row: async (text: string) => (await panel()).items.find((each) => each.text === text),
    hidden: async () => (await panel()).items.find((each) => each.text.includes("earlier")),
    queue: async (id: string, quote: string, words: string) => {
      const text = `> ${quote}\n\n${words}`;
      const comments = [{ type: "quote", text: quote, comment: words }];
      const metadata = { displayText: "", comments, attachments: [] };
      await host.prompt(text, id, "steer", metadata);
      await inbox("enqueued", id, { item: { type: "user", payload: { text, metadata } } });
    },
    inbox,
    arrive: async (id: string) => {
      host.state.time = { created: 1, updated: Date.now(), busy: Date.now(), idle: 2 };
      await inbox("delivered", id);
      await Bun.sleep(5);
    },
    ends: async (text: string, type = "succeeded") => {
      says(text);
      host.state.outcome = type;
      host.state.time = { ...host.state.time, idle: Date.now() + 1 };
      await host.emit(`session.execution.${type}`, { sessionID: LEAD });
      await Bun.sleep(30);
    },
    open: () => {
      const asks = readAsks(root, null);
      if (!asks.ok) throw new Error(asks.error);
      return asks.value.open.map(({ text }) => text);
    },
  };
};

test("Given one open question, When a line of its choice A is quoted with 'yeah', Then the panel is told, the row has the words and no Agree, and it is gone when the turn ends", async () => {
  const at = await setup();
  expect((await at.row(ROWS))?.acts?.map(({ label }) => label)).toEqual(["Agree"]);
  await at.queue("msg_2", QUOTED, "yeah");
  // In the queue it can still be taken out.
  expect((await at.row(ROWS))?.sign).toBe("open");
  at.told.splice(0);
  await at.arrive("msg_2");
  expect(await at.row(ROWS)).toEqual({
    id: expect.any(String),
    sign: "work",
    text: ROWS,
    note: "Your reply: yeah",
  } as unknown as Row);
  // An answered question is not counted.
  expect((await at.panel()).count).toBe("");
  await Bun.sleep(1100);
  expect(at.told).toHaveLength(1);
  await at.ends("A it is. Nothing is waiting for you.");
  expect(at.open()).toEqual([]);
  expect(await at.row(ROWS)).toBeUndefined();
  expect((await at.hidden())?.text).toBe("1 earlier question, not asked again");
});

test("Given one open question, When it is quoted with 'why A?', Then the row has the words and keeps Agree, and after the turn it waits as before", async () => {
  const at = await setup();
  const before = await at.row(ROWS);
  await at.queue("msg_2", ROWS, "why A?");
  await at.arrive("msg_2");
  const row = await at.row(ROWS);
  expect(row).toMatchObject({ sign: "open", note: "Your reply: why A? · A, it is quick" });
  expect(row?.acts).toEqual(before?.acts);
  expect((await at.panel()).count).toBe("1");
  await at.ends("It needs no click. Nothing else is waiting for you.");
  expect(at.open()).toEqual([ROWS]);
  expect(await at.row(ROWS)).toEqual(before);
});

test("Given two open questions, When one is answered with a quote, Then the other keeps its Agree and stays", async () => {
  const at = await setup(`${ANSWER}\n2. ${LABELS} (I recommend: no)`);
  const other = await at.row(LABELS);
  await at.queue("msg_2", `${ROWS} (I recommend: A, it is quick)`, "b");
  await at.arrive("msg_2");
  expect((await at.row(ROWS))?.note).toBe("Your reply: b");
  expect(await at.row(LABELS)).toEqual(other);
  await at.ends("B it is.");
  expect(at.open()).toEqual([LABELS]);
});

test("Given a quote that answers, When the message is taken out of the queue, taken back, or its run stops, Then the question waits as before; taken back after the turn it is open again", async () => {
  const at = await setup();
  const before = await at.row(ROWS);
  await at.queue("msg_2", QUOTED, "yeah");
  await at.inbox("cancelled", "msg_2");
  await at.ends("Fine.");
  expect(await at.row(ROWS)).toEqual(before);

  await at.queue("msg_3", QUOTED, "yeah");
  await at.arrive("msg_3");
  await at.ends("A it", "interrupted");
  expect(await at.row(ROWS)).toEqual(before);
  await at.ends("Fine.");
  expect(at.open()).toEqual([ROWS]);

  const takeBack = async (id: string) => {
    at.host.state.stored.push({ type: "user", id, time: { created: Date.now() } });
    await at.host.emit("session.revert.staged", { sessionID: LEAD, revert: { messageID: id } });
    await at.host.emit("session.revert.committed", { sessionID: LEAD });
    await Bun.sleep(20);
    at.host.state.stored.pop();
  };
  await at.queue("msg_4", QUOTED, "yeah");
  await at.arrive("msg_4");
  await takeBack("msg_4");
  expect(await at.row(ROWS)).toEqual(before);
  await at.ends("Fine.");
  expect(at.open()).toEqual([ROWS]);

  await at.queue("msg_5", QUOTED, "yeah");
  await at.arrive("msg_5");
  await at.ends("A it is.");
  expect(at.open()).toEqual([]);
  await takeBack("msg_5");
  expect(at.open()).toEqual([ROWS]);
});

test("Given a decision that the agent records with the tool, When it has the words of an open question and the person wrote since, Then that one is settled", async () => {
  const at = await setup(`**Needs you**\n1. ${LABELS} (I recommend: no)`);
  const decide = () =>
    at.host.tool("workit_decision", {
      action: "record",
      purpose: "design",
      presented: LABELS,
      response: "stated",
      choice: "Once is enough",
    });
  expect((await decide()).ok).toBe(true);
  expect(at.open()).toEqual([LABELS]);
  await at.host.prompt("once is enough", "msg_2");
  expect((await decide()).ok).toBe(true);
  expect(at.open()).toEqual([]);
});
