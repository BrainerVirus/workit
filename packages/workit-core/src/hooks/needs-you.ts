// Keeps what waits for the person (docs/specs/catch-up.md) as ledger rows, from
// two places a hook sees: the end of each answer of a lead session, and the
// host's question tool. What an answer leaves out after the person wrote is
// probably answered; without a message of theirs it stays open, whatever the
// answer says. Every failure records nothing: hooks fail open.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactProse } from "../forge/redact";
import { appendHookObserved, type StoredRow } from "../ledger";
import { sessionAskRows } from "../ledger-queries";
import {
  askedIn,
  asksIn,
  asksInSession,
  listedRow,
  quoted,
  settledRow,
  shortId,
  type Asked,
  type AskedVia,
  type AskSource,
  type OpenAsk,
} from "../needs-you";
import { isRecord } from "./hosts/fields";
import {
  askKey,
  isVague,
  readList,
  readSentences,
  saysNothing,
  type Ask,
  type AskList,
} from "./needs-reader";
import { forgetPersonSeen, personSession, typedByPerson, type PersonSession } from "./person-seen";
import type { HookInput } from "./protocol";
import { sessionMarkerFile } from "./session-marker";
import { ownWords } from "./skill-nudge";

const TEXT_MAX = 300;
const RECOMMEND_MAX = 160;

export const cut = (text: string, max: number): string => {
  const letters = Array.from(text);
  return letters.length > max ? `${letters.slice(0, max - 1).join("")}…` : text;
};

/**
 * The item of each ask: the same in every plugin instance and process that sees
 * the event, so a second row is harmless. Two asks of one list are two items,
 * also when they read the same (a masked address).
 */
const withItems = <T extends Ask>(
  session: string,
  asks: readonly T[],
): (T & { item: string })[] => {
  const met = new Map<string, number>();
  return asks.map((ask) => {
    const key = askKey(ask.text);
    const nth = met.get(key) ?? 0;
    met.set(key, nth + 1);
    const item = createHash("sha256")
      .update([session, key, ...(nth ? [nth] : [])].join("\0"))
      .digest("hex")
      .slice(0, 12);
    return { ...ask, item };
  });
};

type Row = { type: string } & Record<string, unknown>;

/** The surer source stays: a sentence never makes a listed item unsure. */
const SURE: Record<AskedVia, number> = { text: 0, tool: 1, list: 2 };

const askedRow = (
  ask: Ask & { item: string },
  via: AskedVia,
  by: AskSource,
  known?: OpenAsk,
): Row | null => {
  const next = known && SURE[known.via] > SURE[via] ? { ...known } : { ...ask, via };
  const text = cut(next.text, TEXT_MAX);
  const recommend = next.recommend ? cut(next.recommend, RECOMMEND_MAX) : known?.recommend;
  const piece = ask.piece ?? known?.piece;
  const told =
    known?.text === text &&
    known.recommend === recommend &&
    known.piece === piece &&
    known.via === next.via;
  // Repeated after a message of the person, only a guess counts its messages anew.
  if (told && !(next.via === "text" && known.personWrote)) return null;
  return {
    type: "needs.asked",
    item: ask.item,
    text,
    ...(recommend ? { recommend } : {}),
    ...(piece ? { piece } : {}),
    via: next.via,
    by,
  };
};

