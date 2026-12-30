// The catch-up above the message box of OpenCode Desktop, on the server's side: a window that takes it
// gets it alone, one that does not costs nobody the text, and the person's next message takes it away.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitingForPerson } from "@/packages/workit-core/src/needs-you";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { LEAD, cleanup } from "../workit-core/hooks/standing-fixture";
import { MODEL, awayHost } from "./away-host";
import { user, type CardEvent, type CardRpc } from "./fake-host";

setDefaultTimeout(spawnHeavyTimeout());

const COMMAND = "wk-catch-up";
const RUNNING = { created: 1, updated: 40, busy: 30, idle: 20 };
const CLAUDE = { providerID: "claude-agent", id: "claude-opus-5" };
const saved = { ...process.env };
let dir = "";
let stops: (() => void)[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "wk-part-"));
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

type Card = { title: string; line: string; isOpen: boolean; asks: { quote: string }[] };
type Does = (event: { session: string; id: string }, rpc: CardRpc) => unknown;
/** `does`: what each window does with one that is offered. `cards`: what the windows got. */
const setup = async (
  does: "takes" | Does,
  time?: Parameters<typeof awayHost>[0],
  model: Record<string, unknown> = MODEL,
) => {
  const events: CardEvent[] = [];
  const cards: Card[] = [];
  const take: Does = async ({ id }, rpc) => {
    const card = await rpc.take({ id });
    if (card.title) cards.push(card);
  };
  const { root, host } = await awayHost(time, model, (event, rpc) => {
    events.push(event);
    if (event.id) return (does === "takes" ? take : does)({ ...event, id: event.id }, rpc);
  });
  stops.push(host.stop);
  return {
    root,
    host,
    events,
    cards,
    /** What stands in the conversation of the catch-up. */
    lines: () =>
      host.state.sent.flatMap(({ description }) =>
        /^(?:Needs you|You were away)/u.test(description ?? "") ? [description] : [],
      ),
    /** The visible messages of any kind. */
    seen: () => host.state.sent.filter(({ description }) => description),
    notes: () => host.state.sent.map(({ text }) => text).join("\n"),
  };
};
const open = (root: string): number => {
  const read = waitingForPerson(root, LEAD);
  return read.ok ? read.value.length : -1;
};

test("Given a window that takes it, When the person runs the command, Then the card is open and the conversation has nothing; the model hears of it with the next message, unseen", async () => {
  const { host, cards, events, seen, notes } = await setup("takes");
  await host.command(COMMAND);
  expect(events).toEqual([{ session: LEAD, id: expect.any(String) }]);
  expect(cards).toEqual([
    expect.objectContaining({ title: "Needs you (1)", line: "Pick a color", isOpen: true }),
  ]);
  expect(host.state.sent).toEqual([]);
  await host.prompt("hello", "msg_1");
  expect(notes()).toContain("the user ran /wk-catch-up. The catch-up is in a card");
  expect(notes()).not.toContain("folded to its first line");
  expect(seen()).toEqual([expect.objectContaining({ description: "Workit: what is open" })]);
  await host.prompt("and this", "msg_2");
  expect(notes().match(/the user ran/gu)).toHaveLength(1);
  // It counts as told: nothing comes by itself after it.
  expect(cards).toHaveLength(1);
});

test("Given a person who is back, When they write, Then the closed card is there before the run, and their next message takes it away", async () => {
  for (const model of [MODEL, CLAUDE]) {
    const { host, cards, events, lines, notes } = await setup("takes", undefined, model);
    await host.prompt("hello", "msg_1");
    expect(cards, model.id).toEqual([
      expect.objectContaining({ title: "Needs you (1)", isOpen: false }),
    ]);
    expect(lines(), model.id).toEqual([]);
    expect(notes().match(/the user was away/gu), model.id).toHaveLength(1);
    expect(events, model.id).toHaveLength(1);
    await host.prompt("go on", "msg_2");
    expect(events.at(-1), model.id).toEqual({ session: LEAD });
    await host.prompt("go on", "msg_3");
    expect(events, model.id).toHaveLength(2);
  }
});

test("Given no window that takes it, Then the line in the conversation comes, once, and a window that is late gets nothing", async () => {
  const late: Promise<unknown>[] = [];
  const { host, lines, events } = await setup(({ id }, rpc) => {
    late.push(Bun.sleep(900).then(() => rpc.take({ id })));
  });
  await host.command(COMMAND);
  expect(lines()).toHaveLength(1);
  expect(await Promise.all(late)).toEqual([{}]);
  await host.prompt("hello", "msg_1");
  expect(lines()).toHaveLength(1);
  // Nothing was shown, so there is nothing to take away.
  expect(events).toHaveLength(1);
});

test("Given a run, When the person asks, Then a window shows it at once, and nothing waits for the end of the run", async () => {
  const { host, cards, seen } = await setup("takes", RUNNING);
  await host.command(COMMAND);
  expect(cards).toHaveLength(1);
  await host.after();
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await Bun.sleep(100);
  expect(cards).toHaveLength(1);
  expect(seen()).toEqual([]);
});

test("Given a run that ends while no window answers, Then the line still comes", async () => {
  const made = await setup(
    () => made.host.emit("session.execution.succeeded", { sessionID: LEAD }),
    RUNNING,
  );
  setTimeout(() => {
    made.host.state.time = { created: 1, updated: 50, busy: 30, idle: 50 };
  }, 50);
  await made.host.command(COMMAND);
  await Bun.sleep(300);
  expect(made.lines()).toHaveLength(1);
});

test("Given a terminal that shows the session too, Then its line comes beside the card, whichever is first", async () => {
  for (const isFirst of [true, false]) {
    const cards: unknown[] = [];
    const { host, lines } = await setup(async ({ id }, rpc) => {
      if (isFirst) await rpc.line({ id });
      cards.push(await rpc.take({ id }));
      if (!isFirst) await rpc.line({ id });
    });
    await host.command(COMMAND);
    await Bun.sleep(300);
    expect(cards).toEqual([expect.objectContaining({ title: "Needs you (1)" })]);
    expect(lines()).toHaveLength(1);
  }
  const alone = await setup(({ id }, rpc) => rpc.line({ id }));
  await alone.host.command(COMMAND);
  await Bun.sleep(300);
  expect(alone.lines()).toHaveLength(1);
});

test("Given the command again, Then the card is replaced and two windows on the session both have it", async () => {
  const { host, cards, events } = await setup(async ({ id }, rpc) => {
    cards.push(await rpc.take({ id }), await rpc.take({ id }));
  });
  await host.command(COMMAND);
  await host.command(COMMAND);
  expect(new Set(events.map(({ id }) => id)).size).toBe(2);
  expect(cards.map(({ title }) => title)).toEqual(Array(4).fill("Needs you (1)"));
});

test("Given the answer that the person wrote on the card's quote, Then the question is settled before the agent is told what is open", async () => {
  const { root, host, cards, notes } = await setup("takes");
  await host.command(COMMAND);
  const [{ quote }] = cards[0].asks;
  const says = (comment?: string) => ({
    displayText: "",
    comments: [{ type: "quote", text: quote, ...(comment ? { comment } : {}) }],
    attachments: [],
  });
  await host.prompt("> Pick a color\n> I recommend: blue", "msg_1", "steer", says());
  expect(open(root)).toBe(1);
  await host.prompt("> Pick a color\n> I recommend: blue\n\nok", "msg_2", "steer", says("ok"));
  expect(open(root)).toBe(0);
  await host.request([user("x", "msg_2")]);
  expect(notes().match(/still open for the user/gu)).toHaveLength(1);
});
