// The catch-up above the message box of OpenCode Desktop (docs/specs/catch-up.md): what the card
// says, and the way back: a question quoted from it closes by the agent's line alone.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { CatchUp } from "@/packages/workit-core/src/catch-up";
import { cardOf, ownCard } from "@/packages/workit-core/src/catch-up-card";
import { askedLines, dueDay } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import {
  recordAnswerAsks,
  recordPersonSeen,
  quotedAsksNote,
  reopenSince,
  type HookInput,
} from "@/packages/workit-core/src/hooks/index";
import { readAsks } from "@/packages/workit-core/src/needs-you";
import { tempRoot } from "./hooks/hook-fixtures";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const NOW = "2026-05-04T14:00:00.000Z";
const ago = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const ask = (nth: number, text: string, more: object = {}) => ({
  item: `${nth}1b2c3d4e5f6`,
  at: ago(90),
  host: "opencode",
  session: "ses_a",
  text,
  via: "list" as const,
  ...more,
});
const TIDE = {
  view: "session",
  session: "ses_a",
  now: NOW,
  typedAt: ago(302),
  away: { from: ago(302), to: NOW, workedMs: 302 * 60_000, working: true, lastStep: ago(1) },
  needsYou: [
    ask(1, "Show times in the `harbor` time zone, see [the table](https://example.com/t)?", {
      recommend: "yes",
    }),
    ask(2, "Publish 1.8.0 tonight?", { recommend: "after the tide fix", piece: "harbor-mail" }),
    ask(3, "Keep the old map view?"),
  ],
  leftOut: [ask(4, "Paint the door?")],
  elsewhere: [{ text: "Which color for the door?", count: 1, at: ago(50) }],
  settled: [],
  theirs: [],
  done: {
    since: ago(302),
    cut: false,
    merged: [{ pr: 41, title: "fix: ferry 41", branch: null, at: ago(60), isNew: true }],
    released: [],
    commits: 9,
  },
  running: [],
  trouble: [],
  next: { id: "n1", text: "write the guide for the tide table" },
  movedOn: false,
  open: [],
  ready: [],
  decided: [],
  noted: [],
} as unknown as CatchUp;
const en = wordsFor("en");

test("Given an absence and three questions, Then the card has each whole with its recommendation and a quote of both, and the closed line shows the first and how long they were away", () => {
  const card = cardOf(TIDE, en);
  expect(card.title).toBe("Needs you (3)");
  expect(card.line).toBe(
    "Show times in the harbor time zone, see the table (https://example.com/t)?",
  );
  expect(card.away).toBe("Away 5 h");
  expect(card.asks).toEqual([
    {
      text: TIDE.needsYou[0].text,
      advice: "I recommend: yes",
      quote: `${TIDE.needsYou[0].text}\nI recommend: yes`,
    },
    {
      text: "Publish 1.8.0 tonight?",
      advice: "I recommend: after the tide fix · blocks harbor-mail",
      quote: "Publish 1.8.0 tonight?\nI recommend: after the tide fix",
    },
    { text: "Keep the old map view?", advice: "", quote: "Keep the old map view?" },
  ]);
});

test("Then its other rows say what the text of the command says under the questions, each beside its label", () => {
  const { rows } = cardOf(TIDE, en);
  expect(rows.map(({ label }) => label)).toEqual(["", "Done", "Running", "Next", "Away", ""]);
  const flat = (text: string) => text.replaceAll(/[\s;+()]+/gu, " ").trim();
  const said = askedLines(TIDE, en).slice(TIDE.needsYou.length);
  expect(flat(rows.map(({ label, text }) => `${label} ${text}`).join(" "))).toBe(
    flat(said.join(" ")),
  );
  expect(rows[1].text).toBe("1 today, all new; ferry 41");
  expect(rows[0].text).toStartWith("Left out of the newest list (1): Paint the door?");
  expect(rows.at(-1)!.text).toStartWith("1 more waits in another session");
});