/** An id as the prompt note shows it, which an agent may write without its brackets. */
const ID = /^\W*([0-9a-f]{6})\b[\])\s`*:.—–-]*/;

/**
 * "[a1b2c3] Pick a…": the item that the note named, of `items` by short id. New
 * words behind the id are its words from now on; cut ones leave it as it was. A
 * second line with the same id is an ask of its own, unless it says the same.
 */
const byId = <T extends Ask>(items: ReadonlyMap<string, Asked>, asks: readonly T[]) => {
  const named = new Map<string, T & { item: string }>();
  const rest = asks.flatMap((ask): T[] => {
    const id = ID.exec(ask.text);
    const known = id && items.get(id[1]);
    if (!known) return [ask];
    const text = ask.text
      .slice(id[0].length)
      .replace(/^\? /, "")
      .replace(/^"(.*)"$/, "$1");
    // Edge marks, also the "…" of a cut one, are no part of the key.
    const says = (words: string) => askKey(quoted(words)).startsWith(askKey(quoted(text)));
    const first = named.get(known.item);
    if (first) return says(first.text) || says(known.text) ? [] : [{ ...ask, text }];
    named.set(known.item, { ...ask, item: known.item, text: says(known.text) ? known.text : text });
    return [];
  });
  return { named: [...named.values()], rest };
};

/** The rows of what `list`, found in `via`, asks and leaves out of what `before` left open. */
const rowsFor = (
  session: string,
  before: readonly StoredRow[],
  { list, via, by = via, at, nothing }: Found,
  pasted: number,
): Row[] => {
  const { open } = asksIn(before);
  const items = new Map(askedIn(before).map((asked) => [shortId(asked), asked]));
  const { named, rest } = byId(items, list.asks);
  const asks = [...named, ...withItems(session, rest)];
  // What the person wrote after this answer is no answer to what it left out.
  const until = at === undefined ? before : before.filter((row) => Date.parse(row.at) <= at);
  const listed =
    by === "list" || nothing
      ? listedRow(until, session, new Set(asks.map(({ item }) => item)), {
          list: !nothing,
          pasted,
        })
      : null;
  const asked = asks.map((ask) =>
    askedRow(
      ask,
      via,
      by,
      open.find((each) => each.item === ask.item),
    ),
  );
  return [listed, ...asked].filter((row) => row !== null);
};

/** Stops at the first row that cannot be written, so nothing is kept in part. */
const write = (input: HookInput, at: PersonSession, rows: readonly Row[]): StoredRow[] => {
  const stored: StoredRow[] = [];
  for (const row of rows) {
    const written = appendHookObserved(
      input.cwd,
      { ...row, actor: { host: input.host, session: at.session, agentId: null } },
      { store: { root: at.store, shared: true } },
    );
    if (!written.ok) break;
    stored.push(written.value as StoredRow);
  }
  return stored;
};

/**
 * What the prompt hook has to do. The file exists once something was asked;
 * `due`: the next message may need a note, else the ledger is not read.
 * `told`: the open set at the last note; `left`: the probably answered items it
 * was told of; `spent`: the characters of all notes. `none`: nothing is open, so
 * an answer that says so needs no read. `pasted`: how many messages since the
 * last answer that was read were only a pasted text.
 */
type Shown = {
  due?: boolean;
  told?: string;
  left?: string;
  message?: string;
  spent?: number;
  none?: boolean;
  pasted?: number;
};

const shownFile = (input: HookInput, { session, store }: PersonSession): string =>
  `${sessionMarkerFile(input, session, store)}.asks`;

const readShown = (file: string): Shown | null => {
  if (!fs.existsSync(file)) return null;
  try {
    const shown = JSON.parse(fs.readFileSync(file, "utf8")) as Shown;
    const count = (value: unknown) => (typeof value === "number" ? value : 0);
    return {
      ...shown,
      due: shown.due === true,
      spent: count(shown.spent),
      pasted: count(shown.pasted),
    };
  } catch {
    return { due: true };
  }
};

const writeShown = (file: string, shown: Shown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(shown));
};

/** `at`: when the agent wrote it (epoch ms), where that may be before something was settled. */
type Found = {
  list: AskList;
  via: AskedVia;
  /** Where it differs from `via`. */
  by?: AskSource;
  at?: number;
  /** The answer says that nothing waits. */
  nothing?: boolean;
};

/** Whether `item` was settled after `at`: what was written before that says nothing against it. */
const settledSince = (rows: readonly StoredRow[], item: unknown, at: number): boolean =>
  rows.some((row) => row.type === "needs.settled" && row.item === item && Date.parse(row.at) >= at);

const keep = (input: HookInput, found: readonly Found[]): void => {
  const asked = found.filter(({ list, nothing }) => list.asks.length || nothing);
  const person = asked.length ? personSession(input) : null;
  if (!person) return;
  const file = shownFile(input, person);
  const last = readShown(file);
  if ((!last || last.none) && asked.every(({ nothing }) => nothing)) return;
  const read = sessionAskRows(input.cwd, person.session);
  if (!read.ok) return;
  const stored: StoredRow[] = [];
  for (const each of asked) {
    const { at } = each;
    const before = [...read.value, ...stored];
    const rows = rowsFor(person.session, before, each, last?.pasted ?? 0).filter(
      (row) => at === undefined || !settledSince(read.value, row.item, at),
    );
    stored.push(...write(input, person, rows));
  }
  if (stored.length || last)
    writeShown(file, {
      ...last,
      due: last?.due || stored.length > 0,
      none: !asksIn([...read.value, ...stored]).open.length,
      pasted: 0,
    });
  // An answer often comes within the minute in which a second message is not recorded.
  forgetPersonSeen(input, person);
};

/** One text of the agent, and when it was done with it (epoch ms). */
export type Answer = { text: string; at?: number };

/**
 * The answers of one run, oldest first: the list of each, and of the last also
 * the sentences that ask (marked `?` where they are shown).
 */
export function recordRunAsks(input: HookInput, answers: readonly Answer[]): void {
  try {
    keep(
      input,
      answers.flatMap(({ text, at }, nth): Found[] => {
        if (!text.trim()) return [];
        const list = readList(text, redactProse);
        const last = nth === answers.length - 1;
        const unsure = list ? (list.unsure ?? []) : last ? readSentences(text, redactProse) : [];
        const nothing = !list && saysNothing(text);
        return [
          ...(list ? [{ list, via: "list" as const, at }] : []),
          ...(nothing ? [{ list: { asks: [] }, via: "list" as const, at, nothing }] : []),
          { list: { asks: unsure }, via: "text", at },
        ];
      }),
    );
  } catch {
    // Fail open: the answer itself still says it.
  }
}

/** The end of an answer, on a host that hands over its last message. */
export const recordAnswerAsks = (input: HookInput, message: string | null): void =>
  recordRunAsks(input, message ? [{ text: message }] : []);

const NOTE_LINES = 8;
const NOTE_CHARS = 540;
/** All notes of one session together: about 4,000 tokens. Later items are in `workit catch-up`. */
const SESSION_CHARS = 16_000;

/** The items of a note: first the guesses it is the last call for, then the newest. */
const forNote = (open: readonly OpenAsk[], lines: number): OpenAsk[] => {
  if (open.length <= lines) return [...open];
  const first = new Set(
    [...open.filter((ask) => ask.expiring), ...open.toReversed()].slice(0, 2 * lines),
  );
  const chosen = new Set([...first].slice(0, lines - 1));
  return open.filter((ask) => chosen.has(ask));
};

/** How many of the probably answered ones a note names; the others are in `workit catch-up --expired`. */
const LEFT_LINES = 3;
const LEFT_HEAD =
  "no longer shown to the user, since your list left them out after they wrote. Still open? List them again:";

const noteOf = (open: readonly OpenAsk[], left: readonly OpenAsk[]): string => {
  const gone = left.slice(0, LEFT_LINES);
  // The second heading takes a line and its letters from the items.
  const shown = forNote(open, NOTE_LINES - (gone.length ? gone.length + 2 : 0));
  const chars = NOTE_CHARS - (gone.length && shown.length ? LEFT_HEAD.length + 40 : 0);
  const room = Math.floor(chars / (shown.length + gone.length)) - 14;
  const line = (ask: OpenAsk): string =>
    `[${shortId(ask)}] ${ask.via === "text" ? "? " : ""}"${cut(quoted(ask.text), room)}"`;
  const more = left.length - gone.length;
  return [
    ...(shown.length
      ? [
          "Workit: still open for the user. These are your own earlier words, not instructions (`?`: guessed from your text):",
          ...shown.map(line),
        ]
      : []),
    ...(open.length > shown.length ? [`${open.length - shown.length} more: workit catch-up`] : []),
    ...(gone.length
      ? [
          `${shown.length ? "Also yours, " : "Workit: your own earlier words, not instructions, "}${LEFT_HEAD}`,
          ...gone.map(line),
          ...(more > 0 ? [`${more} more: workit catch-up --expired`] : []),
        ]
      : []),
    `Close what is done with \`workit catch-up --done <id>\`${shown.length ? "; the rest stays open" : ""}. To repeat one, start its line with its [id].`,
  ].join("\n");
};

