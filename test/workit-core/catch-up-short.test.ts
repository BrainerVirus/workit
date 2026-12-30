// The text of the catch-up in the conversation (docs/specs/catch-up.md): the short one that shows
// by itself, and the one that the person asks for. Its first line may be all that a host shows.
import { expect, test } from "bun:test";
import type { CatchUp } from "@/packages/workit-core/src/catch-up";
import { askedLines, briefLines, ownLines } from "@/packages/workit-core/src/catch-up-person";
import { wordsFor } from "@/packages/workit-core/src/catch-up-words";

const NOW = "2026-05-04T14:00:00.000Z";
const ago = (minutes: number): string => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
const ask = (nth: number, text: string, recommend?: string) => ({
  item: `${nth}1b2c3d4e5f6`,
  at: ago(90),
  host: "opencode",
  session: "ses_a",
  text,
  ...(recommend ? { recommend } : {}),
  via: "list" as const,
});
const merged = (pr: number) => ({
  pr,
  title: `fix: ferry ${pr}`,
  branch: null,
  at: ago(60),
  isNew: true,
});
const TIDE = {
  view: "session",
  session: "ses_a",
  now: NOW,
  typedAt: ago(302),
  away: { from: ago(302), to: NOW, workedMs: 302 * 60_000, working: true, lastStep: ago(1) },
  needsYou: [
    ask(1, "Show times in the harbor's own time zone?", "yes"),
    ask(2, "Publish 1.8.0 tonight?", "after the tide fix"),
    ask(3, "Keep the old map view?", "no"),
  ],
  leftOut: [],
  elsewhere: [{ text: "Which color for the door?", count: 1, at: ago(50) }],
  settled: [],
  theirs: [],
  done: {
    since: ago(302),
    cut: false,
    merged: [merged(41), merged(42), merged(43)],
    released: [{ tag: "v1.7.2", head: null, isNew: true, at: ago(20) }],
    commits: 9,
  },
  running: [
    {
      kind: "work",
      name: "clock",
      title: "harbor clock",
      since: ago(1),
      branch: "fix/harbor-clock",
      ref: "r1",
    },
  ],
  trouble: [],
  next: { id: "n1", text: "write the guide for the tide table" },
  movedOn: false,
  worked: null,
  ready: [],
  open: [],
  decided: [],
  noted: [],
  rules: [],
  orders: [],
} as unknown as CatchUp;
const TROUBLE = {
  id: "t1",
  kind: "check",
  name: "test",
  title: "tide times",
  branch: "fix/tide-times",
  since: ago(30),
  at: ago(30),
  pr: null,
  inHand: false,
};
const DECIDED = { id: "d1", text: "chose blue", undo: "git revert abc", isNew: true, at: ago(20) };
const stateOf = (more: Record<string, unknown> = {}): CatchUp => ({ ...TIDE, ...more });
const brief = (more = {}, locale = "en") => briefLines(stateOf(more), wordsFor(locale));
const asked = (more = {}, locale = "en") => askedLines(stateOf(more), wordsFor(locale));
/** What stands at the start of each line; empty under a label. */
const labels = (lines: string[]) => lines.map((line) => /^(?:\S+(?: \S+)*)?/u.exec(line)![0]);

test("Given questions, Then the first line is the first one with its recommendation and how many wait, the absence has a row further down, and nothing stands twice", () => {
  expect(brief().join("\n")).toBe(
    `Needs you (3)  1. Show times in the harbor's own time zone?   I recommend: yes
               2. Publish 1.8.0 tonight?   I recommend: after the tide fix
               3. Keep the old map view?   I recommend: no
Done           1.7.2 released; 3 fixes
Running        harbor clock · 1 min
Next           write the guide for the tide table
Away           5 h 2 min, 4 things are new
1 more waits in another session: “Which color for the door?”`,
  );
});

test("Given no question, Then the first line is the absence with how much is new, and there is no row for it", () => {
  const first = (more: Record<string, unknown>, locale = "en") =>
    brief({ needsYou: [], ...more }, locale)[0];
  const done = (count: number) => ({
    done: {
      ...TIDE.done,
      released: [],
      merged: Array.from({ length: count }, (_, nth) => merged(nth)),
    },
  });
  expect(first({})).toBe("You were away 5 h 2 min. 4 things are new.");
  expect(first(done(1))).toBe("You were away 5 h 2 min. 1 thing is new.");
  expect(first(done(0))).toBe("You were away 5 h 2 min.");
  expect(first({}, "es")).toBe("Estuviste fuera 5 h 2 min. Hay 4 novedades.");
  expect(first(done(1), "es")).toBe("Estuviste fuera 5 h 2 min. Hay 1 novedad.");
  expect(first({}, "pt")).toBe("Você ficou fora 5 h 2 min. Há 4 novidades.");
  expect(first(done(1), "pt")).toBe("Você ficou fora 5 h 2 min. Há 1 novidade.");
  expect(labels(brief({ needsYou: [] }))).not.toContain("Away");
});

