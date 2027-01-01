// The catch-up as the person reads it (docs/specs/catch-up.md): plain words in
// at most 25 lines and 300 tokens, without commit ids or check names. What is
// too long is shortened from Done on; what waits for the person goes last.
import { WORKED_MS, type CatchUp, type Trouble } from "./catch-up";
import { groupMerges, readTitle, type Group } from "./catch-up-done";
import { cutApart, shorten } from "./hooks/needs-likeness";
import { readable, shortId, type OpenAsk } from "./needs-you";
import { clockOf, timeOf, type Words } from "./catch-up-words";

export const MAX_LINES = 25;
/** 300 tokens, at four characters each. */
export const MAX_CHARS = 1200;
const MAX_ENTRIES = 9;
const MAX_TITLES = 5;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** How long the name of a piece may be. */
const MAX_NAME = 60;

/** `label` stands at the start of the line (the caller may color it); `text` follows it. */
export type PersonLine = { label: string; text: string };

/** How much each part may take; each step gives up more, Done first. */
type Room = {
  areas: number;
  done: "all" | "groups" | "count";
  items: number;
  asks: number;
  text: number;
};
const ROOMS: readonly Room[] = [
  { areas: 3, done: "all", items: 4, asks: MAX_ENTRIES, text: 160 },
  { areas: 1, done: "groups", items: 4, asks: MAX_ENTRIES, text: 160 },
  { areas: 0, done: "groups", items: 3, asks: MAX_ENTRIES, text: 160 },
  { areas: 0, done: "count", items: 3, asks: MAX_ENTRIES, text: 160 },
  { areas: 0, done: "count", items: 2, asks: MAX_ENTRIES, text: 90 },
  { areas: 0, done: "count", items: 1, asks: 6, text: 70 },
  { areas: 0, done: "count", items: 1, asks: 4, text: 50 },
  { areas: 0, done: "count", items: 1, asks: 2, text: 40 },
];

/** An agent's words in one line, without commit ids, tags, Markdown marks or control characters. */
export const plain = (text: string, max: number): string =>
  shorten(
    // A commit id alone in backticks is one too.
    readable(text.replace(/`([0-9a-f]{7,40})`/g, "$1"), (rest) =>
      rest.replaceAll(
        /(?:\s*\b(?:at|head|commit|en|em))?\s*[(@`]*\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b[`)]*/giu,
        "",
      ),
    )
      .replaceAll(/[\s\p{Cc}]+/gu, " ")
      .replaceAll("<", "‹")
      .replaceAll(">", "›")
      .trim(),
    max,
  );

/** The last day before `due`, which for a day alone is the midnight that ends it. */
export const dueDay = (due: string): string => {
  const day = new Date(Date.parse(due) - 1);
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
};

/** Local days between two times. */
const daysAgo = (at: string, now: string): number =>
  Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / DAY_MS);

export const headLine = (state: CatchUp, words: Words): string | null => {
  const { away, now } = state;
  if (!away) return null;
  const length = Date.parse(away.to) - Date.parse(away.from);
  const when = away.lastStep && words.at(daysAgo(away.lastStep, now), clockOf(away.lastStep));
  const agent = away.working
    ? away.workedMs >= length * 0.8
      ? words.worked
      : away.workedMs < WORKED_MS
        ? words.shortly
        : words.working(timeOf(away.workedMs, words))
    : when === null
      ? words.idle
      : state.needsYou.length && !state.running.length
        ? words.stoppedForYou(when)
        : words.stopped(when);
  return `${words.away(timeOf(length, words))} ${agent}`;
};

/** The words of each open item, cut so that what tells one from another can be read. */
export const wordingsOf = (asks: readonly OpenAsk[], max: number): Map<OpenAsk, string> => {
  const texts = cutApart(
    asks.map(({ text }) => plain(text, Number.POSITIVE_INFINITY)),
    max,
  );
  return new Map(asks.map((ask, at) => [ask, texts[at]]));
};

const MAX_LINE = 110;

const freshOf = <Item extends { isNew: boolean }>(items: readonly Item[], away: CatchUp["away"]) =>
  away ? items.filter(({ isNew }) => isNew) : [...items];

