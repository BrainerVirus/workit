// A question that the person answers with a quote in the chat, or that a recorded
// decision answers, closes by itself (docs/specs/catch-up.md); one that they only
// ask back about, put off or leave in doubt does not. All words are made up.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { settleDecided } from "@/packages/workit-core/src/catch-up-decided";
import {
  forgetQuoted,
  markSaidOnce,
  noteQuoted,
  openAsksNote,
  recordAnswerAsks,
  recordPersonSeen,
  recordRunAsks,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import { quotedAsks, quotesIn } from "@/packages/workit-core/src/hooks/needs-quoted";
import { readAsks, reopenAsk, type OpenAsk } from "@/packages/workit-core/src/needs-you";
import { tempRoot } from "./hook-fixtures";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const ROWS = "Which rows do you want, A or B?";
const HARBOR = "Shall I paint the harbor map in blue?";
const LABELS = "Shall I print the labels twice?";
const LINE_A = '- **A:** you can read everything right away. "Show more" is only for long texts.';
const LINE_B = "- **B:** one line per question. A click opens the row.";
const list = (...items: string[]) =>
  `**Needs you**\n${items.map((item, at) => `${at + 1}. ${item}`).join("\n")}`;
const ANSWER = `The picture shows two ways:\n${LINE_A}\n${LINE_B}\n\n${list(`${ROWS} (I recommend: A, it is quick)`)}`;

const ask = (text: string, recommend?: string): OpenAsk => ({
  item: text,
  at: "2026-01-01T00:00:00.000Z",
  host: "opencode",
  session: "s1",
  text,
  ...(recommend ? { recommend } : {}),
  via: "list",
  personWrote: true,
  expiring: false,
});
/** What the message answers beyond doubt, and what it only has the words of. */
const judged = (message: string, open: OpenAsk[], answers: string[] = [], metadata?: unknown) => {
  const found = quotedAsks(quotesIn(message, metadata), open, answers);
  const of = (isAnswer: boolean) =>
    found.filter((each) => each.isAnswer === isAnswer).map((each) => each.ask.text);
  return { answered: of(true), unsure: of(false) };
};
const NOTHING = { answered: [], unsure: [] };

test("Given a quote of a question or of its choice, When yes, no or a choice stands under it, Then it is answered, in three languages and whatever the marks and spaces", () => {
  const rows = ask(ROWS, "A, it is quick");
  const harbor = ask(HARBOR, "yes");
  for (const [message, open, answers] of [
    [`> ${HARBOR}\n\nyeah`, harbor],
    [
      `>   1.  **Shall I paint**   the\n> harbor map in blue?   (I recommend: yes)\n\nNo, leave it`,
      harbor,
    ],
    [`> paint the harbor map in blue\nok, and the lake too`, harbor],
    [`> ${HARBOR}\n\npaint it`, harbor],
    [`> ${HARBOR}\n\nde acuerdo`, harbor],
    [`> ${HARBOR}\n\nsim, por favor`, harbor],
    [`> ${ROWS}\n\nb`, rows],
    [`> ${ROWS}\n\nop a`, rows],
    [
      `> - A: you can read everything right away. "Show more" is only for long texts.\n\nyeah`,
      rows,
      [ANSWER],
    ],
  ] as [string, OpenAsk, string[]?][])
    expect(judged(message, [open], answers), message).toEqual({
      answered: [open.text],
      unsure: [],
    });
});

test("Given a quote of a question, When a question, a delay, a doubt or another subject stands under it, Then it is not answered", () => {
  const harbor = ask(HARBOR, "yes");
  for (const words of [
    "why blue?",
    "why blue",
    "What does that mean",
    "later",
    "ok, later",
    "yes but wait for the new paper",
    "I am not sure",
    "no idea",
    "depends on the paper",
    "okay I will",
    "show me it first",
    "the printer is out of paper again",
    "después",
    "sí, pero más tarde",
    "não sei",
  ])
    expect(judged(`> ${HARBOR}\n\n${words}`, [harbor]), words).toEqual({
      answered: [],
      unsure: [HARBOR],
    });
  // A task for the person: "yeah" does not say that it is done.
  const task = ask("Restart the printer in the harbor office", "today");
  expect(judged(`> ${task.text}\n\nyeah`, [task]).answered).toEqual([]);
  // Two choices and no advice: "yeah" says none of them.
  expect(judged(`> ${ROWS}\n\nyeah`, [ask(ROWS)]).answered).toEqual([]);
  // A quote alone, or words that stand before it.
  expect(judged(`> ${HARBOR}`, [harbor])).toEqual(NOTHING);
  expect(judged(`yeah\n\n> ${HARBOR}`, [harbor])).toEqual(NOTHING);
});

test("Given several open questions, When one is quoted, Then only that one is answered; When two stand in one quote, Then only a plain yes is about both", () => {
  const open = [ask(HARBOR, "yes"), ask(LABELS, "no, once is enough")];
  expect(judged(`> ${LABELS}\n\nyes`, open)).toEqual({ answered: [LABELS], unsure: [] });
  expect(judged(`> ${HARBOR}\n\nyes\n\n> ${LABELS}\n\nwhy?`, open)).toEqual({
    answered: [HARBOR],
    unsure: [LABELS],
  });
  const both = `> 1. ${HARBOR}\n> 2. ${LABELS}\n\n`;
  expect(judged(`${both}Yes to all`, open).answered).toEqual([HARBOR, LABELS]);
  expect(judged(`${both}yes to the first`, open)).toEqual({
    answered: [],
    unsure: [HARBOR, LABELS],
  });
});

test("Given a quote of something else, Then it is about no question: another line of the answer, an older answer, a file, code, a pasted text, one word", () => {
  const rows = ask(ROWS, "A, it is quick");
  const harbor = ask(HARBOR, "yes");
  const quoteA = `> ${LINE_A}\n\nyeah`;
  expect(judged("> The picture shows two ways:\n\nyeah", [rows], [ANSWER])).toEqual(NOTHING);
  // No answer that asked this has the line.
  expect(judged(quoteA, [rows], [`${LINE_A}\n${LINE_B}`, list(ROWS)])).toEqual(NOTHING);
  // Two questions of one answer offer an A.
  const other = "Which paper, A or B?";
  const two = `${LINE_A}\n${list(ROWS, other)}`;
  expect(judged(quoteA, [rows, ask(other, "A")], [two])).toEqual(NOTHING);
  const card = { type: "quote", text: HARBOR, comment: "yes" };
  const from = (source?: object) => ({ comments: [{ ...card, ...(source ? { source } : {}) }] });
  expect(judged(`> ${HARBOR}\n\nyes`, [harbor], [], from({ label: "map.md" }))).toEqual(NOTHING);
  expect(judged(`> ${HARBOR}\n\nyes`, [harbor], [], from()).answered).toEqual([HARBOR]);
  expect(judged(`\`\`\`\n> ${HARBOR}\n\`\`\`\nyes`, [harbor])).toEqual(NOTHING);
  const pasted = `<pasted_content id="1">\n> ${HARBOR}\n\nyes\n</pasted_content id="1">`;
  expect(judged(pasted, [harbor])).toEqual(NOTHING);
  expect(judged("> harbor map\n\nyes", [harbor])).toEqual(NOTHING);
});

/** A lead session that asked `asked`; `isOld`: under the rule of before `Said once`. */
let nth = 0;
const session = (asked: string, isOld = false) => {
  const own = `quoted-${process.pid}-${nth++}`;
  const cwd = tempRoot("workit-quoted-");
  roots.push(cwd);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd, timeout: 30_000 });
  mkdirSync(path.join(cwd, ".git", "workit"), { recursive: true });
  const input: HookInput = {
    host: "opencode",
    cwd,
    session: { id: own, agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  };
  if (!isOld) markSaidOnce(input);
  recordAnswerAsks(input, asked);
  const asks = () => {
    const read = readAsks(cwd, null);
    if (!read.ok) throw new Error(read.error);
    return read.value;
  };
  return {
    cwd,
    input,
    asks,
    open: () => asks().open.map(({ text }) => text),
    settled: () => asks().settled.map(({ text }) => text),
    say: (text: string, message = "msg_1", answers: string[] = [asked]) => {
      recordPersonSeen(input, text);
      const note = openAsksNote(input, text, message);
      noteQuoted(input, text, { message, answers });
      return note;
    },
    end: (text: string) => recordAnswerAsks(input, text),
  };
};

