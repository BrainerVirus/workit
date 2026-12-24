// The catch-up as the person reads it (docs/specs/catch-up.md): plain words in
// at most 25 lines and 300 tokens, without commit ids or check names. What is
// too long is shortened from Done on; what waits for the person goes last.
import { WORKED_MS, type CatchUp, type Trouble } from "./catch-up";
import { groupMerges, readTitle, type Group } from "./catch-up-done";
import { shortId } from "./needs-you";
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

const cut = (text: string, max: number): string => {
  const letters = Array.from(text);
  return letters.length > max
    ? `${letters
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : text;
};

/** An agent's words in one line, without commit ids, tags or control characters. */
const plain = (text: string, max: number): string =>
  cut(
    text
      .replaceAll(
        /(?:\s*\b(?:at|head|commit|en|em))?\s*[(@`]*\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b[`)]*/giu,
        "",
      )
      .replaceAll(/[\s\p{Cc}]+/gu, " ")
      .replaceAll("<", "‹")
      .replaceAll(">", "›")
      .trim(),
    max,
  );

/** Local days between two times. */
const daysAgo = (at: string, now: string): number =>
  Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / DAY_MS);

const headLine = (state: CatchUp, words: Words): string | null => {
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

const MAX_LINE = 110;

/** The absence, the first thing that waits and how much is new, in the one line a host shows that folds the rest. */
export const returnLine = (state: CatchUp, words: Words): string => {
  if (!state.away) return "";
  const time = timeOf(Date.parse(state.away.to) - Date.parse(state.away.from), words);
  const fresh = state.done.merged.filter(({ isNew }) => isNew).length;
  const [ask, ...more] = state.needsYou;
  const done = fresh ? ` · ${words.labels.done}: ${fresh}` : "";
  const rest = more.length ? ` (+${more.length})` : "";
  const start = `${words.away(time)} ${words.labels.needs}: `;
  const room = Math.max(20, MAX_LINE - start.length - rest.length - done.length);
  return `${start}${ask ? plain(ask.text, room) : words.nothing}${rest}${done}`;
};

/** What a check looks at, never its name. */
const checkWord = (name: string, words: Words): string =>
  /test|spec|e2e/iu.test(name)
    ? words.tests
    : /build|packag/iu.test(name)
      ? words.build
      : words.checks;

const versionOf = (tag: string): string => /\d+\.\d+\S*$/u.exec(tag)?.[0] ?? tag;

const listed = (names: readonly string[], max: number, words: Words): string =>
  [...names.slice(0, max), ...(names.length > max ? [words.more(names.length - max)] : [])].join(
    ", ",
  );

const groupLine = (group: Group, areas: number, words: Words): string => {
  if (areas === 0) return "";
  const texts = (max: number): string[] => group.texts.slice(0, max).map((text) => plain(text, 60));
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

const doneLines = (state: CatchUp, room: Room, words: Words): string[] => {
  const { merged, released, commits, since, cut: late } = state.done;
  const marked = state.away !== null;
  const fresh = marked ? merged.filter(({ isNew }) => isNew) : merged;
  const tags = (isNew: boolean): string[] =>
    released
      .filter((each) => (marked ? each.isNew : true) === isNew)
      .map(({ tag }) => versionOf(tag));
  const older = marked ? merged.length - fresh.length : 0;
  const days = daysAgo(since, state.now);
  const when = late && days <= 1 ? words.sinceClock(clockOf(since)) : words.since(days);
  const sign = marked ? "+ " : "";
  const out: string[] = [];
  if (merged.length) {
    const news = !marked
      ? []
      : fresh.length === 0
        ? [words.nothingNew]
        : [older ? words.someNew(fresh.length) : words.allNew];
    out.push([`${merged.length} ${when}`, ...news].join(", "));
  } else if (released.length) out.push("");
  else out.push(commits ? words.noMerge(commits) : words.nothing);
  const newTags = tags(true);
  if (newTags.length) out.push(`  ${sign}${words.released(listed(newTags, 3, words))}`);
  if (room.done === "all" && fresh.length <= MAX_TITLES)
    out.push(...fresh.toReversed().map((each) => `  ${sign}${plain(readTitle(each).text, 90)}`));
  else if (room.done !== "count") {
    const groups = groupMerges(fresh).map((group) => ({
      name: `${String(group.count).padStart(2)} ${words.kinds[group.kind][group.count === 1 ? 0 : 1]}`,
      text: groupLine(group, room.areas, words),
    }));
    const width = Math.max(0, ...groups.map(({ name }) => name.length));
    out.push(
      ...groups.map(({ name, text }) => `  ${sign}${name.padEnd(width)}    ${text}`.trimEnd()),
    );
  }
  const before = [
    ...(older ? [words.merged(older)] : []),
    ...(marked && tags(false).length ? [words.released(listed(tags(false), 3, words))] : []),
  ];
  if (before.length) out.push(`  ${words.earlier}: ${before.join(", ")}`);
  // Only a release: it stands beside the label.
  return out[0] === "" ? out.slice(1).map((line, at) => (at ? line : line.trim())) : out;
};

const runningLine = (item: CatchUp["running"][number], now: string, words: Words): string => {
  const name = item.title && plain(item.title, MAX_NAME);
  const what =
    item.kind === "process"
      ? words.command(plain(item.name, MAX_NAME))
      : item.kind === "check"
        ? [name, checkWord(item.name, words)].filter(Boolean).join(": ")
        : (name ?? plain(item.name, MAX_NAME));
  const time = Date.parse(now) - Date.parse(item.since);
  return `${what} · ${timeOf(time, words)}`;
};

const troubleLine = (item: Trouble, now: string, words: Words): string => {
  const what =
    item.kind === "check"
      ? words.failed.check(checkWord(item.name, words))
      : words.failed[item.kind];
  const time = Date.parse(now) - Date.parse(item.since);
  return [
    `${plain(item.title, MAX_NAME)}: ${what}`,
    ...(time > HOUR_MS ? [words.failingFor(timeOf(time, words))] : []),
    item.inHand ? words.inHand : words.untouched,
  ].join(" · ");
};

const MAX_NEXT = 3;

const nextLines = (state: CatchUp, room: Room, words: Words): string[] => {
  if (state.next) return [plain(state.next.text, room.text)];
  const lines = state.ready.map(({ pr, title }) => words.ready(plain(title, MAX_NAME), pr));
  const max = Math.min(MAX_NEXT, room.items);
  return lines.length > max
    ? [...lines.slice(0, max - 1), words.more(lines.length - max + 1)]
    : lines;
};

const MAX_NOTED = 3;

/** How many a compaction noted, and the new ones; a `?` is one that only the person may confirm. */
const notedRows = ({ noted }: CatchUp, room: Room, words: Words): string[] => {
  if (!noted.length) return [];
  const fresh = noted.filter(({ isNew }) => isNew);
  return [
    words.noted(noted.length, fresh.length),
    ...fresh
      .slice(0, Math.min(MAX_NOTED, room.items))
      .map(
        ({ item, kind, text, forPerson }) =>
          `  ${shortId({ item })} ${forPerson ? "? " : ""}${words.notes[kind]}: ${plain(text, Math.min(90, room.text))}`,
      ),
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

const draw = (state: CatchUp, room: Room, words: Words, width: number): PersonLine[] => {
  const { labels } = words;
  const column = Math.max(...Object.values(labels).map((label) => label.length)) + 2;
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
  const head = headLine(state, words);
  if (head) {
    lines.push(...wrapped(head, width, 0).map((text) => ({ label: "", text })), {
      label: "",
      text: "",
    });
  }
  const asks = state.needsYou.slice(0, room.asks).map((ask, at) => {
    const advice = ask.recommend
      ? `   ${words.recommend(plain(ask.recommend, room.text / 2))}`
      : "";
    const piece = ask.piece ? ` · ${words.blocks(plain(ask.piece, 40))}` : "";
    return `  ${at + 1}. ${ask.via === "text" ? "? " : ""}${plain(ask.text, room.text)}${advice}${piece}`;
  });
  const rest = state.needsYou.length - asks.length;
  part(
    labels.needs,
    [
      asks.length ? "" : words.nothing,
      ...asks,
      ...(rest ? [`     ${words.more(rest)}`] : []),
      ...(state.expired.length ? [`  ${words.hidden(state.expired.length)}`] : []),
    ],
    3,
  );
  part(labels.done, doneLines(state, room, words), 2);
  const running = state.running.map((item) => runningLine(item, state.now, words));
  part(labels.running, running.length ? capped(running, room.items, words) : [words.nothing]);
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
  return lines;
};

/** The person's text; `columns` is the terminal's width, none for a pipe. */
export const personLines = (state: CatchUp, words: Words, columns?: number): PersonLine[] => {
  const width = columns ? Math.max(40, columns) : Number.POSITIVE_INFINITY;
  let lines: PersonLine[] = [];
  for (const room of ROOMS) {
    lines = draw(state, room, words, width);
    const size = lines.reduce((sum, { label, text }) => sum + label.length + text.length + 1, 0);
    if (lines.length <= MAX_LINES && size <= MAX_CHARS) break;
  }
  return lines;
};

/** `mark` stands before the text (a number, a `+`); `note` is what the agent recommends, or how to undo it. */
type PanelItem = { text: string; mark?: string; note?: string };
export type PersonPanel = { title: string; sections: Array<{ name: string; items: PanelItem[] }> };

/** Three spaces or more set columns apart; an agent's words never hold two in a row (`plain`). */
const COLUMNS = / {3,}/u;

const panelItem = (row: string): PanelItem => {
  const [, mark, rest] = /^(\d+\.|\+) +(.*)$/u.exec(row) ?? [];
  const text = rest ?? row;
  const gap = COLUMNS.exec(text);
  const [start, end] = gap
    ? [text.slice(0, gap.index), text.slice(gap.index + gap[0].length)]
    : [text];
  if (mark === undefined) return { text };
  if (end === undefined) return { mark, text };
  return mark === "+" ? { mark, text: `${start}: ${end}` } : { mark, text: start, note: end };
};

/**
 * The text of `personLines` (without a width) as data, for a host that draws it
 * itself. A label is all that ever stands at the start of a line below the title.
 */
export const personPanel = (text: string): PersonPanel => {
  const [title = "", body = ""] = text.split(/\n\n([^]*)/u, 2);
  const sections: PersonPanel["sections"] = [];
  for (const line of body.split("\n")) {
    const [, name, beside] = /^(\S+(?: \S+)*)(?: {2,}(.*))?$/u.exec(line) ?? [];
    if (name) sections.push({ name, items: [] });
    const row = (name ? (beside ?? "") : line).trim();
    if (row) sections.at(-1)?.items.push(panelItem(row));
  }
  return { title, sections };
};