/** What is new since the person left, or without an absence today: the points that every surface counts. */
export const newsOf = ({ away, done, decided, noted }: CatchUp) => ({
  released: freshOf(done.released, away),
  merged: freshOf(done.merged, away),
  decided: decided.filter(({ isNew }) => isNew),
  // A rule waits for the person's word; the other notes of a tidy-up are no news.
  rules: noted.filter(({ isNew, kind }) => isNew && kind === "rule"),
});

/** The absence and how much is new, as a sentence or in the row for it; null when nobody was away. */
export const absenceOf = (state: CatchUp, words: Words): { line: string; row: string } | null => {
  const { away } = state;
  if (!away) return null;
  const time = timeOf(Date.parse(away.to) - Date.parse(away.from), words);
  const count = Object.values(newsOf(state)).flat().length;
  const fresh = count ? words.fresh(count) : "";
  return {
    line: `${words.away(time)}${fresh && ` ${fresh.charAt(0).toUpperCase()}${fresh.slice(1)}.`}`,
    row: `${time}${fresh && `, ${fresh}`}`,
  };
};

/** Whether the short one has more to say than how long they were away. */
export const tellsMore = (state: CatchUp, words: Words): boolean => {
  const [first, ...more] = briefLines(state, words);
  const absence = absenceOf(state, words);
  return (
    more.length > 0 || Object.values(newsOf(state)).flat().length > 0 || first !== absence?.line
  );
};

/** The absence if there was one, the first thing that waits and how much is new: the one line in the conversation of Claude Code beside its band. */
export const returnLine = (state: CatchUp, words: Words): string => {
  const { away } = state;
  const head = away && words.away(timeOf(Date.parse(away.to) - Date.parse(away.from), words));
  const fresh = away ? Object.values(newsOf(state)).flat().length : 0;
  const [ask, ...more] = state.needsYou;
  const done = fresh ? ` · ${words.news}: ${fresh}` : "";
  const rest = more.length ? ` (+${more.length})` : "";
  const start = `${head ? `${head} ` : ""}${words.labels.needs}: `;
  const room = Math.max(20, MAX_LINE - start.length - rest.length - done.length);
  return `${start}${ask ? plain(ask.text, room) : words.nothing}${rest}${done}`;
};

const MAX_SESSIONS = 2;
const MAX_FIRST_WORDS = 50;

/** What waits in other sessions, which nothing here would tell; null when nothing does. */
export const elsewhereLine = (
  { elsewhere, needsYou }: Pick<CatchUp, "elsewhere" | "needsYou">,
  words: Words,
): string | null => {
  if (!elsewhere.length) return null;
  const names = elsewhere
    .slice(0, MAX_SESSIONS)
    .map(({ text }) => `“${plain(text, MAX_FIRST_WORDS)}”`);
  const rest = elsewhere.length - names.length;
  const count = elsewhere.reduce((sum, each) => sum + each.count, 0);
  const named = [...names, ...(rest ? [words.more(rest)] : [])].join(", ");
  return words.elsewhere(count, elsewhere.length, named, needsYou.length > 0);
};

/** What the agent says was settled, and how to see it. */
const settledLine = ({ settled }: Pick<CatchUp, "settled">, words: Words): string[] =>
  settled.length ? [words.hidden(words.unseen(settled.length))] : [];

const MAX_LEFT = 2;

/** What the newest lists left out: one short row, however many there are. */
const leftOutLine = (
  { leftOut }: Pick<CatchUp, "leftOut">,
  words: Words,
  max: number,
): string[] => {
  if (!leftOut.length) return [];
  const names = leftOut.slice(0, MAX_LEFT).map(({ text }) => plain(text, Math.min(60, max)));
  const rest = leftOut.length - names.length;
  return [
    `${words.leftOut(leftOut.length)}: ${[...names, ...(rest ? [words.hidden(words.more(rest))] : [])].join(", ")}`,
  ];
};

/** What a check looks at, never its name. */
const checkWord = (name: string, words: Words): string =>
  /test|spec|e2e/iu.test(name)
    ? words.tests
    : /build|packag/iu.test(name)
      ? words.build
      : words.checks;