test("Given rows with a list, Then the first entry stands beside the label and each further one on a line below it", () => {
  const branches = ["feat/tides", "fix/report", "feat/clock"];
  const listed = (count: number) => {
    const names = branches.slice(0, count);
    const state = {
      ...TIDE,
      open: names.map((branch) => ({ branch, pr: null, commits: 2 })),
      decided: names.map((text) => ({ text, undo: "git revert --no-edit 1a", isNew: true })),
      running: names.map((branch) => ({ kind: "work", title: branch, branch, since: ago(5) })),
    } as unknown as CatchUp;
    // What runs has not landed either, but stands in its own row.
    return [cardOf({ ...state, running: [] }, en), cardOf({ ...state, open: [] }, en)].flatMap(
      ({ rows }) => rows,
    );
  };
  for (const count of [1, 3]) {
    const rows = listed(count);
    const linesOf = (label: string) =>
      rows.findLast((row) => row.label === label)?.text.split("\n");
    expect(linesOf(en.notLanded)).toEqual(branches.slice(0, count));
    expect(linesOf(en.decided)).toHaveLength(count);
    expect(linesOf(en.decided)![0]).toStartWith("1. feat/tides");
    expect(linesOf(en.labels.running)).toHaveLength(count);
    expect(rows.filter(({ text }) => /^\s|\s$/u.test(text))).toEqual([]);
  }
});

test("Given no question, Then the absence is the head, or that nothing waits", () => {
  const free = { ...TIDE, needsYou: [], leftOut: [] };
  expect(cardOf(free, en)).toMatchObject({
    title: "You were away 5 h 2 min.",
    line: "1 thing is new.",
    asks: [],
  });
  expect(cardOf({ ...free, away: null }, en)).toMatchObject({
    title: "Needs you",
    line: "nothing",
  });
  expect(cardOf(free, en).rows[0].label).toBe("Done");
});

test("Given more questions than the text shows, Then the card has all of them, since it scrolls", () => {
  const needsYou = Array.from({ length: 14 }, (_, at) => ask(at, `Question number ${at}?`));
  const { asks, rows } = cardOf({ ...TIDE, needsYou }, en);
  expect(asks).toHaveLength(14);
  // And under them the same as under three: nothing of it is lost or counted as a question.
  expect(rows).toEqual(cardOf(TIDE, en).rows);
});

test("Given a question with a picture or a line break, Then the card loads no picture and keeps one line", () => {
  const picture = (marks: string) => `${marks}[it](https://example.com/a.png)`;
  const { asks } = cardOf(
    {
      ...TIDE,
      needsYou: ["!", "!!", "!!!"].map((marks, at) =>
        ask(at, `Use ${picture(marks)}?`, { recommend: `yes, ${picture(marks)}` }),
      ),
    },
    en,
  );
  for (const { text, advice } of asks) {
    expect(text).toBe(`Use ${picture("")}?`);
    expect(advice).toBe(`I recommend: yes, ${picture("")}`);
  }
});

test("Given a question that the person has to do by a day, Then the card says the day", () => {
  const due = "2026-05-06T21:00:00.000Z";
  const { asks } = cardOf({ ...TIDE, needsYou: [ask(1, "Sign the lease?", { due })] }, en);
  expect(asks[0].advice).toBe(en.due(dueDay(due)));
});

test("Given a session that only has its own questions to tell, Then the card has them and what was left out, and nothing of the rest", () => {
  const card = ownCard({ ...TIDE, away: null }, en);
  expect(card.asks).toHaveLength(3);
  expect(card.away).toBe("");
  expect(card.rows).toEqual([
    { label: "", text: "Left out of the newest list (1): Paint the door?" },
  ]);
});

