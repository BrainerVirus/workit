// The catch-up above the message box of OpenCode Desktop (docs/specs/catch-up.md): what the card
// says, and the way back: an answer to a question that was quoted from it settles that question.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { CatchUp } from "@/packages/workit-core/src/catch-up";
import { cardOf, ownCard } from "@/packages/workit-core/src/catch-up-card";
import { askedLines, dueDay } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";
import {
  openAsksNote,
  recordAnswerAsks,
  recordPersonSeen,
  recordQuotedAnswers,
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
    /** The metadata that Desktop 2.6.7 sends beside the message. */
    says: (body: string, comments: { text: string; comment?: string }[]) => {
      recordPersonSeen(input, body || "x");
      return recordQuotedAnswers(input, {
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

test("Given two quoted questions and an answer on one, Then that one is settled and no other", () => {
  const { quotes, says, open, asks } = session();
  expect(open()).toEqual([ZONE, PUBLISH, MAP]);
  says("Look at the door too", [{ text: quotes.zone, comment: "ok" }, { text: quotes.publish }]);
  expect(open()).toEqual([PUBLISH, MAP]);
  expect(asks().answered.map(({ text }) => text)).toEqual([ZONE]);
});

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

test("Given the message of a real run, Then its answered question is settled and the other one waits", () => {
  const { input, open } = session();
  const [zone] = SENT.metadata.comments[0].text.split("\n");
  recordAnswerAsks(
    input,
    `**Needs you**\n1. ${zone} (I recommend: yes, harbor time with the zone name, everywhere)\n2. Publish 1.8.0 tonight? (I recommend: after the tide fix)`,
  );
  expect(open().toSorted()).toEqual([PUBLISH, zone]);
  recordPersonSeen(input, SENT.text);
  recordQuotedAnswers(input, SENT.metadata);
  expect(open()).toEqual([PUBLISH]);
});

test("Given a quote without an answer, or with a question back, Then it settles nothing", () => {
  for (const [body, comment] of [
    ["", undefined],
    ["", "  "],
    ["", "Which zone is that?"],
    ["What does it cost?", undefined],
  ] as const) {
    const { quotes, says, open } = session();
    says(body, [{ text: quotes.zone, comment }]);
    expect(open()).toHaveLength(3);
  }
});

test("Given one quote and a short answer in the message itself, Then it is settled; with two quotes nobody can tell which it answers", () => {
  const one = session();
  one.says("yes", [{ text: one.quotes.map }]);
  expect(one.open()).toEqual([ZONE, PUBLISH]);
  const two = session();
  two.says("yes", [{ text: two.quotes.map }, { text: two.quotes.zone }]);
  expect(two.open()).toHaveLength(3);
});

test("Given a quote of something else, or no metadata of Desktop, Then nothing is settled", () => {
  const { input, says, open } = session();
  says("", [{ text: "Keep the old map", comment: "yes" }]);
  for (const odd of [undefined, null, 1, {}, { comments: "x" }, { comments: [null, 1, {}] }])
    recordQuotedAnswers(input, odd);
  recordQuotedAnswers(input, { comments: [{ type: "file", text: MAP, comment: "yes" }] });
  expect(open()).toHaveLength(3);
});

test("Given an answered quote, Then the agent's note lists it no more, and an undo of that message opens it again", async () => {
  const { input, quotes, says, open } = session();
  await Bun.sleep(5);
  const since = Date.now();
  says("", [{ text: quotes.publish, comment: "yes" }]);
  const note = openAsksNote(input, "x", "m1");
  expect(note).toContain("old map view");
  expect(note).not.toContain("Publish");
  reopenSince(input, since);
  expect(open()).toContain(PUBLISH);
});

const COMMENTS = {
  settles: [
    "ok",
    "blue, as the door",
    "after the tide fix",
    "despu\u00e9s del arreglo",
    "wait for the tide fix",
    "I think yes",
    "only the harbor",
    "none of them",
    "yes, open it",
    "n\u00e3o",
  ],
  waits: [
    "not yet",
    "later",
    "Let me think about it",
    "I don't understand",
    "I don\u2019t know",
    "explain it first",
    "ok, but not yet",
    "Which zone is that?",
    "todav\u00eda no",
    "luego",
    "d\u00e9jame pensarlo",
    "no entiendo",
    "expl\u00edcame primero",
    "ainda n\u00e3o",
    "mais tarde",
    "vou pensar",
    "n\u00e3o entendi",
    "explica primeiro",
  ],
};
test("Given a comment on a quote, Then it settles the question, unless it asks back or puts it off, in three languages", () => {
  for (const [isSettled, comments] of [
    [true, COMMENTS.settles],
    [false, COMMENTS.waits],
  ] as const)
    for (const comment of comments) {
      const { quotes, says, open } = session();
      says("", [{ text: quotes.map, comment }]);
      expect(open().includes(MAP), comment).toBe(!isSettled);
    }
});

const BODIES = {
  settles: [
    "yes",
    "Yes, and look at the door too",
    "yeah",
    "ok",
    "OK, do it",
    "ok go",
    "no",
    "No. The new one is enough",
    "do it",
    "go",
    "go ahead",
    "s\u00ed",
    "S\u00ed, con la zona",
    "dale",
    "dale, gracias",
    "sim",
    "n\u00e3o, obrigado",
    "\u{1F44D}",
  ],
  waits: [
    "By the way, the door is still broken",
    "Let me think about it",
    "not yet",
    "explain it first",
    "yes, but not yet",
    "ok, let me think",
    "yes?",
    "nothing works since this morning",
    "No funciona la puerta",
    "no entiendo",
    "go through the list of doors first",
    "ok so the door is broken",
    "Dale wrote that the door is broken",
    "N\u00e3o funciona",
    "si llueve no abras la puerta",
    "I want the new one",
  ],
};
test("Given one quote and a message, Then it settles the question only when it begins with a clear answer: it may be about something else", () => {
  for (const [isSettled, bodies] of [
    [true, BODIES.settles],
    [false, BODIES.waits],
  ] as const)
    for (const body of bodies) {
      const { quotes, says, open } = session();
      says(body, [{ text: quotes.map }]);
      expect(open().includes(MAP), body).toBe(!isSettled);
    }
});

test("Given an answer on a quote, Then the agent hears which question was taken as answered, by its id, and how it waits again; else it hears nothing", () => {
  const { quotes, says, asks } = session();
  const [id] = asks().open.flatMap(({ text, item }) => (text === PUBLISH ? item.slice(0, 6) : []));
  const note = says("", [{ text: quotes.publish, comment: "yes" }, { text: quotes.map }]);
  expect(note).toContain(`[${id}] "${PUBLISH}"`);
  expect(note).toContain("workit catch-up --reopen");
  expect(note).not.toContain("old map view");
  expect(says("not yet", [{ text: quotes.map }])).toBeNull();
});

test("Given a question that the newest list left out after the person quoted it, Then their answer still settles it", () => {
  const { input, quotes, says, open, asks } = session();
  recordPersonSeen(input, "go on");
  recordAnswerAsks(input, `**Needs you**\n1. ${PUBLISH}`);
  expect(open()).toEqual([PUBLISH]);
  expect(asks().left.map(({ text }) => text)).toContain(MAP);
  says("", [{ text: quotes.map, comment: "no" }]);
  expect(asks().left.map(({ text }) => text)).not.toContain(MAP);
  expect(asks().answered.map(({ text }) => text)).toEqual([MAP]);
});