export const versionOf = (tag: string): string => /\d+\.\d+\S*$/u.exec(tag)?.[0] ?? tag;

const listed = (names: readonly string[], max: number, words: Words): string =>
  [...names.slice(0, max), ...(names.length > max ? [words.more(names.length - max)] : [])].join(
    ", ",
  );

const groupLine = (group: Group, areas: number, words: Words): string => {
  if (areas === 0) return "";
  const texts = (max: number): string[] =>
    group.texts.slice(0, max).map((text) => plain(text, MAX_NAME));
  if (group.count <= (group.kind === "other" ? 3 : 2)) return texts(3).join("; ");
  const shown = group.areas.slice(0, areas);
  // No area at all: a number alone says nothing.
  if (!shown.length) return [...texts(2), words.more(group.count - 2)].join("; ");
  const rest = group.count - shown.reduce((sum, { count }) => sum + count, 0);
  return [
    ...shown.map(({ name, count }) => `${words.areas[name] ?? name} ${count}`),
    ...(rest ? [words.more(rest)] : []),
  ].join(", ");
};

/** One line of Done under the count: what came since the person left has `isNew`; `name`: a group's. */
type DoneRow = { text: string; name?: string; isNew?: true };

/** `count` is null when there is only a release. */
const doneRows = (
  state: CatchUp,
  room: Pick<Room, "areas" | "done">,
  words: Words,
): { count: string | null; rows: DoneRow[] } => {
  const { merged, released, commits, since, cut: late } = state.done;
  const marked = state.away !== null;
  const { merged: fresh, released: out } = newsOf(state);
  const tagsOf = (tags: typeof released): string[] => tags.map(({ tag }) => versionOf(tag));
  const older = merged.length - fresh.length;
  const earlier = tagsOf(released.filter((each) => !out.includes(each)));
  const newCount = fresh.length + out.length;
  const days = daysAgo(since, state.now);
  const when = late && days <= 1 ? words.sinceClock(clockOf(since)) : words.since(days);
  const rows: DoneRow[] = [];
  let count: string | null = null;
  if (merged.length) {
    const news = !marked
      ? []
      : newCount === 0
        ? [words.nothingNew]
        : [older || earlier.length ? words.someNew(newCount) : words.allNew];
    count = [`${merged.length + released.length} ${when}`, ...news].join(", ");
  } else if (!released.length) count = commits ? words.noMerge(commits) : words.nothing;
  const newTags = tagsOf(out);
  if (newTags.length) rows.push({ text: words.released(listed(newTags, 3, words)), isNew: true });
  if (room.done === "all" && fresh.length <= MAX_TITLES)
    rows.push(
      ...fresh
        .toReversed()
        .map((each) => ({ text: plain(readTitle(each).text, 90), isNew: true as const })),
    );
  else if (room.done !== "count")
    rows.push(
      ...groupMerges(fresh).map((group) => ({
        name: `${String(group.count).padStart(2)} ${words.kinds[group.kind][group.count === 1 ? 0 : 1]}`,
        text: groupLine(group, room.areas, words),
        isNew: true as const,
      })),
    );
  const before = [
    ...(older ? [words.merged(older)] : []),
    ...(earlier.length ? [words.released(listed(earlier, 3, words))] : []),
  ];
  if (before.length) rows.push({ text: `${words.earlier}: ${before.join(", ")}` });
  return { count, rows };
};

const doneLines = (state: CatchUp, room: Room, words: Words): string[] => {
  const { count, rows } = doneRows(state, room, words);
  const sign = state.away ? "+ " : "";
  const width = Math.max(0, ...rows.map(({ name = "" }) => name.length));
  const lines = rows.map(({ name, text, isNew }) =>
    `  ${isNew ? sign : ""}${name === undefined ? "" : `${name.padEnd(width)}    `}${text}`.trimEnd(),
  );
  // Only a release: it stands beside the label.
  return count === null ? lines.map((line, at) => (at ? line : line.trim())) : [count, ...lines];
};

