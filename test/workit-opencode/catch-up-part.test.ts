// The catch-up above the message box of OpenCode Desktop, on the server's side: a window that takes it
// gets it alone, one that does not costs nobody the text, and the person's next message takes it away.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPart } from "@/packages/workit-opencode/src/v2/catch-up-part";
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

type Card = { title: string; line: string; asks: { quote: string }[] };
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
    /** The person comes back to a window that shows the session. */
    looks: async (session = LEAD) => {
      await host.rpc!.back({ session });
      await Bun.sleep(100);
    },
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
    expect.objectContaining({ title: "Needs you (1)", line: "Pick a color" }),
  ]);
  expect(host.state.sent).toEqual([]);
  await host.prompt("hello", "msg_1");
  expect(notes()).toContain("the user ran /wk-catch-up. The catch-up is in a card");
  expect(notes()).not.toContain("folded to its first line");
  expect(notes()).toContain("still open for the user");
  expect(seen()).toEqual([]);
  await host.prompt("and this", "msg_2");
  expect(notes().match(/the user ran/gu)).toHaveLength(1);
  // It counts as told: nothing comes by itself after it.
  expect(cards).toHaveLength(1);
});

test("Given a person who is back, When they write, Then the card is there before the run, and their next message takes it away", async () => {
  for (const model of [MODEL, CLAUDE]) {
    const { host, cards, events, lines, seen, notes } = await setup("takes", undefined, model);
    await host.prompt("hello", "msg_1");
    expect(cards, model.id).toEqual([expect.objectContaining({ title: "Needs you (1)" })]);
    expect(lines(), model.id).toEqual([]);
    expect(notes().match(/the user was away/gu), model.id).toHaveLength(1);
    expect(events, model.id).toHaveLength(1);
    // The card says it all: no line of any kind stands beside it.
    expect(seen(), model.id).toEqual([]);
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

test("Given a person who is back at the window, Then the card is there without a word, once for two windows, and the first message brings no second one but tells the model, once", async () => {
  for (const model of [MODEL, CLAUDE]) {
    const { host, looks, cards, events, seen, notes } = await setup("takes", undefined, model);
    await Promise.all([looks(), looks()]);
    await looks();
    expect(cards, model.id).toEqual([expect.objectContaining({ title: "Needs you (1)" })]);
    expect(host.state.sent, model.id).toEqual([]);
    await host.prompt("hello", "msg_1");
    await host.prompt("go on", "msg_2");
    expect(cards, model.id).toHaveLength(1);
    expect(events.slice(1), model.id).toEqual([{ session: LEAD }]);
    expect(
      notes().match(/the user was away 5 h; the catch-up is in a card/gu),
      model.id,
    ).toHaveLength(1);
    expect(seen(), model.id).toEqual([]);
  }
});

test("Given a window that hears no event yet, as right after its start, Then the answer to its question names the card", async () => {
  const { host } = await setup(() => {});
  const { id } = (await host.rpc!.back({ session: LEAD })) as { id: string };
  // The answer got lost on its way: the next one names the same card.
  expect(await host.rpc!.back({ session: LEAD })).toEqual({ id });
  expect(await host.rpc!.take({ id })).toMatchObject({ title: "Needs you (1)" });
});

test("Given a card that stands, When the window part starts again, Then it gets the same one, until the person closes it", async () => {
  const { host, looks, cards, events } = await setup("takes");
  await looks();
  const { id } = events[0];
  expect(await host.rpc!.back({ session: LEAD })).toEqual({ id });
  expect(await host.rpc!.take({ id: id! })).toMatchObject({ title: "Needs you (1)" });
  await host.rpc!.close({ id: id! });
  // Also in a second window.
  expect(events.at(-1)).toEqual({ session: LEAD });
  expect(await host.rpc!.back({ session: LEAD })).toEqual({});
  await host.prompt("hello", "msg_1");
  expect(cards).toHaveLength(1);
});

test("Given a card of a look that no window took, When the command shows it, Then only that one is there, and nothing comes after it", async () => {
  const shown: unknown[] = [];
  let isBusy = true;
  const { host, looks, events, seen } = await setup(async ({ id }, rpc) => {
    if (!isBusy) shown.push(await rpc.take({ id }));
  });
  await looks();
  isBusy = false;
  await host.command(COMMAND);
  expect(shown).toHaveLength(1);
  expect(await host.rpc!.take({ id: events[0].id! })).toEqual({});
  expect(await host.rpc!.back({ session: LEAD })).toEqual({ id: events[1].id });
  await host.prompt("hello", "msg_1");
  await host.prompt("go on", "msg_2");
  expect(shown).toHaveLength(1);
  expect(seen()).toEqual([]);
});

test("Given a run, When the person is back at the window, Then the card is there at once", async () => {
  const { looks, cards, host } = await setup("takes", RUNNING);
  await looks();
  expect(cards).toHaveLength(1);
  expect(host.state.sent).toEqual([]);
});

test("Given a helper's session in the window, Then a look brings nothing, and the lead's card still comes", async () => {
  const { looks, events, cards } = await setup("takes");
  await looks("ses_helper");
  expect(events).toEqual([]);
  await looks();
  expect(cards).toHaveLength(1);
});

test("Given an announced absence, When the person looks and then writes, Then the look shows the card and the message ends the absence", async () => {
  const { host, looks, cards, notes } = await setup("takes");
  const file = path.join(process.env.WORKIT_STATE_DIR!, "away.json");
  const since = new Date(Date.now() - 280 * 60_000).toISOString();
  writeFileSync(file, JSON.stringify({ since, until: null }));
  await looks();
  expect(cards).toHaveLength(1);
  expect(readFileSync(file, "utf8")).toContain(since);
  await host.prompt("hello", "msg_1");
  expect(existsSync(file)).toBe(false);
  expect(cards).toHaveLength(1);
  expect(notes().match(/the user was away/gu)).toHaveLength(1);
});

test("Given a card that no window took yet, When the person writes, Then their message brings it at once, and the late window gets nothing", async () => {
  const { host, looks, lines } = await setup(() => {});
  const { id } = (await host.rpc!.back({ session: LEAD })) as { id: string };
  await looks();
  expect(host.state.sent).toEqual([]);
  await host.prompt("hello", "msg_1");
  expect(lines()).toHaveLength(1);
  expect(await host.rpc!.take({ id })).toEqual({});
});

test("Given a slow window, When the person is back at it, Then the card waits for it, since no message does", async () => {
  const cards: unknown[] = [];
  const { host, looks } = await setup(async ({ id }, rpc) => {
    await Bun.sleep(900);
    cards.push(await rpc.take({ id }));
  });
  await looks();
  await Bun.sleep(1_000);
  expect(cards).toEqual([expect.objectContaining({ title: "Needs you (1)" })]);
  await host.prompt("hello", "msg_1");
  expect(host.state.sent.filter(({ description }) => description)).toEqual([]);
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

/** The metadata of a message with this question alone, as 2.6.7 sends it: a note once something is written on it. */
const onQuote = (text: string, comment?: string) => ({
  displayText: "",
  comments: [
    comment
      ? { type: "note", origin: "workit", label: text, subject: text, comment, title: text }
      : { type: "quote", text },
  ],
  attachments: [],
});

test("Given what the person wrote on the card's quote, Then the question stays open and the agent hears which one it was, unseen", async () => {
  for (const model of [MODEL, CLAUDE]) {
    const { root, host, cards, seen, notes } = await setup("takes", undefined, model);
    await host.command(COMMAND);
    const [{ quote }] = cards[0].asks;
    await host.prompt("> Pick a color\n> I recommend: blue", "msg_1", "steer", onQuote(quote));
    expect(open(root)).toBe(1);
    const before = seen().length;
    await host.prompt("> Pick a color\n\nok", "msg_2", "steer", onQuote(quote, "ok"));
    expect(open(root)).toBe(1);
    expect(notes(), model.id).toMatch(/wrote on a quote.*\[a1b2c3\] "Pick a color".*- Settled: /u);
    expect(seen(), model.id).toHaveLength(before);
    await host.request([user("x", "msg_2")]);
    expect(notes().match(/still open for the user/gu), model.id).toHaveLength(1);
  }
});

test("Given words on a quote during a run, Then the agent hears of it after the next tool, once", async () => {
  for (const model of [MODEL, CLAUDE]) {
    const { root, host, cards, notes } = await setup("takes", RUNNING, model);
    await host.command(COMMAND);
    const [{ quote }] = cards[0].asks;
    await host.prompt("> Pick a color\n\nok", "msg_1", "steer", onQuote(quote, "ok"));
    expect(open(root)).toBe(1);
    expect(notes()).not.toContain("wrote on a quote");
    await host.after();
    await host.after();
    expect(notes().match(/wrote on a quote/gu), model.id).toHaveLength(1);
  }
});

test("Given a terminal beside the window when the card comes by itself, Then its line is the short one, and the agent hears of no command", async () => {
  const { host, lines, notes } = await setup(async ({ id }, rpc) => {
    await rpc.line({ id });
    await rpc.take({ id });
  });
  await host.prompt("hello", "msg_1");
  await Bun.sleep(300);
  expect(lines()).toHaveLength(1);
  expect(lines()[0]).toMatch(/^Needs you \(1\) {2}1\. Pick a color/u);
  expect(lines()[0].split("\n").length).toBeLessThanOrEqual(8);
  expect(notes()).not.toContain("the user ran");
  expect(notes()).toContain("is on their screen");
});

test("Given a run that begins while no window answers, Then the line waits for its end, so it starts no turn", async () => {
  const { host, lines } = await setup(() => {});
  setTimeout(() => {
    host.state.time = { created: 1, updated: 40, busy: 30, idle: 20 };
  }, 100);
  await host.command(COMMAND);
  expect(lines()).toEqual([]);
  host.state.time = { created: 1, updated: 50, busy: 30, idle: 50 };
  await host.emit("session.execution.succeeded", { sessionID: LEAD });
  await Bun.sleep(300);
  expect(lines()).toHaveLength(1);
});

test("Given words of leaving, Then only the person's own count, not those of a question they quote", async () => {
  const says = (comment: string) => ({
    displayText: "yes",
    comments: [
      { type: "quote", text: "I'm going to sleep, go on without me: right?", comment: "" },
      { type: "quote", text: "x", comment },
    ],
  });
  const text = "> I'm going to sleep, go on without me: right?\n\nyes";
  const { host, notes } = await setup("takes");
  await host.prompt(text, "msg_1", "steer", says("ok"));
  expect(notes()).not.toContain("`workit away`");
  await host.prompt(text, "msg_2", "steer", says("I'm going to sleep"));
  expect(notes()).toContain("`workit away`");
});

/** The part alone, with a server whose events do as `emit` says. */
const alone = (emit: () => Promise<void>) =>
  createPart(
    { rpc: { register: async () => ({ events: { emit } }) } } as never,
    () => {},
    async () => {},
  );

test("Given an event that the server cannot send, or a plugin that stops, Then nobody waits for a window any longer", async () => {
  const card = {} as never;
  const fails = await alone(async () => {
    throw new Error("no stream");
  });
  const quiet = await alone(async () => {});
  const soon = (shows: Promise<boolean>) =>
    Promise.race([shows, Bun.sleep(150).then(() => "still waits")]);
  expect(await soon(fails.show("a", card))).toBe(false);
  const shows = quiet.show("a", card);
  quiet.stop();
  expect(await soon(shows)).toBe(false);
});
