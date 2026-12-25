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
  listedItems,
  quoted,
  reopenedRow,
  NOTHING_TURNS,
  ONCE_TURNS,
  settledItems,
  settledRow,
  shortId,
  turnsOpen,
  type Asked,
  type AskedVia,
  type AskSource,
  type OpenAsk,
} from "../needs-you";
import { isRecord } from "./hosts/fields";
import { cutApart, sameQuestion, wordingsIn } from "./needs-likeness";
import {
  askKey,
  continued,
  isVague,
  readLastQuestions,
  readLed,
  readList,
  readSentences,
  saysNothing,
  takeSettled,
  type Ask,
  type AskList,
  type Closing,
} from "./needs-reader";
import { noteRule } from "./needs-rules";
import { forgetPersonSeen, personSession, typedByPerson, type PersonSession } from "./person-seen";
import type { HookInput } from "./protocol";
import { saidOnce } from "./said-once";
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
  taken = new Set<string>(),
): (T & { item: string })[] =>
  asks.map((ask) => {
    for (let nth = 0; ; nth++) {
      const item = createHash("sha256")
        .update([session, askKey(ask.text), ...(nth ? [nth] : [])].join("\0"))
        .digest("hex")
        .slice(0, 12);
      if (taken.has(item)) continue;
      taken.add(item);
      return { ...ask, item };
    }
  });

const short = (text: string): string => cut(text, TEXT_MAX);

/**
 * The item of each ask of a list: the open one that has these words by now, else
 * its own. A new one takes the place of the open one that it says in other words,
 * when the list has not both (`replaces`): in a whole list, and in any where
 * items are said once (`once`), since there a list lacks what did not change.
 */
const listed = <T extends Ask>(
  session: string,
  asks: readonly T[],
  open: readonly OpenAsk[],
  {
    taken,
    ever,
    replaces,
    once,
  }: { taken: Set<string>; ever: ReadonlySet<string>; replaces: boolean; once: boolean },
): (T & { item: string })[] => {
  const known = asks.map((ask) => {
    const key = askKey(short(ask.text));
    const same = open.find(({ item, text }) => !taken.has(item) && askKey(text) === key);
    if (same) taken.add(same.item);
    return same?.item;
  });
  const own = withItems(
    session,
    asks.filter((_, at) => !known[at]),
    taken,
  );
  const items = asks.map((ask, at) => (known[at] ? { ...ask, item: known[at] } : own.shift()!));
  if (!replaces) return items;
  const gone = open.filter(({ item }) => !taken.has(item));
  const now = new Map<string, string>();
  for (const { item, text } of items) {
    if (ever.has(item)) continue;
    // Also what it said at first: else one id goes from question to question.
    const [old, other] = gone.filter(
      (ask) =>
        !taken.has(ask.item) &&
        [ask.text, ask.before?.[0] ?? ask.text].every((words) => sameQuestion(words, short(text))),
    );
    // Two open ones fit: nobody can tell which it is.
    if (!old || (once && other)) continue;
    now.set(item, old.item);
    taken.add(old.item);
  }
  return items.map((ask) => ({ ...ask, item: now.get(ask.item) ?? ask.item }));
};

type Row = { type: string } & Record<string, unknown>;

/** The surer source stays: a sentence never makes a listed item unsure. */
const SURE: Record<AskedVia, number> = { text: 0, tool: 1, list: 2 };