/**
 * One line for each piece: what runs in it says more than that somebody is at
 * work there, or that a command stands beside it. The trunk is no piece.
 */
export const piecesOf = (running: CatchUp["running"]): CatchUp["running"] => {
  const lines = new Map<string | null, CatchUp["running"][number]>();
  for (const kind of ["check", "work"])
    for (const item of running)
      if (item.title !== null && item.kind === kind && !lines.has(item.branch))
        lines.set(item.branch, item);
  return running.filter((item) => item.title === null || (lines.get(item.branch) ?? item) === item);
};

type InWords = { what: string; time: string };
/** What runs, and since when. */
export const runningWords = (
  item: CatchUp["running"][number],
  now: string,
  words: Words,
  max = MAX_NAME,
): InWords => {
  const name = item.title && plain(item.title, max);
  const what =
    item.kind === "process"
      ? words.command(plain(item.name, max))
      : item.kind === "check"
        ? [name, checkWord(item.name, words)].filter(Boolean).join(": ")
        : (name ?? plain(item.name, max));
  return { what, time: timeOf(Date.parse(now) - Date.parse(item.since), words) };
};

const runningLine = (item: CatchUp["running"][number], now: string, words: Words): string => {
  const { what, time } = runningWords(item, now, words);
  return `${what} · ${time}`;
};

const MAX_REASON = 110;

/** What failed, for how long, and whether somebody is on it. */
export const troubleWords = (item: Trouble, now: string, words: Words): string => {
  const what =
    item.kind === "check"
      ? words.failed.check(checkWord(item.name, words))
      : item.kind === "helper"
        ? words.failed.helper(plain(item.reason ?? "", MAX_REASON))
        : words.failed[item.kind];
  const time = Date.parse(now) - Date.parse(item.since);
  return [
    what,
    ...(time > HOUR_MS ? [words.failingFor(timeOf(time, words))] : []),
    item.inHand ? words.inHand : words.untouched,
  ].join(" · ");
};

const troubleLine = (item: Trouble, now: string, words: Words): string =>
  `${plain(item.title, MAX_NAME)}: ${troubleWords(item, now, words)}`;

const MAX_NEXT = 3;

/** Finished work that has not landed: not currently running, and not already listed under Next as ready to merge. */
const notLandedOf = (state: CatchUp): CatchUp["open"] => {
  const busy = new Set(state.running.flatMap(({ branch }) => (branch ? [branch] : [])));
  const ready = state.next ? new Set<string>() : new Set(state.ready.map(({ branch }) => branch));
  return state.open.filter(
    ({ branch, pr, commits }) =>
      !busy.has(branch) && !ready.has(branch) && (pr !== null || commits > 0),
  );
};

const branchLine = ({ branch, pr }: CatchUp["open"][number], max: number): string => {
  const name = shorten(
    branch
      .replaceAll(/[\s\p{Cc}]+/gu, " ")
      .replaceAll("<", "‹")
      .replaceAll(">", "›")
      .trim(),
    max,
  );
  return pr === null ? name : `${name} (#${pr})`;
};

const notLandedRows = (state: CatchUp, room: Room, words: Words): string[] => {
  const items = notLandedOf(state);
  if (!items.length) return [];
  return [
    "",
    ...capped(
      items.map((item) => branchLine(item, Math.min(MAX_NAME, room.text))),
      room.items,
      words,
    ).map((line) => `  ${line}`),
  ];
};

const nextLines = (state: CatchUp, room: Room, words: Words): string[] => {
  if (state.next) return [plain(state.next.text, room.text)];
  const lines = state.ready.map(({ pr, title }) => words.ready(plain(title, MAX_NAME), pr));
  const max = Math.min(MAX_NEXT, room.items);
  return lines.length > max
    ? [...lines.slice(0, max - 1), words.more(lines.length - max + 1)]
    : lines;
};

const MAX_NOTED = 3;

/** A `?` is one that only the person may confirm. */
const notedLine = (
  { item, kind, text, forPerson }: CatchUp["noted"][number],
  words: Words,
  max: number,
): string =>
  `${shortId({ item })} ${forPerson ? "? " : ""}${words.notes[kind]}: ${plain(text, max)}`;