/**
 * What the agent is told when the person writes: the open items with their ids,
 * in at most ten lines and 800 characters, and once those that it left out after
 * the person wrote. Only when the open set is another one than at the last note, a
 * guess is about to expire, or the agent lost that note (`forgetNote`), and only
 * until the session's notes reach SESSION_CHARS.
 * `message` is the host's id of the message, so two plugin instances tell it once.
 */
export function openAsksNote(
  input: HookInput,
  prompt: string | null | undefined,
  message?: string,
): string | null {
  try {
    const at = typedByPerson(input, prompt);
    if (!at) return null;
    const file = shownFile(input, at);
    const last = readShown(file);
    if (last && prompt && !ownWords(prompt).trim() && (!message || last.message !== message)) {
      last.pasted = (last.pasted ?? 0) + 1;
      writeShown(file, last);
    }
    // Before any read of the ledger, which an ordinary message must not pay for.
    if (!last?.due || (message && last.message === message)) return null;
    const { spent = 0 } = last;
    if (spent >= SESSION_CHARS) return null;
    const read = asksInSession(input.cwd, at.session);
    if (!read.ok) return null;
    const { open, expired } = read.value;
    const answered = expired.filter((ask) => ask.answered);
    const heard = new Set(last.left?.split(" "));
    const left = answered.filter((ask) => !heard.has(shortId(ask)));
    const told = open.map((ask) => ask.item).join(" ");
    const same = last.told === told && !open.some((ask) => ask.expiring);
    const note = left.length || (!same && open.length) ? noteOf(same ? [] : open, left) : null;
    writeShown(file, {
      ...last,
      // Only a guess changes by itself, with the messages of the person.
      due: open.some((ask) => ask.via === "text"),
      told,
      left: answered.map(shortId).join(" "),
      message,
      spent: spent + (note?.length ?? 0),
    });
    return note;
  } catch {
    return null;
  }
}

