// What waits for the person (docs/specs/catch-up.md): questions and to-dos as
// `needs.asked` and `needs.settled` ledger rows, and what is still open, worked
// out from them at each read. The hooks write the rows (hooks/needs-you.ts);
// `workit catch-up` shows what is open and closes one with `--done`.
import { appendObserved, type LedgerActor, type LedgerResult, type StoredRow } from "./ledger";
import { askRows, sessionAskRows } from "./ledger-queries";

/** How it was found: the answer's own list, the host's question tool, or read from its text (unsure). */
export type AskedVia = "list" | "tool" | "text";

/**
 * The question tool returned an answer, `--done`, the agent's `Settled:` line, or a
 * list left it out: then it is only hidden. `theirs`: the person does it themselves.
 * An older version reads that as closed.
 */
type Settled = "answered" | "done" | "said" | "left" | "theirs";

export type OpenAsk = {
  /** The same for every row of one question, also when its words change. */
  item: string;
  /** When it was first asked. */
  at: string;
  /** When it was asked again, the last time. */
  saidAt?: string;
  host: string;
  session: string | null;
  text: string;
  /** What it said before, the first words first. */
  before?: string[];
  recommend?: string;
  /** The piece of work that waits for the answer: a slice, a branch or an issue. */
  piece?: string;
  via: AskedVia;
  /** The person wrote to the session after it was last asked. */
  personWrote: boolean;
  /** A guess from the text that is hidden from the person's next message on, unless an answer repeats it. */
  expiring: boolean;
  /** Left out of the agent's list after the person wrote: probably answered. */
  answered?: true;
  /** Said once (hooks/said-once.ts): the messages of the person since it was last asked. */
  passed?: number;
  /** The words with which the agent closed it, in an answer's `Settled:` or `Yours:` line. */
  settled?: string;
  /** When that was. */
  settledAt?: string;
  /** When it was hidden: left out, forgotten, or a guess that expired. */
  hiddenAt?: string;
  /** The person does it by then: it comes back once, at `back`. */
  due?: string;
  back?: string;
  /** A click of the person in a panel closed it, or left it to them: another click may take that back. */
  clicked?: true;
  /** From an earlier version: more messages of the person alone may hide it. */
  aging?: true;
};

export type Asks = {
  open: OpenAsk[];
  /** Not shown, only counted: the probably answered ones, and guesses that no answer repeated. Newest first. */
  expired: OpenAsk[];
  /** What an agent's `Settled:` line closed, newest first: nobody but the agent says so, so it stays to be seen. */
  settled: OpenAsk[];
  /** What `--done` closed: shown nowhere, but `--reopen` finds it. */
  done: OpenAsk[];
  /** What the person does themselves: nothing waits for an answer, so it is listed only when asked for. */
  theirs: OpenAsk[];
  /** What the question tool's answer closed. */
  answered: OpenAsk[];
};

/** The rows of one answer are written one after the other, no further apart than this. */
const TOGETHER_MS = 1000;
/** The last asked first, so that a limit drops the oldest. What one answer asked keeps its order. */
export const lastAskedFirst = (asks: readonly OpenAsk[]): OpenAsk[] => {
  const lastAsked = ({ saidAt, at }: OpenAsk): string => saidAt ?? at;
  const answers: OpenAsk[][] = [];
  let before = Number.NEGATIVE_INFINITY;
  for (const ask of asks.toSorted((a, b) => lastAsked(a).localeCompare(lastAsked(b)))) {
    const at = Date.parse(lastAsked(ask));
    if (at - before > TOGETHER_MS) answers.push([]);
    answers.at(-1)?.push(ask);
    before = at;
  }
  return answers.toReversed().flat();
};

/** What shows an ask and what `--done` takes: the start of its item. */
export const shortId = (ask: Pick<OpenAsk, "item">): string => ask.item.slice(0, 6);

/** An agent's old words come back as a quote: no tag, no line of its own. */
export const quoted = (text: string): string =>
  text.replace(/\s+/g, " ").replaceAll("<", "‹").replaceAll(">", "›").replaceAll('"', "'");