/** How many a compaction noted, and the new ones. */
const notedRows = ({ noted }: CatchUp, room: Room, words: Words): string[] => {
  if (!noted.length) return [];
  const fresh = noted.filter(({ isNew }) => isNew);
  return [
    words.noted(noted.length, fresh.length),
    ...fresh
      .slice(0, Math.min(MAX_NOTED, room.items))
      .map((note) => `  ${notedLine(note, words, Math.min(90, room.text))}`),
  ];
};

/** What the agent chose, each with its undo command as it was written: a cut one would do something else. */
const decidedRows = ({ decided }: CatchUp, room: Room, words: Words): string[] => {
  const fresh = decided.filter(({ isNew }) => isNew);
  if (!fresh.length) return [];
  const shown = fresh.slice(0, room.items);
  return [
    "",
    ...shown.map(
      ({ text, undo }, at) =>
        `  ${at + 1}. ${plain(text, Math.min(110, room.text))}   ${words.undo(undo)}`,
    ),
    ...(fresh.length > shown.length
      ? [`     ${words.more(fresh.length - shown.length)}: workit catch-up --agent`]
      : []),
  ];
};

/** At most `max` lines and then a count; two that read the same are one. */
const capped = (lines: readonly string[], max: number, words: Words): string[] => {
  const own = [...new Set(lines)];
  return own.length > max ? [...own.slice(0, max), words.more(own.length - max)] : own;
};

/** Words that do not fit a line of `width` go on under the text. */
const wrapped = (text: string, width: number, hang: number): string[] => {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/(?<=\S)(?=\s)/u)) {
    if (line.trim() && Array.from(line + word).length > width) {
      lines.push(line);
      line = " ".repeat(hang) + word.trim();
    } else line += word;
  }
  return [...lines, line];
};

/** "Needs you (3)": how many wait, also when fewer are shown. */
export const needsLabel = ({ needsYou }: Pick<CatchUp, "needsYou">, { labels }: Words): string =>
  needsYou.length ? `${labels.needs} (${needsYou.length})` : labels.needs;

/** `asked`: the head of the short one, and the absence further down. `isWhole`: each question with all its words. */
const draw = (
  state: CatchUp,
  room: Room,
  words: Words,
  width: number,
  asked = false,
  isWhole = asked,
): PersonLine[] => {
  const { labels } = words;
  const needs = asked ? needsLabel(state, words) : labels.needs;
  const column = Math.max(...[needs, ...Object.values(labels)].map(({ length }) => length)) + 2;
  const lines: PersonLine[] = [];
  /** The first line beside the label, the others under it. */
  const part = (label: string, rows: readonly string[], under = 0): void => {
    rows.forEach((row, at) => {
      const beside = at === 0 || !row.startsWith("  ");
      const lead = at === 0 ? label.padEnd(column) : beside ? " ".repeat(column) : "";
      const hang = beside ? column : 2 + under;
      wrapped(lead + row, width, hang).forEach((text, nth) => {
        const own = at === 0 && nth === 0;
        lines.push({
          label: own ? label : "",
          text: (own ? text.slice(label.length) : text).trimEnd(),
        });
      });
    });
  };
  const absence = asked ? absenceOf(state, words) : null;
  const head = asked ? null : headLine(state, words);
  if (head) {
    lines.push(...wrapped(head, width, 0).map((text) => ({ label: "", text })), {
      label: "",
      text: "",
    });
  }
  const wordings = wordingsOf(state.needsYou, isWhole ? Number.POSITIVE_INFINITY : room.text);
  const asks = state.needsYou.slice(0, room.asks).map((ask, at) => {
    const max = isWhole ? Number.POSITIVE_INFINITY : room.text / 2;
    const advice = ask.recommend ? `   ${words.recommend(plain(ask.recommend, max))}` : "";
    const piece = ask.piece ? ` · ${words.blocks(plain(ask.piece, 40))}` : "";
    const due = ask.due ? ` · ${words.due(dueDay(ask.due))}` : "";
    return `${at + 1}. ${wordings.get(ask)}${advice}${piece}${due}`;
  });
  const rest = Math.max(0, state.needsYou.length - room.asks);
  const beside = [...leftOutLine(state, words, room.text), ...settledLine(state, words)];
  if (!asked)
    part(
      needs,
      [
        asks.length ? "" : words.nothing,
        ...asks.map((text) => `  ${text}`),
        ...(rest ? [`     ${words.hidden(words.more(rest))}`] : []),
        ...beside.map((text) => `  ${text}`),
      ],
      3,
    );
  else if (absence && !asks.length) {
    lines.push({ label: "", text: absence.line });
    part("", beside);
  } else
    part(needs, [
      ...(asks.length ? asks : [words.nothing]),
      ...(rest ? [words.more(rest)] : []),
      ...beside,
    ]);
  part(labels.done, doneLines(state, room, words), 2);
  const running = piecesOf(state.running).map((item) => runningLine(item, state.now, words));
  part(labels.running, running.length ? capped(running, room.items, words) : [words.nothing]);
  part(words.notLanded, notLandedRows(state, room, words));
  if (state.trouble.length)
    part(
      labels.trouble,
      capped(
        state.trouble.map((item) => troubleLine(item, state.now, words)),
        room.items,
        words,
      ),
    );
  const next = nextLines(state, room, words);
  if (next.length) part(labels.next, next);
  part(words.decided, decidedRows(state, room, words), 3);
  part(labels.noted, notedRows(state, room, words));
  if (absence && asks.length) part(words.awayRow, [absence.row]);
  const others = elsewhereLine(state, words);
  if (others) lines.push(...wrapped(others, width, 0).map((text) => ({ label: "", text })));
  return lines;
};