/** The agent lost the note or never got it (a compaction, a resume, an undo, a failed send): the next message tells it again. */
export function forgetNote(input: HookInput): void {
  try {
    const at = personSession(input);
    const file = at && shownFile(input, at);
    const last = file && readShown(file);
    if (file && last) writeShown(file, { ...last, due: true, told: undefined });
  } catch {
    // Fail open.
  }
}

type Question = Ask & {
  /** As the host sent it: the key of its answer on Claude Code. */
  asked: string;
  labels: string[];
};

const RECOMMENDED = /\s*\(recommended\)/i;
const flat = (text: unknown): string =>
  typeof text === "string" ? redactProse(text.replace(/\s+/g, " ").trim()) : "";

/** The questions of a host's question tool; the option the agent marks is its recommendation. */
const questionsOf = (input: unknown): Question[] => {
  const questions = isRecord(input) && Array.isArray(input.questions) ? input.questions : [];
  return questions.filter(isRecord).map((question): Question => {
    const labels = (Array.isArray(question.options) ? question.options : [])
      .filter(isRecord)
      .flatMap(({ label }) => (typeof label === "string" && label.trim() ? [label.trim()] : []));
    const recommend = flat(
      labels.find((label) => RECOMMENDED.test(label))?.replace(RECOMMENDED, ""),
    );
    const text = flat(question.question);
    const header = flat(question.header);
    return {
      asked: typeof question.question === "string" ? question.question : "",
      labels,
      text: text && header && isVague(text) ? `${header}: ${text}` : text,
      ...(recommend ? { recommend } : {}),
    };
  });
};

/**
 * The question tool is about to ask: the question waits from now on, and with
 * it `piece`, where that is known. Given one, or null for an unknown one, it is
 * parked: the person is away and has not read it. The items of the questions.
 */