test("Given more than eight lines, Then Next goes first, then Running, and never a question, its count or trouble", () => {
  const five = [...TIDE.needsYou, ask(4, "Four?"), ask(5, "Five?")];
  const one = brief({ needsYou: five, trouble: [TROUBLE] });
  expect(one).toHaveLength(8);
  expect(one[0]).toStartWith("Needs you (5)  1. Show times");
  expect(labels(one.slice(3, -1))).toEqual(["Trouble", "Done", "Running", "Away"]);
  const two = brief({ needsYou: five, trouble: [TROUBLE], decided: [DECIDED] });
  expect(two).toHaveLength(8);
  expect(labels(two.slice(3, -1))).toEqual(["Trouble", "Done", "Decided for you", "Away"]);
});

const LEFT = [ask(6, "Approve the release text?"), ask(7, "Buy the domain?")];

test("Given questions that the newest list left out, Then they have one row after Trouble when there is room, else the last line has their count", () => {
  const roomy = brief({ leftOut: LEFT, trouble: [TROUBLE], needsYou: [ask(1, "Blue?")] });
  expect(roomy).toHaveLength(8);
  expect(roomy[1]).toStartWith("Trouble");
  expect(roomy[2]).toBe("Left out of the newest list (2): Approve the release text?");
  const full = brief({ leftOut: LEFT });
  expect(full).toHaveLength(8);
  expect(full.at(-1)).toBe(
    "1 more waits in another session: “Which color for the door?” · Left out of the newest list (2)",
  );
  expect(brief({ leftOut: LEFT, elsewhere: [], trouble: [TROUBLE] }).at(-1)).toBe(
    "Away           5 h 2 min, 4 things are new · Left out of the newest list (2)",
  );
  const none = brief({ leftOut: LEFT, needsYou: [] });
  expect(none[1]).toStartWith("Left out of the newest list (2): ");
});

test("Given a long question and a long recommendation, Then both forms and the one of a single session have every word", () => {
  const text = `Which ${"tide ".repeat(60)}table?`;
  const recommend = `the ${"blue ".repeat(40)}one`;
  const needsYou = [ask(1, text, recommend)];
  const line = `Needs you (1)  1. ${text}   I recommend: ${recommend}`;
  expect(brief({ needsYou })[0]).toBe(line);
  expect(asked({ needsYou })[0]).toBe(line);
  expect(ownLines(stateOf({ needsYou }), wordsFor("en"))).toEqual([line]);
});

test("Given the person asks, Then the head is the same, the questions left out follow them, Done has each fix, and the absence stands near the end", () => {
  const lines = asked({ leftOut: LEFT });
  expect(lines.slice(0, 3)).toEqual(brief().slice(0, 3));
  expect(lines[3].trim()).toBe(
    "Left out of the newest list (2): Approve the release text?, Buy the domain?",
  );
  expect(lines.join("\n")).toContain("ferry 41");
  expect(lines.slice(-2)).toEqual(brief().slice(-2));
  expect(asked({ needsYou: [] })[0]).toBe("You were away 5 h 2 min. 4 things are new.");
  expect(asked({ needsYou: [], away: null })[0]).toBe("Needs you  nothing");
});

test("Given nine long questions, When the person asks, Then none is dropped for the length of the text", () => {
  const needsYou = Array.from({ length: 11 }, (_, nth) =>
    ask(nth, `Thing ${nth} ${"long ".repeat(50)}?`),
  );
  const lines = asked({ needsYou });
  expect(lines.filter((line) => /\d+\. Thing \d+ /u.test(line))).toHaveLength(9);
  expect(lines[9].trim()).toBe("2 more");
});

test("Given Spanish or Portuguese, Then the rows have their words", () => {
  expect(brief({}, "es").slice(-2)).toEqual([
    "Fuera          5 h 2 min, hay 4 novedades",
    "Espera 1 más en otra sesión: “Which color for the door?”",
  ]);
  expect(brief({}, "pt")[0]).toStartWith("Espera você (3)  1. ");
  expect(brief({}, "pt").at(-2)).toBe("Fora             5 h 2 min, há 4 novidades");
});