const fits = (lines: readonly PersonLine[]): boolean =>
  lines.length <= MAX_LINES &&
  lines.reduce((sum, { label, text }) => sum + label.length + text.length + 1, 0) <= MAX_CHARS;

/** The person's text; `columns` is the terminal's width, none for a pipe. Questions are whole, so only the rest is measured, with short ones. */
export const personLines = (state: CatchUp, words: Words, columns?: number): PersonLine[] => {
  const width = columns ? Math.max(40, columns) : Number.POSITIVE_INFINITY;
  const room = ROOMS.find((each) => fits(draw(state, each, words, width))) ?? ROOMS.at(-1)!;
  const lines = draw(state, room, words, width, false, true);
  // The reader of a terminal ends up at the last line, and the questions are first.
  const isFar = columns && state.needsYou.length && lines.length > MAX_LINES;
  return isFar ? [...lines, { label: `↑ ${needsLabel(state, words)}`, text: "" }] : lines;
};

/** What the person asks for, with at most so many questions: they stay whole, so only the rest is measured. */
export const askedPersonLines = (
  state: CatchUp,
  words: Words,
  asks = MAX_ENTRIES,
): PersonLine[] => {
  let lines: PersonLine[] = [];
  for (const room of ROOMS) {
    lines = draw(state, { ...room, asks }, words, Number.POSITIVE_INFINITY, true);
    if (fits(lines.slice(Math.min(asks, state.needsYou.length)))) break;
  }
  return lines;
};

/** The same in the conversation. */
export const askedLines = (state: CatchUp, words: Words): string[] =>
  askedPersonLines(state, words).map(({ label, text }) => label + text);

/** What shows by itself has at most so many lines, its first one included. */
const MAX_BRIEF = 8;
const MAX_BRIEF_ASKS = 3;
const MAX_OWN = 7;
const MAX_BRIEF_TEXT = 80;

const cutTo = (text: string): string => plain(text, MAX_BRIEF_TEXT);

/** The first `max` that wait, whole: a long one wraps rather than losing words. */
const needsRows = (
  state: Pick<CatchUp, "needsYou">,
  words: Words,
  max: number,
): [string, string][] =>
  state.needsYou.slice(0, max).map(({ text, recommend }, at) => {
    const whole = (said: string) => plain(said, Number.POSITIVE_INFINITY);
    const advice = recommend ? `   ${words.recommend(whole(recommend))}` : "";
    return [at ? "" : needsLabel(state, words), `${at + 1}. ${whole(text)}${advice}`];
  });