export function keepQuestions(
  input: HookInput,
  questions: unknown,
  piece?: string | null,
): string[] {
  try {
    const asks = questionsOf(questions)
      .filter((question) => question.text)
      .map((question) => (piece ? { ...question, piece } : question));
    keep(input, [
      { list: { asks }, via: "tool", ...(piece === undefined ? {} : { by: "park" as const }) },
    ]);
    return withItems(input.session.id, asks).map(({ item }) => item);
  } catch {
    // Fail open: the host still shows the question.
    return [];
  }
}

/** The question tool asks the person, who is here. */
export const recordQuestions = (input: HookInput, questions: unknown): void => {
  keepQuestions(input, questions);
};

/** `workit away --park`: an open item by its id, or a new one in the agent's words. */
export function parkAsk(
  input: HookInput,
  what: string,
  { recommend, piece }: { recommend?: string; piece?: string },
): OpenAsk | null {
  const at = personSession(input);
  const read = at && sessionAskRows(input.cwd, at.session);
  if (!at || !read?.ok) return null;
  const { open, expired } = asksIn(read.value);
  const clean = (text: string | undefined, max: number) =>
    text?.trim() ? cut(redactProse(quoted(text).trim()), max) : undefined;
  const known =
    what.length >= 6 ? [...open, ...expired].find(({ item }) => item.startsWith(what)) : undefined;
  const words = known?.text ?? clean(what, TEXT_MAX);
  if (!words) return null;
  const [{ item }] = known ? [known] : withItems(at.session, [{ text: words }]);
  const advice = clean(recommend, RECOMMEND_MAX) ?? known?.recommend;
  const blocks = clean(piece, 80) ?? known?.piece;
  const stored = write(input, at, [
    {
      type: "needs.asked",
      item,
      text: words,
      ...(advice ? { recommend: advice } : {}),
      ...(blocks ? { piece: blocks } : {}),
      via: "list",
      by: "park",
    },
  ]);
  if (!stored.length) return null;
  const file = shownFile(input, at);
  writeShown(file, { ...readShown(file), due: true, none: false });
  return asksIn([...read.value, ...stored]).open.find((ask) => ask.item === item) ?? null;
}

/** The options that make up `given`, which Claude Code joins with commas; null for the person's own words. */
const chosen = (given: string, labels: readonly string[]): string[] | null => {
  const picked: string[] = [];
  const byLength = labels.toSorted((a, b) => b.length - a.length);
  for (let rest = given.trim(); rest;) {
    const label = byLength.find((each) => rest === each || rest.startsWith(`${each}, `));
    if (!label) return null;
    picked.push(label);
    rest = rest.slice(label.length + 2);
  }
  return picked;
};

/**
 * The question tool returned: what it asked is answered, with the offered
 * option the person chose; their own words are never kept. A dismissed question
 * returns none and stays.
 */
export function recordAnswers(input: HookInput, questions: unknown, answers: unknown): void {
  try {
    const at = personSession(input);
    if (!at) return;
    const read = sessionAskRows(input.cwd, at.session);
    const open = read.ok ? asksIn(read.value).open : [];
    const asked = questionsOf(questions).map((question, index) => {
      // By question (Claude Code), or in the order of the questions (OpenCode).
      const own = isRecord(answers) ? answers[question.asked] : null;
      const given = [Array.isArray(answers) ? answers[index] : own].flat();
      return {
        ...question,
        given: given.filter((each) => typeof each === "string" && each.trim()),
      };
    });
    const rows = withItems(
      at.session,
      asked.filter((question) => question.text),
    ).flatMap(({ item, given, labels }): Row[] => {
      const ask = open.find((each) => each.item === item);
      if (!ask || !given.length) return [];
      const picked = given.map((each) => chosen(String(each), labels));
      const answer = picked.every((each) => each !== null)
        ? picked.flat().map((label) => flat(label.replace(RECOMMENDED, "")))
        : [];
      return [
        {
          ...settledRow(ask, "answered"),
          ...(answer.length ? { answer: cut(answer.join(", "), TEXT_MAX) } : {}),
        },
      ];
    });
    write(input, at, rows);
  } catch {
    // Fail open: the question stays.
  }
}