let nth = 0;
const session = () => {
  const root = tempRoot("workit-card-");
  roots.push(root);
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root, timeout: 30_000 });
  mkdirSync(path.join(root, ".git", "workit"), { recursive: true });
  const input: HookInput = {
    host: "opencode",
    cwd: root,
    session: { id: `s${++nth}`, agentId: null, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  };
  recordAnswerAsks(
    input,
    "Done.\n\n**Needs you**\n1. Times in the harbor's `own` zone? (I recommend: yes)\n2. Publish 1.8.0 tonight? (I recommend: after the tide fix)\n3. Keep the old map view?",
  );
  const asks = () => {
    const read = readAsks(root, null);
    if (!read.ok) throw new Error(read.error);
    return read.value;
  };
  const [zone, publish, map] = cardOf({ ...TIDE, needsYou: asks().open }, en).asks;
  return {
    input,
    asks,
    quotes: { zone: zone.quote, publish: publish.quote, map: map.quote },
    open: () => asks().open.map(({ text }) => text),
    id: (question: string) =>
      [...asks().open, ...asks().left].find(({ text }) => text === question)!.item.slice(0, 6),
    ledger: () => readFileSync(path.join(root, ".git", "workit", "ledger", "ledger.jsonl"), "utf8"),
    /** The metadata that Desktop 2.6.7 sends beside the message. */
    says: (body: string, comments: { text: string; comment?: string }[]) => {
      recordPersonSeen(input, body || "x");
      return quotedAsksNote(input, {
        displayText: body,
        comments: comments.map((each) => ({ type: "quote", ...each })),
        attachments: [],
      });
    },
  };
};
const [ZONE, PUBLISH, MAP] = [
  "Times in the harbor's `own` zone?",
  "Publish 1.8.0 tonight?",
  "Keep the old map view?",
];

/** As OpenCode Desktop 2.6.7 sent it: two questions quoted from the card, "ok" written on the first. */
const SENT = {
  text: "> The tide table shows the times of the server, so a sailor in another country reads a high tide hours early or late: should every time be shown in the harbor's own time zone, with the zone name written beside it, also in the printed table and in the mail that goes out each morning?\n> I recommend: yes, harbor time with the zone name, everywhere\n\nok\n\n> Publish 1.8.0 tonight?\n> I recommend: after the tide fix\n\nLook at the door too",
  metadata: {
    displayText: "Look at the door too",
    comments: [
      {
        type: "quote",
        text: "The tide table shows the times of the server, so a sailor in another country reads a high tide hours early or late: should every time be shown in the harbor's own time zone, with the zone name written beside it, also in the printed table and in the mail that goes out each morning?\nI recommend: yes, harbor time with the zone name, everywhere",
        comment: "ok",
      },
      { type: "quote", text: "Publish 1.8.0 tonight?\nI recommend: after the tide fix" },
    ],
    attachments: [],
    agent: "build",
    model: { providerID: "stub", modelID: "m", variant: "medium" },
  },
};

/** What people write on a quote. No rule can tell which of these answer it, so none closes it. */
const WORDS = [
  "yes",
  "ok",
  "dale",
  "sim",
  "não",
  "sim, mas não agora",
  "ok but first show me the table",
  "What is that? I never heard of it.",
  "tell me more",
  "tomorrow",
  "let me check",
  "idk",
  "depends",
  "I need to ask Ana first",
  "dale, pero antes muéstrame la tabla",
  "By the way, the door is still broken",
  "Let me think about it",
];
test("Given any words on a quote or below it, Then they close nothing, and the agent is told which question they stand by", () => {
  const { quotes, says, open, id, ledger } = session();
  for (const words of WORDS)
    for (const note of [
      says("", [{ text: quotes.publish, comment: words }]),
      says(words, [{ text: quotes.publish }]),
    ]) {
      expect(note, words).toContain(`: [${id(PUBLISH)}] "${PUBLISH}". Where`);
      expect(open(), words).toEqual([ZONE, PUBLISH, MAP]);
      expect(ledger(), words).not.toContain("needs.settled");
    }
});