/** Each text beside its label. */
const inColumns = (rows: readonly (readonly [string, string])[]): string[] => {
  const column = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, text]) => `${label.padEnd(column)}  ${text}`);
};

const MAX_LEFT_NAME = 50;

/** One row for what the newest lists left out: the first of them by name. */
export const leftOutRow = ({ leftOut }: Pick<CatchUp, "leftOut">, words: Words): string[] =>
  leftOut.length
    ? [`${words.leftOut(leftOut.length)}: ${plain(leftOut[0].text, MAX_LEFT_NAME)}`]
    : [];

/** Only what this session asks the person, or left out of its list. */
export const ownLines = (state: Pick<CatchUp, "needsYou" | "leftOut">, words: Words): string[] => [
  ...inColumns(needsRows(state, words, MAX_OWN)),
  ...leftOutRow(state, words),
];

/** What came since the person left, in one line: up to two results by name, more as counts. */
const briefDone = (state: CatchUp, words: Words): string[] => {
  const { merged, released } = newsOf(state);
  const tags = released.map(({ tag }) => versionOf(tag));
  const results =
    merged.length <= 2
      ? merged.toReversed().map((each) => plain(readTitle(each).text, MAX_NAME))
      : groupMerges(merged).map(
          ({ kind, count }) => `${count} ${words.kinds[kind][count === 1 ? 0 : 1]}`,
        );
  const all = [...(tags.length ? [words.released(listed(tags, 2, words))] : []), ...results];
  return all.length ? [all.join("; ")] : [];
};

/**
 * The catch-up that shows by itself. Its first line is the first question with its recommendation,
 * all that is sure to be read in a host that folds the rest; without one it is the absence. Then
 * one line each for what else there is: a `(+2)` counts what only `workit catch-up` has. When that
 * is too much, Next goes first, then Running, and what was left out of a list is only counted.
 */
export const briefLines = (state: CatchUp, words: Words): string[] => {
  const { labels } = words;
  const row = (label: string, items: readonly string[]): [string, string][] => {
    const [first, ...more] = new Set(items);
    return first === undefined ? [] : [[label, more.length ? `${first} (+${more.length})` : first]];
  };
  const absence = absenceOf(state, words);
  const asks = needsRows(state, words, MAX_BRIEF_ASKS);
  const head = asks.length || !absence ? [] : [absence.line];
  const trouble = row(
    labels.trouble,
    state.trouble.map((item) => troubleLine(item, state.now, words)),
  );
  const running = row(
    labels.running,
    piecesOf(state.running).map((item) => runningLine(item, state.now, words)),
  );
  const next = row(
    labels.next,
    state.next
      ? [cutTo(state.next.text)]
      : state.ready.map(({ pr, title }) => words.ready(plain(title, MAX_NAME), pr)),
  );
  // The whole command: a cut one would do something else.
  const decided = row(
    words.decided,
    state.decided.flatMap(({ text, undo, isNew }) =>
      isNew ? [`${cutTo(text)}   ${words.undo(undo)}`] : [],
    ),
  );
  const others = elsewhereLine(state, words);
  const last = others ? [others] : [];
  let rows = [
    ...asks,
    ...trouble,
    ...row(labels.done, briefDone(state, words)),
    ...running,
    ...next,
    ...decided,
    ...(asks.length && absence ? row(words.awayRow, [absence.row]) : []),
  ];
  const size = () => head.length + rows.length + last.length;
  for (const part of [next, running])
    if (size() > MAX_BRIEF) rows = rows.filter((each) => !part.includes(each));
  const left = leftOutRow(state, words);
  const lines = inColumns(rows);
  const all = [...head, ...lines, ...last];
  if (!left.length) return all;
  return all.length < MAX_BRIEF
    ? all.toSpliced(head.length + asks.length + trouble.length, 0, ...left)
    : [...all.slice(0, -1), `${all.at(-1)} · ${words.leftOut(state.leftOut.length)}`];
};