test("Given a question that a quote answered, When the turn ends, Then it is settled after this one message, whether or not the agent says that nothing waits, and can be opened again", () => {
  for (const isOld of [false, true])
    for (const end of [
      "A it is. Nothing is waiting for you.",
      "A it is, I'm on it.",
      `Done.\n\n${list(LABELS)}`,
    ]) {
      const at = session(ANSWER, isOld);
      at.say(`> ${LINE_A}\n\nyeah`);
      // Not before: the agent has yet to read it.
      expect(at.open()).toEqual([ROWS]);
      at.end(end);
      expect(at.open()).toEqual(end.includes(LABELS) ? [LABELS] : []);
      // `--expired` lists both.
      const kept = [...at.asks().settled, ...at.asks().expired];
      expect(kept.map(({ text }) => text)).toEqual([ROWS]);
      // The person's words are kept nowhere.
      expect(JSON.stringify(at.asks())).not.toContain("yeah");
      reopenAsk(at.cwd, { host: "opencode", session: at.input.session.id, agentId: null }, kept[0]);
      expect(at.open()).toContain(ROWS);
    }
});

test("Given a question that a quote answered, When the agent asks it again, names its id, or asks what may be it, Then it stays open; When it asks something else, Then it is settled", () => {
  for (const end of [
    () => list(ROWS),
    (name: string) => list(`[${name}] Which rows, now that the screen is small?`),
    (name: string) => `Not clear yet: the rows [${name}].`,
    () => "Both can be read. Which one do you want, A or B?",
    () => "I'll wait for your answer on the rows.",
  ]) {
    const at = session(ANSWER);
    at.say(`> ${LINE_A}\n\nyeah`);
    const [first] = at.asks().open;
    at.end(end(first.item.slice(0, 6)));
    expect(at.settled(), end("id")).toEqual([]);
    expect(at.asks().open.map(({ item }) => item)).toContain(first.item);
    // The mark is over with its turn.
    at.say("thanks", "msg_2");
    at.end("You're welcome.");
    expect(at.settled()).toEqual([]);
  }
  const at = session(ANSWER);
  at.say(`> ${LINE_A}\n\nyeah`);
  at.end("A it is. Should I also order new paper?");
  expect(at.settled()).toEqual([ROWS]);
});