test("Given the message of a real run with two quotes, Then the agent is told both ids and how to close each, and nothing is closed", () => {
  const { input, open, id } = session();
  const [zone] = SENT.metadata.comments[0].text.split("\n");
  recordAnswerAsks(
    input,
    `**Needs you**\n1. ${zone} (I recommend: yes, harbor time with the zone name, everywhere)\n2. Publish 1.8.0 tonight? (I recommend: after the tide fix)`,
  );
  recordPersonSeen(input, SENT.text);
  const note = quotedAsksNote(input, SENT.metadata)!;
  expect(open().toSorted()).toEqual([PUBLISH, zone]);
  expect(note).toStartWith("Workit: the user wrote on a quote of what you asked: [");
  expect(note).toContain(`[${id(zone)}] "The tide table shows`);
  expect(note).toContain(`[${id(PUBLISH)}] "${PUBLISH}"`);
  expect(note).toContain("- Settled: <what> [<id>]");
  expect(note).toContain("- Yours: <what> [<id>]");
  expect(note).not.toContain("\n");
});

test("Given a quoted question and its answer, When the agent ends with its line, Then that one closes and no other, and an undo of the message opens it again", async () => {
  const { input, quotes, says, open, id } = session();
  await Bun.sleep(5);
  const since = Date.now();
  says("dale", [{ text: quotes.publish }]);
  recordAnswerAsks(input, `Published.\n\n- Settled: publish tonight [${id(PUBLISH)}]`);
  expect(open()).toEqual([ZONE, MAP]);
  reopenSince(input, since);
  expect(open()).toContain(PUBLISH);
});

test("Given ok on a quoted thing that the person has to do, When the agent says that it is theirs, Then it is, and not settled", () => {
  const { input, quotes, says, asks, id } = session();
  says("", [{ text: quotes.map, comment: "ok" }]);
  recordAnswerAsks(input, `Fine.\n\n- Yours: the old map view [${id(MAP)}]`);
  expect(asks().theirs.map(({ text }) => text)).toEqual([MAP]);
  expect(asks().settled).toEqual([]);
});

test("Given a question that the newest list left out after the person quoted it, Then the agent is told its id too, and its line closes it", () => {
  const { input, quotes, says, asks, id } = session();
  recordPersonSeen(input, "go on");
  recordAnswerAsks(input, `**Needs you**\n1. ${PUBLISH}`);
  expect(asks().left.map(({ text }) => text)).toContain(MAP);
  expect(says("", [{ text: quotes.map, comment: "no" }])).toContain(`[${id(MAP)}] "${MAP}"`);
  recordAnswerAsks(input, `Done.\n\n- Settled: the old map goes [${id(MAP)}]`);
  expect(asks().left.map(({ text }) => text)).not.toContain(MAP);
  expect(asks().settled.map(({ text }) => text)).toEqual([MAP]);
});

test("Given two long questions with one beginning, Then the note words them apart", () => {
  const { input, says } = session();
  const long = (end: string) =>
    `Should the table of the tides that goes out each morning by mail to all the harbors of the coast be sent before the sun is up ${end}?`;
  recordAnswerAsks(input, `**Needs you**\n1. ${long("in May")}\n2. ${long("in June")}`);
  const note = says("yes", [{ text: long("in May") }, { text: long("in June") }])!;
  const [, first, second] = note
    .split(/\[[0-9a-f]{6}\] /u)
    .map((part) => /"[^"]*"/u.exec(part)?.[0]);
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  expect(first).not.toBe(second);
});

test("Given a quote without a word of the person, a quote of something else, or no metadata of Desktop, Then the agent is told nothing", () => {
  const { input, quotes, says, open } = session();
  expect(says("", [{ text: quotes.zone }])).toBeNull();
  expect(says(" ", [{ text: quotes.zone, comment: "  " }])).toBeNull();
  expect(says("", [{ text: "Keep the old map", comment: "yes" }])).toBeNull();
  for (const odd of [undefined, null, 1, {}, { comments: "x" }, { comments: [null, 1, {}] }])
    expect(quotedAsksNote(input, odd)).toBeNull();
  const file = { comments: [{ type: "file", text: MAP, comment: "yes" }] };
  expect(quotedAsksNote(input, file)).toBeNull();
  // Only the quote with a comment, when the message itself says nothing.
  const note = says("", [{ text: quotes.publish, comment: "yes" }, { text: quotes.map }]);
  expect(note).toContain(PUBLISH);
  expect(note).not.toContain("old map view");
  expect(open()).toHaveLength(3);
});