/** `text` in its pieces: what stands between two equal runs of backticks is `code`. */
const withCode = (text: string): { code: boolean; text: string; ticks: string }[] => {
  const parts = text.split(/(`+)/);
  const last = new Map(parts.map((part, at) => [at % 2 ? part : "", at]));
  const pieces: { code: boolean; text: string; ticks: string }[] = [];
  for (let at = 0; at < parts.length; at++) {
    const ticks = at % 2 ? parts[at] : "";
    const end = ticks && last.get(ticks)! > at ? parts.indexOf(ticks, at + 1) : -1;
    if (end > 0) pieces.push({ code: true, text: parts.slice(at + 1, end).join(""), ticks });
    else pieces.push({ code: false, text: parts[at], ticks: "" });
    if (end > 0) at = end;
  }
  return pieces;
};

/** Stands for a piece of code or an address while the words around it change. */
const HELD = "\uE000";
const ADDRESS = /\uE000|https?:\/\/[^\s)<>"]*[^\s)<>"*.,;:!?]/g;
/**
 * A mark at a word's edge and its partner; what is between them has none of its
 * kind. What stands around them is looked at once a pair is found: at every
 * mark it made a long run of them slow.
 */
const EMPHASIS =
  /(?<![^\s*_~([{"'“‘¿¡—–:,;])(\*{1,3}|_{1,2}|~~)(?!\1)(?=[\p{L}\p{N}"'“‘([¿¡#*_~\uE000])((?:(?!\1)[^*\n]){0,300})(?<![\s*/])(?<!\1)\1(?!\1)(?![^\s*_~.,;:!?)\]}"'”’…—–])(?!\.[\p{L}\d])/gu;
/** One word between `__` is a name (`__init__`), and between `_` or `*` a path when it has a slash or a dot. */
const isName = (mark: string, inner: string): boolean =>
  !/\s/.test(inner) && (mark === "__" || (mark.length === 1 && /[/\\.]\S/.test(inner)));
/** The letters around a pair that are looked at. */
const NEAR = 99;
/** The word goes on with a slash before or after the pair: a path (`/tmp/_work_/x`). */
const inPath = (text: string, from: number, to: number): boolean =>
  /\/\S*$/.test(text.slice(Math.max(0, from - NEAR), from)) ||
  /^[^\s/]*\//.test(text.slice(to, to + NEAR));

/**
 * `text` without its emphasis. Code, addresses, globs, paths and names stay as
 * they are; `code` says how a piece of code comes back, `words` changes the rest.
 */
export const unemphasized = (
  text: string,
  code: (inner: string, ticks: string) => string,
  words: (rest: string) => string = (rest) => rest,
): string => {
  const held: string[] = [];
  const hold = (piece: string): string => {
    held.push(piece);
    return HELD;
  };
  // In one pass, so that what is held comes back in its order.
  let rest = withCode(text)
    .map((piece) =>
      piece.code ? hold(code(piece.text, piece.ticks)) : piece.text.replace(ADDRESS, hold),
    )
    .join("");
  // The second pass has what stood inside another one.
  for (let pass = 0; pass < 2; pass++)
    rest = rest.replace(EMPHASIS, (all, mark: string, inner: string, at: number, whole: string) =>
      isName(mark, inner) || inPath(whole, at, at + all.length) ? all : inner,
    );
  let nth = 0;
  return words(rest).replaceAll(HELD, () => held[nth++] ?? "");
};

/** Words for the person's eyes: no Markdown marks, and code as it was typed, without its backticks. */
export const readable = (text: string, words?: (rest: string) => string): string =>
  unemphasized(
    text,
    (inner) => inner,
    (rest) => {
      const linked = rest.replace(/\[([^\][]{1,200})\]\(\uE000\)/g, `$1 (${HELD})`);
      return words ? words(linked) : linked;
    },
  );

/** After this many messages of the person that no answer met with it again, a guess from the text is hidden at the next one. */
const UNSURE_TURNS = 2;

const LEAD =
  "(?:please |ok to |okay to |(?:can|could|may|shall|should) (?:i|we|you) |(?:puedo|podemos) )?";
const NOW = "(?: (?:now|today|ahora|hoy))?[.?! ]*$";
const PR = "(?:(?:pr|mr|pull request|merge request) ?)?[#!]?";
const ONLY_MERGE = new RegExp(
  `^¿?${LEAD}(?:merge|land|mergear|fusionar)(?: the)? (${PR}\\d+(?:(?:, | and | y |, and )${PR}\\d+)*)${NOW}`,
  "i",
);
const ONLY_RELEASE = new RegExp(
  `^¿?${LEAD}(?:release|publish|ship|tag|publicar|lanzar)(?: (?:the )?(?:version|release|versión))? ([\\w./-]*\\d+\\.\\d+\\.\\d+(?:-[\\w.]*\\w)?)${NOW}`,
  "i",
);

/** The facts that settle an ask to merge or release what it names and nothing else; null for any other. */
const settledBy = (text: string): string[] | null => {
  const merge = ONLY_MERGE.exec(text)?.[1];
  if (merge) return (merge.match(/\d+/g) ?? []).map((pr) => `#${pr}`);
  const release = ONLY_RELEASE.exec(text)?.[1];
  return release ? [/^\d/.test(release) ? `v${release}` : release] : null;
};

/** Whether a merge or a release may settle what this `needs.asked` row asks. */
export const byFact = (row: StoredRow): boolean => settledBy(text(row.text) ?? "") !== null;

/** What a ledger row proves done: `#<pr>` merged, or a release tag that is out. */
const factOf = (row: StoredRow): string | null => {
  if (row.observer !== "workit_cli") return null;
  if (row.type === "released") {
    const tag = String(row.tag);
    return /^\d/.test(tag) ? `v${tag}` : tag;
  }
  const merged =
    row.type === "pr.merged" ||
    (row.type === "pr.status" && row.state === "merged") ||
    (row.type === "delivery.verified" && row.expect === "merged");
  return merged && row.pr !== undefined ? `#${row.pr}` : null;
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const viaOf = (value: unknown): AskedVia => (value === "list" || value === "tool" ? value : "text");

export type Asked = Pick<OpenAsk, "item" | "text" | "recommend">;

/** Every item that `rows` (oldest first) ever asked, open or not, with its newest words and recommendation. */
export const askedIn = (rows: readonly StoredRow[]): Asked[] => {
  const items = new Map<string, Asked>();
  for (const row of rows) {
    const [item, words] = [text(row.item), text(row.text)];
    if (row.type !== "needs.asked" || !item || !words) continue;
    const recommend = text(row.recommend) ?? (row.anew ? undefined : items.get(item)?.recommend);
    items.set(item, { item, text: words, ...(recommend ? { recommend } : {}) });
  }
  return [...items.values()];
};

/**
 * Where an ask came from. `list`: a whole "Needs you" list, which has all that is
 * open; `other`: a list under another heading, or one that was cut off. `park`:
 * the person had not read it when they next wrote.
 */
export type AskSource = AskedVia | "other" | "park";

/**
 * `turns`: the messages of the person since it was last asked. `later`: a list
 * came after one of them. `old`: written by a version that kept no row of a
 * list that repeated it unchanged.
 */
type Tracked = OpenAsk & { facts: string[] | null; turns: number; later: boolean; old: boolean };

/** An old ask that is silent for so long is taken as answered, with a later list and without one. */
const OLD_TURNS = { list: 2, none: 4 };
const stale = ({ old, via, turns, later }: Tracked): boolean =>
  old && via !== "text" && turns >= (later ? OLD_TURNS.list : OLD_TURNS.none);

/**
 * An item that is said once is hidden when nobody closed or repeated it during
 * so many messages of the person: of 242 listed items one was still repeated
 * after 6, none after 10 (docs/specs/say-once.md).
 */
export const ONCE_TURNS = 6;
const forgotten = ({ passed, via }: Tracked): boolean =>
  via !== "text" && (passed ?? 0) >= ONCE_TURNS;

const track = (rows: readonly StoredRow[], now = Date.now()) => {
  const expired = new Map<string, Tracked>();
  const open = new Map<string, Tracked>();
  const settled = new Map<string, Tracked>();
  const done = new Map<string, Tracked>();
  const theirs = new Map<string, Tracked>();
  const answered = new Map<string, Tracked>();
  /** What the person does by a day comes back when that is near, as if it was asked then. */
  const wake = (at: number): void => {
    for (const ask of theirs.values()) {
      if (!ask.back || Date.parse(ask.back) > at) continue;
      theirs.delete(ask.item);
      open.set(ask.item, {
        ...ask,
        saidAt: ask.back,
        settled: undefined,
        settledAt: undefined,
        clicked: undefined,
        personWrote: false,
        turns: 0,
        ...(ask.passed === undefined ? {} : { passed: 0 }),
      });
    }
  };
  for (const row of rows) {
    wake(Date.parse(row.at));
    const item = text(row.item);
    const hide = (ask: Tracked): void => {
      open.delete(ask.item);
      expired.set(ask.item, { ...ask, hiddenAt: row.at });
    };
    const fold = (ask: Tracked): void => hide({ ...ask, expiring: false, answered: true });
    const own = (ask: Tracked): boolean => ask.session === row.actor.session;
    if (row.type === "person.seen") {
      for (const ask of open.values()) {
        if (ask.session !== row.actor.session) continue;
        ask.turns += 1;
        ask.personWrote = ask.turns > 0;
        if (ask.passed !== undefined) ask.passed += 1;
        if (stale(ask) || forgotten(ask)) fold(ask);
        ask.expiring = ask.via === "text" && ask.turns === UNSURE_TURNS;
        if (ask.via !== "text" || ask.turns <= UNSURE_TURNS) continue;
        hide(ask);
      }
      for (const ask of theirs.values()) if (own(ask)) ask.turns += 1;
    } else if (row.type === "needs.settled") {
      if (!item) continue;
      const ask = open.get(item);
      if (row.how === "left") {
        if (ask && own(ask)) fold(ask);
        continue;
      }
      const closed = ask ?? expired.get(item) ?? theirs.get(item);
      if (row.how === "done") {
        const known = closed ?? settled.get(item);
        if (known) {
          const clicked = row.by === "click" ? true : undefined;
          done.set(item, { ...known, expiring: false, settledAt: row.at, clicked });
        }
      }
      if (row.how === "answered" && closed) answered.set(item, { ...closed, expiring: false });
      const known = closed ?? settled.get(item) ?? done.get(item);
      settled.delete(item);
      theirs.delete(item);
      if (row.how === "theirs" && known) {
        // Listed again and theirs again: the day still holds, unless it came.
        const kept = known.back && Date.parse(known.back) > Date.parse(row.at) ? known : null;
        const { due = kept?.due, back = kept?.back } = { due: text(row.due), back: text(row.back) };
        theirs.set(item, {
          ...known,
          expiring: false,
          answered: undefined,
          hiddenAt: undefined,
          settled: text(row.answer),
          settledAt: row.at,
          due,
          back,
          clicked: row.by === "click" ? true : undefined,
        });
        done.delete(item);
      }
      if (row.how === "said" && closed)
        settled.set(item, {
          ...closed,
          expiring: false,
          settled: text(row.answer) ?? "",
          settledAt: row.at,
        });
      open.delete(item);
      expired.delete(item);
    } else if (row.type === "needs.asked") {
      const words = text(row.text);
      if (!item || !words) continue;
      const recommend = text(row.recommend);
      const known = open.get(item) ?? expired.get(item) ?? settled.get(item) ?? theirs.get(item);
      const piece = text(row.piece) ?? known?.piece;
      const before = [known?.before ?? [], known ? known.text : []]
        .flat()
        .filter((old, at, all) => old !== words && all.indexOf(old) === at);
      expired.delete(item);
      settled.delete(item);
      done.delete(item);
      theirs.delete(item);
      answered.delete(item);
      if (row.via === "list" && (row.by ?? "list") === "list")
        for (const ask of open.values())
          if (ask.turns > 0 && ask.item !== item && own(ask)) {
            ask.later = true;
            if (stale(ask)) fold(ask);
          }
      open.set(item, {
        item,
        at: known?.at ?? row.at,
        ...(known ? { saidAt: row.at } : {}),
        host: known?.host ?? row.actor.host,
        session: text(row.session) ?? row.actor.session,
        text: words,
        ...(before.length ? { before } : {}),
        ...(recommend ? { recommend } : {}),
        ...(piece ? { piece } : {}),
        ...(known?.back ? { due: known.due, back: known.back } : {}),
        ...(text(row.back) ? { due: text(row.due), back: text(row.back) } : {}),
        via: viaOf(row.via),
        personWrote: false,
        expiring: false,
        facts: settledBy(words),
        ...(row.once === true ? { passed: 0 } : {}),
        turns: row.by === "park" ? -1 : 0,
        later: false,
        old: row.by === undefined,
      });
    } else {
      const fact = factOf(row);
      for (const ask of fact ? [...open.values(), ...expired.values(), ...theirs.values()] : []) {
        ask.facts = ask.facts && ask.facts.filter((each) => each !== fact);
        if (ask.facts?.length !== 0) continue;
        open.delete(ask.item);
        expired.delete(ask.item);
        theirs.delete(ask.item);
      }
    }
  }
  wake(now);
  return { open, expired, settled, done, theirs, answered };
};

/** "none, all open": words that speak against the line that they stand in. "Open source" and "MIT, not Apache" are answers. */
const DOUBT =
  /(?<!\p{L})(?:(?:still |un)?open(?![- ]source)|(?:not|\p{L}+n['’]t)(?: \p{L}+)? (?:yet|decided|settled|answered|resolved|sure|clear|known|chosen|done)|not yet|none|nothing|undecided|unanswered|pending|wait(?:s|ing)?|abiert[oa]s?|pendientes?|ningun[oa]?|ningún|nada|todavía|aún|sigue[n]?|faltan?|no est[áa]n?|abert[oa]s?|pendentes?|nenhuma?|não (?:est(?:á|ão)|foi|foram|decidid[oa]s?|resolvid[oa]s?|respondid[oa]s?)|ainda|faltam)(?!\p{L})/iu;

/**
 * Whether a closed ask is one to look at: closed since `since` (epoch ms), or by
 * words that say themselves that it is not. The form alone closes; these words
 * only help to find a wrong one, so a language they lack loses nothing else.
 */
export const worthALook = ({ settled = "", settledAt = "" }: OpenAsk, since: number): boolean =>
  Date.parse(settledAt) >= since || DOUBT.test(settled);

/** What is open after `rows` (oldest first), in the order it was first asked, and what is no longer shown. */
export const asksIn = (rows: readonly StoredRow[], now = Date.now()): Asks => {
  const { open, expired, settled, done, theirs, answered } = track(rows, now);
  const plain = (asks: typeof open): OpenAsk[] =>
    [...asks.values()].map(
      ({ facts: _facts, turns: _turns, later: _later, old, ...ask }): OpenAsk =>
        old && !ask.answered && ask.via !== "text" ? { ...ask, aging: true } : ask,
    );
  return {
    open: plain(open),
    expired: plain(expired).toSorted((a, b) => b.at.localeCompare(a.at)),
    settled: plain(settled).toReversed(),
    done: plain(done).toReversed(),
    theirs: plain(theirs).toReversed(),
    answered: plain(answered).toReversed(),
  };
};

/** After so many messages of the person "nothing needs you" is believed; a list that leaves an item out, after one. */
export const NOTHING_TURNS = 2;

/** The messages of the person since the oldest open ask of `session` was last asked; null when none is open. */
export const turnsOpen = (rows: readonly StoredRow[], session: string): number | null => {
  const own = [...track(rows).open.values()].filter((ask) => ask.session === session);
  return own.length ? Math.max(...own.map(({ turns }) => turns)) : null;
};

/** The items of `session` that its `Settled:` or `Yours:` line may close: those the person wrote after. */
export const settledItems = (
  rows: readonly StoredRow[],
  session: string,
  ids: readonly string[],
): OpenAsk[] => {
  const { open, expired, theirs } = track(rows);
  return [...open.values(), ...expired.values(), ...theirs.values()].filter(
    (ask) => ask.session === session && ask.turns > 0 && ids.includes(shortId(ask)),
  );
};

/**
 * What an answer of `session` says of the items that were open before it, when
 * the person wrote since they were last asked: `kept` are asked again (`said`),
 * `left` are left out, so probably answered. `pasted`: how many of the person's
 * messages were only a pasted text, which answers nothing. `says`: a whole list,
 * that nothing waits, or neither, which leaves nothing out.
 */
export const listedItems = (
  rows: readonly StoredRow[],
  session: string,
  said: ReadonlySet<string>,
  { says, pasted }: { says: "list" | "nothing" | null; pasted: number },
): { kept: (OpenAsk & { old: boolean })[]; left: OpenAsk[] } => {
  const wrote = [...track(rows).open.values()].filter(
    (ask) => ask.session === session && ask.turns > 0,
  );
  const enough = says === "list" ? 1 : NOTHING_TURNS;
  const left = says
    ? wrote.filter(({ item, turns }) => !said.has(item) && turns - pasted >= enough)
    : [];
  // A pasted text is counted once: what it leaves open starts anew.
  const anew = says !== null && pasted > 0;
  const kept = wrote.filter((ask) => said.has(ask.item) || (anew && !left.includes(ask)));
  return { kept, left };
};

/** What waits for the person, and what is no longer shown: of `session`, or with null of every session of this repository. */
export const readAsks = (cwd: string, session: string | null): LedgerResult<Asks> => {
  const rows = askRows(cwd);
  if (!rows.ok) return rows;
  const all = asksIn(rows.value);
  const own = (asks: OpenAsk[]) =>
    session === null ? asks : asks.filter((ask) => ask.session === session);
  return {
    ok: true,
    value: {
      open: own(all.open),
      expired: own(all.expired),
      settled: own(all.settled),
      done: own(all.done),
      theirs: own(all.theirs),
      answered: own(all.answered),
    },
  };
};

/** What waits for the person. */
export const waitingForPerson = (cwd: string, session: string | null): LedgerResult<OpenAsk[]> => {
  const read = readAsks(cwd, session);
  return read.ok ? { ok: true, value: read.value.open } : read;
};

/** `readAsks` of one session, for a hook: merges and releases are read only when one could settle an ask. */
export const asksInSession = (cwd: string, session: string): LedgerResult<Asks> => {
  const rows = sessionAskRows(cwd, session);
  if (!rows.ok) return rows;
  const asks = asksIn(rows.value);
  return [...asks.open, ...asks.theirs].some((ask) => settledBy(ask.text))
    ? readAsks(cwd, session)
    : { ok: true, value: asks };
};

/** What waits in `session`, for a hook. */
export const waitingInSession = (cwd: string, session: string): LedgerResult<OpenAsk[]> => {
  const read = asksInSession(cwd, session);
  return read.ok ? { ok: true, value: read.value.open } : read;
};

/** The row that closes `ask`: `session` is the one that asked, whoever closes it. */
export const settledRow = (ask: Pick<OpenAsk, "item" | "session">, how: Settled) => ({
  type: "needs.settled",
  item: ask.item,
  session: ask.session,
  how,
});

/** The row that opens `ask` again as it was: `session` is the one that asked, whoever opens it. */
export const reopenedRow = (ask: OpenAsk) => ({
  type: "needs.asked",
  item: ask.item,
  session: ask.session,
  text: ask.text,
  ...(ask.recommend ? { recommend: ask.recommend } : {}),
  ...(ask.piece ? { piece: ask.piece } : {}),
  via: ask.via,
  // One item and no whole list, which would hide what it lacks.
  by: "other",
  ...(ask.back ? { due: ask.due, back: ask.back } : {}),
  ...(ask.passed === undefined ? {} : { once: true }),
});

/** The start of the next day (epoch ms), when nobody is up any more and nobody is yet. */
const nextDay = (now: number): number => {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 5).getTime();
};

/** The row of a click on "Later": what came back for its day comes back the next day, else it is left without one. */
export const laterRow = (ask: Pick<OpenAsk, "item" | "session" | "back">, now = Date.now()) => {
  const back = ask.back === undefined ? null : new Date(nextDay(now)).toISOString();
  return {
    ...settledRow(ask, "theirs"),
    by: "click",
    ...(back === null ? {} : { due: back, back }),
  };
};

const DAY_MS = 86_400_000;

/**
 * The row that leaves `ask` to the person, who does it themselves. With `due`
 * (epoch ms) it comes back once: a day before, or after half of a shorter time.
 */
export const theirsRow = (
  ask: Pick<OpenAsk, "item" | "session">,
  due: number | null = null,
  now = Date.now(),
) => ({
  ...settledRow(ask, "theirs"),
  ...(due === null
    ? {}
    : {
        due: new Date(due).toISOString(),
        back: new Date(due - Math.min(DAY_MS, (due - now) / 2)).toISOString(),
      }),
});

/** `--reopen`: it still waits, whatever closed it. */
export const reopenAsk = (
  cwd: string,
  actor: LedgerActor,
  ask: OpenAsk,
): LedgerResult<Record<string, unknown>> => appendObserved(cwd, { ...reopenedRow(ask), actor });

/** `--done`: the person or the agent says that it no longer waits. */
export const settleAsk = (
  cwd: string,
  actor: LedgerActor,
  ask: OpenAsk,
  /** A click in a panel did it. */
  by?: "click",
): LedgerResult<Record<string, unknown>> =>
  appendObserved(cwd, { ...settledRow(ask, "done"), ...(by ? { by } : {}), actor });