test("Given a quote without a sure answer, When the turn ends, Then the rule of before decides: open under 'said once', left out of a whole list under the older one", () => {
  for (const words of ["why B?", "what does A mean?", "later", "the printer is loud"]) {
    const at = session(ANSWER);
    at.say(`> ${ROWS}\n\n${words}`);
    at.end("B needs a click. Nothing is waiting for you.");
    expect(at.open(), words).toEqual([ROWS]);
  }
  const old = session(ANSWER, true);
  old.say(`> ${ROWS}\n\nlater`);
  old.end(`Fine.\n\n${list(LABELS)}`);
  expect(old.asks().expired.map(({ text }) => text)).toEqual([ROWS]);
});

test("Given a question that a quote answered, When the message is taken back, the run is cut off, or a second quote asks back, Then it is open and stays so", () => {
  const undone = session(ANSWER);
  undone.say(`> ${ROWS}\n\na`);
  forgetQuoted(undone.input, ["msg_1"]);
  undone.end("Done.");
  const failed = session(ANSWER);
  failed.say(`> ${ROWS}\n\na`);
  recordRunAsks(failed.input, []);
  failed.end("Done.");
  const cut = session(ANSWER);
  cut.say(`> ${ROWS}\n\na`);
  recordRunAsks(cut.input, [{ text: "A it", at: Date.now(), cut: true }]);
  const twice = session(ANSWER);
  twice.say(`> ${ROWS}\n\na`);
  twice.say(`> ${ROWS}\n\nor what does B do?`, "msg_2");
  twice.end("B needs a click.");
  // What the agent wrote before the message says nothing of it.
  const before = session(ANSWER);
  before.say(`> ${ROWS}\n\na`);
  recordRunAsks(before.input, [{ text: "The map is done.", at: Date.now() - 60_000 }]);
  for (const at of [undone, failed, cut, twice, before]) expect(at.open()).toEqual([ROWS]);
  before.end("A it is.");
  expect(before.open()).toEqual([]);
});

test("Given a quote that answers, Then the note to the agent is the same as without it", () => {
  const [one, two] = [session(ANSWER), session(ANSWER)];
  const quote = `> ${LINE_A}\n\nyeah`;
  const note = one.say(quote);
  recordPersonSeen(two.input, quote);
  const plain = (text: string | null) => text?.replace(/\[[0-9a-f]{6}\]/gu, "[id]");
  expect(note).toContain(ROWS);
  expect(plain(note)).toBe(plain(openAsksNote(two.input, quote, "msg_1")));
  one.end("A it is.");
  expect(one.say("and now the map", "msg_2")).toBeNull();
});

test("Given a recorded decision, When it says an open question in nearly the same words and the person wrote since, Then that one is settled, and no other", () => {
  const start = () => session(list(`${HARBOR} (I recommend: yes)`, LABELS));
  const early = start();
  settleDecided(early.cwd, early.input.session.id, [HARBOR], "yes");
  expect(early.open()).toEqual([HARBOR, LABELS]);
  for (const text of [
    HARBOR,
    `${HARBOR} (recommended: yes)`,
    `Should I paint the harbor map in blue?`,
    `[user] ${HARBOR} It is for the wall.`,
  ]) {
    const at = start();
    recordPersonSeen(at.input, "yes, blue");
    settleDecided(at.cwd, at.input.session.id, [text], "yes, blue");
    expect(at.open(), text).toEqual([LABELS]);
    expect(at.settled()).toEqual([HARBOR]);
  }
  const at = start();
  recordPersonSeen(at.input, "yes, blue");
  for (const text of ["Shall I paint the harbor map in green?", "The harbor map", "Labels", ""])
    settleDecided(at.cwd, at.input.session.id, [text], "yes");
  settleDecided(at.cwd, "another", [HARBOR], "yes");
  settleDecided(at.cwd, null, [HARBOR], "yes");
  expect(at.open()).toEqual([HARBOR, LABELS]);
});
