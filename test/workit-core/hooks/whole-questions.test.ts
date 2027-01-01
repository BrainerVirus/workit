// A long question is whole wherever the person reads it: the ledger keeps all of its words, and no
// screen has a second place for them (docs/specs/catch-up.md).
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { recapLines } from "@/packages/workit-core/src/catch-up-agent";
import { readCatchUp } from "@/packages/workit-core/src/catch-up";
import {
  keepQuestions,
  openAsksNote,
  quotedAsksNote,
  recordAnswerAsks,
  recordAnswers,
} from "@/packages/workit-core/src/hooks/needs-you";
import type { HookInput } from "@/packages/workit-core/src/hooks/index";
import { cardOf } from "@/packages/workit-core/src/catch-up-card";
import { personLines } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import { readAsks } from "@/packages/workit-core/src/needs-you";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { MODEL, awayHost } from "../../workit-opencode/away-host";
import { LEAD, cleanup } from "./standing-fixture";

setDefaultTimeout(spawnHeavyTimeout());

const saved = { ...process.env };
let dir = "";
let stop = (): void => {};
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "wk-whole-"));
  process.env.WORKIT_CONFIG_DIR = dir;
  process.env.WORKIT_STATE_DIR = path.join(dir, "state");
});
afterEach(() => {
  stop();
  cleanup();
  for (const key of ["WORKIT_CONFIG_DIR", "WORKIT_STATE_DIR"])
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const sized = (start: string, filler: string, end: string, size: number): string =>
  `${start}${filler
    .repeat(size)
    .slice(0, size - start.length - end.length - 1)
    .trimEnd()} ${end}`;
const LONG = sized(
  "Should the tide table ",
  "show the wind and the moon and ",
  "or stay small?",
  900,
);
const ADVICE = sized(
  "keep it small, ",
  "since the office prints it on Mondays, ",
  "then ask again",
  400,
);
/** As a version up to 5.1 wrote them. */
const CUT = `${LONG.slice(0, 299)}…`;
const CUT_ADVICE = `${ADVICE.slice(0, 159)}…`;
const list = (...items: string[]) =>
  `Done.\n\n**Needs you**\n${items.map((item, at) => `${at + 1}. ${item}`).join("\n")}`;

type Card = { asks: { text: string; advice: string; quote: string }[] };
const setup = async () => {
  const cards: { asks: unknown }[] = [];
  const { root, host } = await awayHost(undefined, MODEL, async ({ id }, rpc) => {
    if (id) cards.push(await rpc.take({ id }));
  });
  stop = host.stop;
  const input = {
    host: "opencode",
    cwd: root,
    session: { id: LEAD, agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  } as HookInput;
  const ledger = path.join(root, ".git", "workit", "ledger", "ledger.jsonl");
  return {
    input,
    ledger,
    /** A row of an older version. */
    was: (item: string, row: Record<string, unknown>): void => {
      const actor = { host: "opencode", session: LEAD, agentId: null };
      const at = new Date(Date.now() - 1000).toISOString();
      const full = {
        v: 1,
        id: `old-${item}`,
        at,
        type: "needs.asked",
        item,
        via: "list",
        by: "list",
      };
      appendFileSync(ledger, `${JSON.stringify({ ...full, ...row, actor, branch: null })}\n`);
    },
    asks: () => {
      const read = readAsks(root, LEAD);
      if (!read.ok) throw new Error(read.error);
      return read.value;
    },
    /** What the card in OpenCode Desktop has. */
    desktop: async (): Promise<Card["asks"]> => {
      await host.command("wk-catch-up");
      return cards.at(-1)!.asks as Card["asks"];
    },
    cli: async (...args: string[]): Promise<string> => {
      let out = "";
      const { PATH } = process.env;
      const env = {
        PATH,
        HOME: dir,
        WORKIT_STATE_DIR: path.join(dir, "state"),
        WORKIT_CONFIG_DIR: dir,
        WORKIT_SESSION_ID: LEAD,
        WORKIT_HOST: "opencode",
        // `workit handoff` would start one in the background, in the folder that is removed.
        WORKIT_AUTO_GC: "0",
      };
      const io = { cwd: root, env, stdout: (text: string) => void (out += text), stderr: () => {} };
      expect(await main(args, io)).toBe(0);
      return out;
    },
  };
};
type World = Awaited<ReturnType<typeof setup>>;

const asked = { question: LONG, options: [{ label: `${ADVICE} (Recommended)` }, { label: "no" }] };
const WAYS: Record<string, (world: World) => unknown> = {
  "a **Needs you** list": ({ input }) =>
    recordAnswerAsks(input, list(`${LONG} (I recommend: ${ADVICE})`)),
  "the question tool": ({ input }) => keepQuestions(input, { questions: [asked] }),
  "workit away --park": ({ cli }) => cli("away", "--park", LONG, "--recommend", ADVICE),
};
for (const [way, asks] of Object.entries(WAYS))
  test(`Given a question of 900 letters from ${way}, Then the card of OpenCode Desktop and workit catch-up have all of it and of its recommendation`, async () => {
    const world = await setup();
    await asks(world);
    const ask = (await world.desktop()).find(({ text }) => text.startsWith("Should"));
    expect(ask).toEqual({
      text: LONG,
      advice: `I recommend: ${ADVICE}`,
      quote: `${LONG}\nI recommend: ${ADVICE}`,
    });
    const text = await world.cli("catch-up");
    expect(text).toContain(LONG);
    expect(text).toContain(ADVICE);
  });

test("Given the cut form of an older version in the ledger, When the question is listed again, by its words or its id, Then it is the same one, once, and whole", async () => {
  for (const id of ["", "[0dd0dd] "]) {
    const world = await setup();
    world.was("0dd0dd0dd0dd", { text: CUT, recommend: CUT_ADVICE });
    recordAnswerAsks(world.input, list(`${id}${LONG} (I recommend: ${ADVICE})`, "Pick a color"));
    const { open, left } = world.asks();
    expect(open.filter(({ text }) => text.startsWith("Should"))).toMatchObject([
      { item: "0dd0dd0dd0dd", text: LONG, recommend: ADVICE },
    ]);
    expect(left).toEqual([]);
    stop();
  }
});

test("Given two of the older ones with the same first letters, When both are listed again, Then each is there once with its own words", async () => {
  const world = await setup();
  const other = LONG.replace("or stay small?", "or grow?");
  recordAnswerAsks(world.input, list(LONG, other));
  const items = world.asks().open.map(({ item, text }) => [item, text]);
  const fresh = await setup();
  for (const [item, text] of items) if (text !== "Pick a color") fresh.was(item, { text: CUT });
  recordAnswerAsks(fresh.input, list(other, LONG, "Pick a color"));
  const { open, left } = fresh.asks();
  expect(Object.fromEntries(open.map(({ item, text }) => [item, text]))).toMatchObject(
    Object.fromEntries(items.filter(([, text]) => text !== "Pick a color")),
  );
  expect(open).toHaveLength(3);
  expect(left).toEqual([]);
});

test("Given a whole question, When the agent lists it in the cut form that a recap gave it, Then it stays one question with all its words", async () => {
  const world = await setup();
  recordAnswerAsks(world.input, list(`${LONG} (I recommend: ${ADVICE})`));
  recordAnswerAsks(world.input, list(`${CUT} (I recommend: ${ADVICE.slice(0, 299)}…)`));
  expect(world.asks().open.filter(({ text }) => text.startsWith("Should"))).toMatchObject([
    { text: LONG, recommend: ADVICE },
  ]);
});

test("Given the cut form in the ledger, When the question tool returns its answer, Then it is answered", async () => {
  const world = await setup();
  world.was("0dd0dd0dd0dd", { text: CUT, via: "tool", by: "tool" });
  recordAnswers(world.input, { questions: [asked] }, [["no"]]);
  expect(world.asks().answered).toMatchObject([{ item: "0dd0dd0dd0dd" }]);
});

test("Given more words than a row of the ledger holds, in any letters, Then nothing is lost, and what is cut ends behind a word", async () => {
  for (const word of ["tide ", "прилив ", '"\\ ', "潮汐 "]) {
    const world = await setup();
    const text = `Should it ${word.repeat(3000)}`.trim();
    await world.cli("away", "--park", text, "--recommend", text, "--piece", word.repeat(40));
    recordAnswerAsks(world.input, list(`${text}? (I recommend: ${text})`, "Pick a color"));
    const found = world.asks().open.filter((ask) => ask.text.startsWith("Should it"));
    expect(found, word).not.toEqual([]);
    for (const said of found) {
      expect(said.text.length, word).toBeGreaterThan(700);
      expect(said.text.endsWith(`${word.trim().replace('"', "'")}…`) || word === '"\\ ').toBe(true);
    }
    for (const line of readFileSync(world.ledger, "utf8").split("\n"))
      expect(Buffer.byteLength(line)).toBeLessThan(4096);
    stop();
  }
});

/** Each text in which the agent gets the open questions, as the lines that it has of them. */
const TOLD: Record<string, (world: World) => Promise<string[]> | string[]> = {
  "the note of a message": ({ input }) => lines(openAsksNote(input, "go on", "m1")),
  "the note of a comment": ({ input, asks }) => {
    const comments = asks().open.map(({ item, text }) => {
      return { type: "note", subject: text, item, comment: "why?" };
    });
    return quotedAsksNote(input, { comments })!.match(/\[[0-9a-f]{6}\] "[^"]*"/gu)!;
  },
  "the recap after a compaction": (world) => lines(recapOf(world, "compacted")),
  "the recap of a handoff": (world) => lines(recapOf(world, "brief")),
  "workit handoff": async ({ cli }) => lines(await cli("handoff")),
  "workit catch-up --agent": async ({ cli }) => lines(await cli("catch-up", "--agent")),
  ...Object.fromEntries(
    (["en", "es", "pt-BR"] as const).map((locale) => [
      `a question that the card quotes (${locale})`,
      (world: World) => cardOf(stateOf(world), wordsFor(locale)).asks.map(({ quote }) => quote),
    ]),
  ),
};
const lines = (text: string | null): string[] =>
  (text ?? "").split("\n").flatMap((line) => /^\W*([[]?[0-9a-f]{6}\b.*)/u.exec(line)?.[1] ?? []);
const stateOf = ({ input }: World) => {
  const state = readCatchUp(input.cwd, { session: LEAD, env: {}, running: () => [] });
  if (!state.ok) throw new Error(state.error);
  return state.value;
};
const recapOf = (world: World, use: "compacted" | "brief"): string =>
  recapLines(stateOf(world), use, null).join("\n");

const alike = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => LONG.replace("or stay small?", `or only pier ${at}?`));
for (const count of [1, 2, 8])
  for (const [name, told] of Object.entries(TOLD))
    test(`Given ${count} long questions that begin alike, When the agent lists them word for word as ${name} gives them, Then the ledger keeps all it has`, async () => {
      const world = await setup();
      const { input, asks } = world;
      openAsksNote(input, "hi", "m0");
      const items = alike(count).map((text) => `${text} (I recommend: ${ADVICE}) (blocks: harbor)`);
      recordAnswerAsks(input, list(...items));
      const all = () =>
        [...asks().open, ...asks().left]
          .filter(({ text }) => text.startsWith("Should"))
          .map(({ item, text, recommend, piece }) => ({ item, text, recommend, piece }))
          .toSorted((a, b) => a.item.localeCompare(b.item));
      const before = all();
      expect(before).toHaveLength(count);
      const given = await told(world);
      expect(given.length).toBeGreaterThan(0);
      recordAnswerAsks(input, list(...given));
      expect(all()).toEqual(before);
    });

test("Given other words behind the id, also fewer, or another recommendation, Then they replace the ones before, each by itself", async () => {
  const { input, asks } = await setup();
  recordAnswerAsks(input, list(`${LONG} (I recommend: ${ADVICE})`));
  const [{ item }] = asks().open;
  const says = (text: string) => {
    recordAnswerAsks(input, list(`[${item.slice(0, 6)}] ${text}`));
    return asks().open;
  };
  const start = "Should the tide table show the wind";
  const short = ADVICE.slice(0, 59);
  const other = "Should the tide table… be blue?";
  for (const [text, words, advice = `${short}…`] of [
    // An agent ends the start in its own way.
    ...["?", ".", "..", "...", " [...]", ""].map((end) => [`${start}${end}`, LONG]),
    [`${start}… or stay small.`, LONG],
    [`${start}…`, LONG, short],
    [`${start}…`, LONG, `${short}.`],
    // Marks alone say nothing else.
    ["…", LONG],
    [other, other],
    ["Should it be blue?", "Should it be blue?"],
  ]) {
    expect(says(`${text} (I recommend: ${advice})`), text).toMatchObject([
      { item, text: words, recommend: ADVICE },
    ]);
    says(`${LONG} (I recommend: ${ADVICE})`);
  }
  expect(says(`${start}… (I recommend: keep it small)`)).toMatchObject([
    { item, text: LONG, recommend: "keep it small" },
  ]);
  expect(says(`${LONG.slice(0, 59)}… (I recommend: drop it)`)).toMatchObject([
    { item, text: LONG, recommend: "drop it" },
  ]);
});

test("Given a comment on a quote of dots or dashes alone, Then it is of no open question", async () => {
  const { input } = await setup();
  recordAnswerAsks(input, list(LONG));
  for (const text of ["... ".repeat(8), `… ${"—".repeat(24)}`]) {
    const comments = [{ type: "quote", text, comment: "why?" }];
    expect(quotedAsksNote(input, { comments })).toBeNull();
  }
});

test("Given two questions that begin alike, When the question tool asks with the short form of both, Then its answer closes neither", async () => {
  const { input, asks } = await setup();
  recordAnswerAsks(input, list(...alike(2)));
  const question = `${LONG.slice(0, 99)}…`;
  recordAnswers(input, { questions: [{ ...asked, question }] }, [["no"]]);
  expect(asks().open).toHaveLength(2);
});

test("Given many open questions, Then workit catch-up --noted has each whole, also those that the short list only counts", async () => {
  const world = await setup();
  const many = Array.from({ length: 12 }, (_, at) => `Harbor ${at}: ${LONG}`);
  recordAnswerAsks(world.input, list(...many));
  const screen = (columns?: number) => personLines(stateOf(world), wordsFor("en"), columns);
  expect(screen(80).at(-1)!.label).toBe("↑ Needs you (12)");
  expect(screen().at(-1)!.label).not.toContain("↑");
  expect(await world.cli("catch-up")).toMatch(/ more: workit catch-up --noted/u);
  const noted = await world.cli("catch-up", "--noted");
  for (const text of many) expect(noted).toContain(text);
});

test("Then the note of a message and the recap keep their own short form", async () => {
  const world = await setup();
  recordAnswerAsks(world.input, list(`${LONG} (I recommend: ${ADVICE})`, "Pick a color"));
  const note = openAsksNote(world.input, "go on", "m1")!;
  expect(note).toContain("still open for the user");
  expect(note.length).toBeLessThan(1_100);
  const state = readCatchUp(world.input.cwd, { session: LEAD, env: {}, running: () => [] });
  if (!state.ok) throw new Error(state.error);
  const recap = recapLines(state.value, "full", null).join("\n");
  expect(recap).toContain("Should the tide table");
  expect(recap).not.toContain("or stay small?");
});