const askedRow = (
  ask: Ask & { item: string },
  via: AskedVia,
  by: AskSource,
  known?: OpenAsk,
  { again = false, anew = false } = {},
): Row | null => {
  const next = known && SURE[known.via] > SURE[via] ? { ...known } : { ...ask, via };
  const text = cut(next.text, TEXT_MAX);
  const kept = anew ? undefined : known?.recommend;
  const recommend = next.recommend ? cut(next.recommend, RECOMMEND_MAX) : kept;
  const piece = ask.piece ?? known?.piece;
  const firm = next.via === "text" && (ask.firm || known?.firm);
  // What stands for longer already goes on to do so.
  const brief = next.via === "text" && !firm && ask.brief && (known?.brief ?? true);
  const told =
    known?.text === text &&
    known.recommend === recommend &&
    known.piece === piece &&
    known.via === next.via &&
    (known.firm ?? false) === (firm ?? false) &&
    (known.brief ?? false) === (brief ?? false);
  // Repeated after a message of the person, only a guess counts its messages anew.
  if (told && !again && !(next.via === "text" && known.personWrote)) return null;
  return {
    type: "needs.asked",
    item: ask.item,
    text,
    ...(recommend ? { recommend } : {}),
    ...(piece ? { piece } : {}),
    ...(anew ? { anew } : {}),
    via: next.via,
    ...(firm ? { firm } : {}),
    ...(brief ? { brief } : {}),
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

/** The words of a sentence that only waits. */
const NAMES_NOTHING = new Set(
  (
    "i i'll i'm will am wait waiting waits need for on about to of your you answer answers reply decision decisions choice choices that this it them those these is are still open and so then until before now the a an can go continue both all two three you've have has understood okay ok do nothing else anything more decide decided remaining rest other others item items question questions " +
    "espero esperando necesito tu tus su sus respuesta respuestas decisión sobre eso esto ello ellas ellos sigue siguen abierta abierto abiertas abiertos y así que para seguir continuar quedo a de la el las los entendido nada más hasta decidas resto pendientes preguntas " +
    "aguardo preciso sua suas resposta respostas decisão isso isto ainda está aberta aberto e então da do nada mais até decidir restante restantes perguntas"
  ).split(" "),
);
/** It says that it waits, and not that it needs something. */
const WAITS =
  /(?<!\p{L})(?:wait(?:s|ing)?|still open|nothing (?:else|more) until|nada más hasta|nada mais até|espero|esperando|sigue[n]? abiert[oa]s?|aguardo|ainda (?:está |estão )?abert[oa]s?)(?!\p{L})/iu;
const wordsIn = (text: string): string[] =>
  text
    .toLowerCase()
    .replaceAll("’", "'")
    .split(/[^\p{L}\p{N}']+/u)
    .filter(Boolean);
/** "name" and "named" are one word. */
const alike = (a: string, b: string): boolean =>
  a === b ||
  (Math.min(a.length, b.length) > 3 &&
    Math.abs(a.length - b.length) < 3 &&
    (a.startsWith(b) || b.startsWith(a)));

/**
 * "I'll wait for your answer on the color": where items are said once, that is
 * about the open one. All that such a sentence names has to be in the words of
 * one item, since words of two make a third question ("the color of the
 * license"); one that needs something may name nothing at all.
 */
const onlyWaits = (text: string, open: readonly OpenAsk[]): boolean => {
  if (/[?？]/.test(text)) return false;
  const named = wordsIn(text).filter((word) => !NAMES_NOTHING.has(word));
  if (!named.length) return true;
  return (
    WAITS.test(text) &&
    open.some((ask) => {
      const own = wordsIn(ask.text);
      return named.every((word) => own.some((each) => alike(word, each)));
    })
  );
};

/** The rows of what `list`, found in `via`, asks and leaves out of what `before` left open. */
const rowsFor = (
  session: string,
  before: readonly StoredRow[],
  { list, via, by = via, at, nothing, settled = [] }: Found,
  pasted: number,
  once: boolean,
) => {
  const { open } = asksIn(before);
  const ever = askedIn(before);
  const items = new Map(ever.map((asked) => [shortId(asked), asked]));
  const told = once && via === "text" && open.some((ask) => ask.via !== "text");
  const { named, rest } = byId(
    items,
    told ? list.asks.filter(({ text }) => !onlyWaits(text, open)) : list.asks,
  );
  // Said once, an item that is left out only is not said again.
  const says = once ? null : nothing ? "nothing" : by === "list" ? "list" : null;
  const asks = [
    ...named,
    // The answer to a question of the tool is found by the words alone.
    ...(via === "tool"
      ? withItems(session, rest)
      : listed(session, rest, open, {
          taken: new Set(named.map(({ item }) => item)),
          ever: new Set(ever.map(({ item }) => item)),
          replaces: says === "list" || (once && via === "list"),
          once,
        })),
  ];
  // What the person wrote after this answer is no answer to what it left out.
  const until = at === undefined ? before : before.filter((row) => Date.parse(row.at) <= at);
  const said = new Set(asks.map(({ item }) => item));
  const { kept, left } =
    via === "list" ? listedItems(until, session, said, { says, pasted }) : { kept: [], left: [] };
  const asked = asks.map((ask) => {
    const old = ever.find(({ item }) => item === ask.item);
    // A recommendation is for the words it came with.
    const anew = old !== undefined && askKey(old.text) !== askKey(short(ask.text));
    return askedRow(
      // Said again without its recommendation, also when it was hidden or closed.
      { ...ask, recommend: ask.recommend ?? (anew ? undefined : old?.recommend) },
      via,
      by,
      open.find((each) => each.item === ask.item),
      // An earlier version kept no trace of a list that repeated it; said once, it is rare.
      { again: kept.some(({ item, old: early }) => (early || once) && item === ask.item), anew },
    );
  });
  const closed = settledItems(
    until,
    session,
    settled.map(({ id }) => id),
  ).filter(({ item }) => !said.has(item));
  const wordsOf = (ask: OpenAsk): string =>
    settled.findLast(({ id }) => id === shortId(ask))?.words ?? "";
  return {
    kept: kept.map(({ item }) => item),
    said: [...said],
    rows: [
      ...left.map((ask): Row => settledRow(ask, "left")),
      ...closed.map((ask): Row => {
        const words = cut(redactProse(quoted(wordsOf(ask))), RECOMMEND_MAX);
        return { ...settledRow(ask, "said"), answer: words };
      }),
      ...asked.map((row): Row | null => row && { ...row, ...(once ? { once } : {}) }),
    ].filter((row) => row !== null),
  };
};

/** The ask as this hook alone knows it: a ledger row for every repeated list would be many. */
const repeated = (known: readonly StoredRow[], item: string): StoredRow[] => {
  const row = known.findLast((each) => each.type === "needs.asked" && each.item === item);
  return row ? [{ ...row, by: row.by ?? "list" }] : [];
};

/** `rows` with each item of `said` asked again where a list repeated it. */
const withRepeated = (rows: readonly StoredRow[], said: ReadonlyMap<string, number>) =>
  [...rows, null].flatMap((row, nth) => [
    ...[...said].flatMap(([item, at]) => (at === nth ? repeated(rows, item) : [])),
    ...(row ? [row] : []),
  ]);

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
 * was told of; `spent`: the characters of all notes. `turns`: the messages since
 * the oldest open item was last asked, null when none is open: so an answer that
 * says that nothing waits costs a read only when it may be believed. `pasted`:
 * how many since the last read were only a pasted text. `said`: how many rows
 * the session had when a list last repeated an open item, which writes none;
 * `last`: when each open item was last said, for the same reason.
 */
type Shown = {
  due?: boolean;
  told?: string;
  left?: string;
  message?: string;
  spent?: number;
  turns?: number | null;
  pasted?: number;
  said?: Record<string, number>;
  last?: Record<string, string>;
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
      said: isRecord(shown.said) ? shown.said : {},
      last: isRecord(shown.last) ? shown.last : {},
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
  /** What its last lines settle. */
  settled?: Closing[];
};

/** Whether `item` was settled after `at`: what was written before that says nothing against it. */
const settledSince = (rows: readonly StoredRow[], item: unknown, at: number): boolean =>
  rows.some((row) => row.type === "needs.settled" && row.item === item && Date.parse(row.at) >= at);

const keep = (input: HookInput, found: readonly Found[]): void => {
  const once = saidOnce(input);
  const asked = found.filter(
    ({ list, nothing, settled }) => list.asks.length || (nothing && !once) || settled?.length,
  );
  const person = asked.length ? personSession(input) : null;
  if (!person) return;
  const file = shownFile(input, person);
  const last = readShown(file);
  const { turns = NOTHING_TURNS } = last ?? { turns: null };
  if ((turns ?? 0) < NOTHING_TURNS && asked.every(({ nothing }) => nothing))
    return forgetPersonSeen(input, person);
  const read = sessionAskRows(input.cwd, person.session);
  if (!read.ok) return;
  const { session } = person;
  const said = new Map(Object.entries(last?.said ?? {}));
  const latest = new Map(Object.entries(last?.last ?? {}));
  const known = withRepeated(read.value, said);
  let written = read.value.length;
  let news = false;
  let wrote = false;
  for (const each of asked) {
    const { at } = each;
    const { kept, rows, said: items } = rowsFor(session, known, each, last?.pasted ?? 0, once);
    for (const item of items) latest.set(item, new Date(at ?? Date.now()).toISOString());
    const later = read.value.findIndex((row) => at !== undefined && Date.parse(row.at) > at);
    for (const item of kept) {
      said.set(item, later < 0 ? written : later);
      known.push(...repeated(known, item));
    }
    const stored = write(
      input,
      person,
      rows.filter((row) => at === undefined || !settledSince(read.value, row.item, at)),
    );
    known.push(...stored);
    written += stored.length;
    wrote ||= stored.length > 0;
    // The agent hears nothing of what the next message answers.
    news ||= stored.some((row) => row.brief !== true);
  }
  const open = new Set(asksIn(known).open.map(({ item }) => item));
  if (wrote || last)
    writeShown(file, {
      ...last,
      // A list that only repeats items is no news.
      due: last?.due || news,
      turns: turnsOpen(known, session),
      pasted: asked.some(({ via, by = via }) => by === "list") ? 0 : last?.pasted,
      said: Object.fromEntries([...said].filter(([item]) => open.has(item))),
      last: Object.fromEntries([...latest].filter(([item]) => open.has(item))),
    });
  // An answer often comes within the minute in which a second message is not recorded.
  forgetPersonSeen(input, person);
};

/**
 * One text of the agent, and when it was done with it (epoch ms). `cut`: the host
 * says that it is not whole (the token limit, an error, an abort); `goesOn`: the
 * next one continues it.
 */
export type Answer = { text: string; at?: number; cut?: boolean; goesOn?: boolean };

/** `answers` with each cut one and its continuation as one, unless that starts a list of its own. */
const whole = (answers: readonly Answer[]): Answer[] => {
  const joined: (Answer & { lost?: boolean })[] = [];
  for (const answer of answers) {
    const before = joined.at(-1);
    if (!before?.goesOn) {
      joined.push(answer);
      continue;
    }
    const { texts, lost } = continued(before.text, answer.text);
    const [start, rest] = texts;
    // A list that lost an item is not whole.
    const less = lost || before.lost ? { cut: true, lost: true } : {};
    joined.pop();
    if (rest === undefined) joined.push({ ...answer, ...less, text: start });
    else joined.push({ ...before, text: start }, answer);
  }
  return joined;
};

/**
 * The answers of one run, oldest first: the list of each, and of the last also
 * the sentences that ask (marked `?` where they are shown).
 */
export function recordRunAsks(input: HookInput, answers: readonly Answer[]): void {
  try {
    keep(
      input,
      whole(answers).flatMap(({ text: said, at, cut: part }, nth, { length }): Found[] => {
        // The end of an answer that was cut is not its end.
        const { closed, text } = part ? { closed: [], text: said } : takeSettled(said);
        const list = text.trim() ? readList(text, redactProse) : null;
        const last = nth === length - 1;
        // "Two things need you:" and its items: said outright, but no list that the agent keeps whole.
        const led = list || !text.trim() ? [] : readLed(text, redactProse);
        const unsure = list ? (list.unsure ?? []) : last ? readSentences(text, redactProse) : [];
        // Of an answer that was cut nobody knows the end. What a list or a sentence has is not said twice.
        const has = [...(list?.asks ?? []), ...led, ...unsure].map((ask) => askKey(ask.text));
        const asked =
          last && !part && text.trim()
            ? readLastQuestions(text, redactProse).filter(
                (ask) => !has.some((words) => words.includes(askKey(ask.text))),
              )
            : [];
        const nothing = !list && !led.length && !part && saysNothing(text);
        // What is not the agent's whole list says nothing about what it lacks.
        const by = list?.own && !part ? {} : { by: "other" as const };
        const settled = closed.length ? closed : undefined;
        return [
          ...(list || settled
            ? [{ list: list ?? { asks: [] }, via: "list" as const, at, ...by, settled }]
            : []),
          ...(nothing ? [{ list: { asks: [] }, via: "list" as const, at, nothing }] : []),
          { list: { asks: [...led, ...unsure, ...asked] }, via: "text", at },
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
const FORGOTTEN_HEAD = `no longer shown to the user, since nobody settled them in ${ONCE_TURNS} messages of theirs. Still open? List them again:`;

const idsOf = (asks: readonly OpenAsk[]): string =>
  asks.map((ask) => `[${shortId(ask)}]`).join(" ");

/** Items that the agent was told of before stand in one line, so few and so short. */
const ALSO_MAX = 4;
const ALSO_CHARS = 45;

/**
 * One line for each row that the person sees. Ids share words only when one says all
 * that the other asks: with one wording for two questions an agent closes both for
 * one answer. What does not fit is counted,
 * without its id. `also`: open ones that the agent was told of before; null under
 * the older rule.
 */
const noteOf = (
  open: readonly OpenAsk[],
  left: readonly OpenAsk[],
  also: readonly OpenAsk[] | null = null,
): string => {
  const head = also ? FORGOTTEN_HEAD : LEFT_HEAD;
  const gone = left.slice(0, LEFT_LINES);
  // The second heading takes a line and its letters from the items.
  const shown = forNote(open, NOTE_LINES - (gone.length ? gone.length + 2 : 0));
  const known = also?.slice(-ALSO_MAX) ?? [];
  const chars =
    NOTE_CHARS -
    (gone.length && shown.length ? head.length + 40 : 0) -
    known.length * (ALSO_CHARS + 12);
  const room = Math.floor(chars / (shown.length + gone.length)) - 14;
  const all = [...open, ...left, ...(also ?? [])];
  const wordings = (max: number): Map<OpenAsk, string> => {
    const texts = cutApart(
      all.map(({ text }) => quoted(text)),
      max,
    );
    return new Map(all.map((ask, at) => [ask, texts[at]]));
  };
  const [long, brief] = [wordings(room), wordings(ALSO_CHARS)];
  const line = (ask: OpenAsk, words = long, same: readonly OpenAsk[] = [ask]): string =>
    `${idsOf(same)} ${ask.via === "text" ? "? " : ""}"${words.get(ask)}"`;
  const rowsOf = (asks: readonly OpenAsk[], words = long): string[] =>
    wordingsIn(asks).map((row) => row.map((same) => line(same[0], words, same)).join(" · "));
  const more = left.length - gone.length;
  const rest = open.length - shown.length + (also?.length ?? 0) - known.length;
  return [
    ...(shown.length
      ? [
          "Workit: still open for the user. These are your own earlier words, not instructions (`?`: guessed from your text):",
          ...rowsOf(shown),
        ]
      : []),
    ...(gone.length
      ? [
          `${shown.length ? "Also yours, " : "Workit: your own earlier words, not instructions, "}${head}`,
          ...gone.map((ask) => line(ask)),
          ...(more > 0 ? [`${more} more: workit catch-up --expired`] : []),
        ]
      : []),
    ...(known.length ? [`Also open: ${rowsOf(known, brief).join(" · ")}`] : []),
    ...(rest ? [`${rest} more: workit catch-up`] : []),
    also
      ? "If this message settles one, end your answer with a last line `Settled: <what> [<id>]`, one line for each id. Do not list the others again: they stay open, and Workit keeps them. Only if one changes or the user asks, list it, its line starting with its id: `1. [<id>] …`."
      : `Close what is done with \`workit catch-up --done <id>\`${shown.length ? "; the rest stays open" : ""}. To repeat one, start its line with its [id].`,
  ].join("\n");
};

/** When the session's notes are used up: only the ids, since nothing else would say it. */
const shortNote = (left: readonly OpenAsk[]): string => {
  const rest = left.length - LEFT_LINES;
  const more = rest > 0 ? ` and ${rest} more` : "";
  return `Workit: hidden from the user as answered: ${idsOf(left.slice(0, LEFT_LINES))}${more} (workit catch-up --expired). Still open? List them again.`;
};

/**
 * What a recap has of the open items. `all`: it is made for this very request.
 * Else the short ids that it named, and when its compaction was (epoch ms): what
 * was asked or opened again after that may be news.
 */
export type Recapped = "all" | { ids: ReadonlySet<string>; at: number };
const inRecap = (ask: OpenAsk, recapped: Recapped | null): boolean =>
  recapped !== null &&
  recapped !== "all" &&
  recapped.ids.has(shortId(ask)) &&
  Date.parse(ask.saidAt ?? ask.at) < recapped.at;

/** Whether the next message may need a note: only then is it worth to look what a recap has. */
export function noteMayCome(input: HookInput): boolean {
  try {
    const at = personSession(input);
    const last = at && readShown(shownFile(input, at));
    return Boolean(
      last && (last.due || last.left === undefined || (last.turns ?? 0) + 1 >= ONCE_TURNS),
    );
  } catch {
    return false;
  }
}

/**
 * What the agent is told when the person writes: the open items with their ids,
 * in at most ten lines and 800 characters, and once those that it left out after
 * the person wrote. Only when the open set is another one than at the last note, a
 * guess is about to expire, or the agent lost that note (`forgetNote`), and only
 * until the session's notes reach SESSION_CHARS; then a hidden item still gets
 * its one line.
 * `message` is the host's id of the message, so two plugin instances tell it once.
 * `recapped`: what the recap of a compaction tells in the same request, so that
 * the note does not tell it again.
 */
export function openAsksNote(
  input: HookInput,
  prompt: string | null | undefined,
  message?: string,
  recapped: Recapped | null = null,
): string | null {
  try {
    const at = typedByPerson(input, prompt);
    if (!at) return null;
    noteRule(input, prompt ?? "", message);
    const file = shownFile(input, at);
    const last = readShown(file);
    const again = message !== undefined && last?.message === message;
    if (last && prompt && !again) {
      if (typeof last.turns === "number") last.turns += 1;
      if (!ownWords(prompt).trim()) last.pasted = (last.pasted ?? 0) + 1;
      writeShown(file, { ...last, message });
    }
    // Before any read of the ledger, which an ordinary message must not pay for.
    // An earlier version left no `left`: what the rule for its rows hides is news.
    const once = saidOnce(input);
    const forgets = once && (last?.turns ?? 0) >= ONCE_TURNS;
    if (!last || again || (!last.due && !forgets && last.left !== undefined)) return null;
    const { spent = 0 } = last;
    const read = asksInSession(input.cwd, at.session);
    if (!read.ok) return null;
    const open = read.value.open.filter(({ brief }) => !brief);
    const expired = read.value.expired.filter(({ brief }) => !brief);
    const answered = expired.filter((ask) => ask.answered);
    const heard = new Set(last.left?.split(" "));
    const left = answered.filter((ask) => !heard.has(shortId(ask)));
    const told = open.map((ask) => ask.item).join(" ");
    // Said once, the agent is told of an item once; else of all when they changed.
    const knows = new Set(
      once ? last.told?.split(" ") : last.told === told ? open.map(({ item }) => item) : [],
    );
    const fresh = open.filter(
      (ask) => !knows.has(ask.item) && !(last.told === undefined && inRecap(ask, recapped)),
    );
    const all = recapped === "all";
    const news = all ? [] : open.some((ask) => ask.expiring) ? open : fresh;
    const also = once ? open.filter((ask) => !all && !news.includes(ask)) : null;
    const full = left.length || news.length ? noteOf(news, left, also) : null;
    const note = spent < SESSION_CHARS ? full : left.length ? shortNote(left) : null;
    writeShown(file, {
      ...last,
      // Only a guess and an old item change by themselves, with the messages of the person.
      due: open.some((ask) => ask.via === "text" || ask.aging),
      ...(once
        ? { turns: open.length ? Math.max(...open.map(({ passed = 0 }) => passed)) : null }
        : {}),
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

/**
 * The person took back their message of `since` (epoch ms) and all that came
 * after it: what was closed there is open again. When nobody can tell the time
 * (null), all that the agent's answers closed is. The ledger only grows, so new
 * rows say it, and every reader sees them.
 */
export function reopenSince(input: HookInput, since: number | null): void {
  try {
    const at = personSession(input);
    const read = at && sessionAskRows(input.cwd, at.session);
    if (!at || !read?.ok) return;
    const own = (row: StoredRow) => row.actor.session === at.session;
    const first = read.value.findIndex((row) => since !== null && Date.parse(row.at) >= since);
    const undone = first < 0 ? [] : read.value.slice(first);
    const { open, settled } = asksIn(read.value);
    const now = new Set(open.map(({ item }) => item));
    const back =
      since === null
        ? settled
        : asksIn(read.value.slice(0, Math.max(first, 0))).open.filter(({ item }) =>
            undone.some((row) => row.type === "needs.settled" && row.item === item && own(row)),
          );
    write(input, at, back.filter(({ item }) => !now.has(item)).map(reopenedRow));
  } catch {
    // Fail open: `workit catch-up --expired` still has what an answer closed.
  }
}

/** `asks` with the time at which an answer last said each: a list that only repeats one writes no row. */
export const withLastSaid = (input: HookInput, asks: readonly OpenAsk[]): OpenAsk[] => {
  const at = personSession(input);
  const last = (at && readShown(shownFile(input, at))?.last) ?? {};
  return asks.map((ask) => {
    const said = last[ask.item];
    return said && said > (ask.saidAt ?? ask.at) ? { ...ask, saidAt: said } : ask;
  });
};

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

/**
 * The recap at the start after a compaction told all that is open: no note says
 * it again. What the agent has not heard of being hidden still comes.
 */
export function toldByRecap(input: HookInput): void {
  try {
    const at = personSession(input);
    const file = at && shownFile(input, at);
    const last = file ? readShown(file) : null;
    if (!at || !file || !last) return;
    const read = asksInSession(input.cwd, at.session);
    if (!read.ok) return;
    writeShown(file, { ...last, told: read.value.open.map(({ item }) => item).join(" ") });
  } catch {
    // Fail open: the note tells it too.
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
      ...(saidOnce(input) ? { once: true } : {}),
    },
  ]);
  if (!stored.length) return null;
  const file = shownFile(input, at);
  writeShown(file, { ...readShown(file), due: true, turns: undefined });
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
    ).flatMap(({ item, text, given, labels }): Row[] => {
      if (!given.length) return [];
      // Also the item that came to these words.
      const asks = open.filter(
        (each) => each.item === item || askKey(each.text) === askKey(short(text)),
      );
      const picked = given.map((each) => chosen(String(each), labels));
      const answer = picked.every((each) => each !== null)
        ? picked.flat().map((label) => flat(label.replace(RECOMMENDED, "")))
        : [];
      return asks.map((ask) => ({
        ...settledRow(ask, "answered"),
        ...(answer.length ? { answer: short(answer.join(", ")) } : {}),
      }));
    });
    write(input, at, rows);
  } catch {
    // Fail open: the question stays.
  }
}
