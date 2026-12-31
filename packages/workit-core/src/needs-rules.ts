// The rules for what waits for the person (docs/specs/catch-up.md), and nothing
// else: ledger rows in, what is open out. No file, no clock but the one given and
// no import, so that a model (test/models/open-question.tla.ts) and later Rust
// can run them. The newest **Needs you** list of a session takes the place of its
// older one. No message, no time and no likeness of words closes a question, but for
// an answer that the person wrote on a quote of it (hooks/needs-you.ts).

/** What the rules read of a ledger row. */
export type AskRow = {
  type: string;
  at: string;
  actor: { host: string; session: string | null };
  [field: string]: unknown;
};

/** How it was found: the answer's own list or the host's question tool. `text`: a guess of an older version, never read any more. */
export type AskedVia = "list" | "tool" | "text";

/**
 * The question tool returned an answer or the person wrote one on a quote of it, `--done`, the agent's `Settled:` line, or
 * `left`: a newer list has it no more. `theirs`: the person does it themselves.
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
  recommend?: string;
  /** The piece of work that waits for the answer: a slice, a branch or an issue. */
  piece?: string;
  via: AskedVia;
  /** The words with which the agent closed it, in an answer's `Settled:` or `Yours:` line. */
  settled?: string;
  /** When that was. */
  settledAt?: string;
  /** When the newest list left it out. Not of an item that an older version hid: that stays hidden. */
  outAt?: string;
  /** The person does it by then: it comes back once, at `back`. */
  due?: string;
  back?: string;
  /** A click of the person in a panel closed it, or left it to them: another click may take that back. */
  clicked?: true;
};

export type Asks = {
  open: OpenAsk[];
  /** A newer list has it no more. The person sees those with `outAt` until they are settled; the agent hears of each once (`stillOut`). */
  left: OpenAsk[];
  /** What an agent's `Settled:` line closed, newest first: nobody but the agent says so, so it stays to be seen. */
  settled: OpenAsk[];
  /** What `--done` closed: shown nowhere, but `--reopen` finds it. */
  done: OpenAsk[];
  /** What the person does themselves: nothing waits for an answer, so it is listed only when asked for. */
  theirs: OpenAsk[];
  /** What an answer in the question tool or on a quote closed. */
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
export const byFact = (row: AskRow): boolean => settledBy(text(row.text) ?? "") !== null;

/** What a ledger row proves done: `#<pr>` merged, or a release tag that is out. */
const factOf = (row: AskRow): string | null => {
  if (row.observer !== "workit_cli") return null;
  if (row.type === "released") {
    const tag = String(row.tag);
    return /^\d/.test(tag) ? `v${tag}` : tag;
  }
  const merged =
    row.type === "pr.merged" ||
    (row.type === "pr.status" && row.state === "merged") ||
    (row.type === "delivery.verified" && row.expect === "merged");
  return merged && row.pr !== undefined ? `#${String(row.pr)}` : null;
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** A row that asks: an older version also kept guesses from an answer's text, which count for nothing. */
const asks = (row: AskRow): boolean => row.type === "needs.asked" && row.via !== "text";

export type Asked = Pick<OpenAsk, "item" | "text" | "recommend">;

/** Every item that `rows` (oldest first) ever asked, open or not, with its newest words and recommendation. */
export const askedIn = (rows: readonly AskRow[]): Asked[] => {
  const items = new Map<string, Asked>();
  for (const row of rows) {
    const [item, words] = [text(row.item), text(row.text)];
    if (!asks(row) || !item || !words) continue;
    const recommend = text(row.recommend) ?? (row.anew ? undefined : items.get(item)?.recommend);
    items.set(item, { item, text: words, ...(recommend ? { recommend } : {}) });
  }
  return [...items.values()];
};

/** `turns`: the messages of the person since it was last asked. The first after `parked` ones says that they are back: they read them only then. */
type Tracked = OpenAsk & {
  state: keyof Asks;
  facts: string[] | null;
  turns: number;
  parked: boolean;
  faded: Faded | null;
};

/**
 * An item from a version that stopped to show it after `limit` messages of the
 * person and wrote no row of that. `seen`: those messages, which that version
 * recorded; one of now has `keeps` and hides nothing.
 */
type Faded = { seen: number; limit: number };
/** Said once: 6. Before that, silent for 4, or for 2 when a list came after one of them. */
const FADES = { once: 6, alone: 4, listed: 2 };
/** A list of such a version, which wrote no row of what it lacked. */
const isOlderList = ({ via, by, once }: AskRow): boolean =>
  via === "list" && (by === undefined || (once === true && by === "list"));
const fadesOf = (row: AskRow): Faded | null => {
  if (row.once === true) return { seen: 0, limit: FADES.once };
  return row.by === undefined ? { seen: 0, limit: FADES.alone } : null;
};

const STATES = {
  answered: "answered",
  done: "done",
  said: "settled",
  left: "left",
  theirs: "theirs",
} as const satisfies Record<Settled, Tracked["state"]>;
const isSettled = (how: unknown): how is Settled => typeof how === "string" && how in STATES;

/** Where an item still waits for something: its answer, the agent's word on it, or the person's own act. */
const WAITS: ReadonlySet<Tracked["state"]> = new Set(["open", "left", "theirs"]);

const track = (rows: readonly AskRow[], now = Date.now()): Tracked[] => {
  const items = new Map<string, Tracked>();
  /** The last one that changed its state stands last. */
  const move = (ask: Tracked): void => {
    items.delete(ask.item);
    items.set(ask.item, ask);
  };
  /** What the person does by a day comes back when that is near, as if it was asked then. */
  const wake = (at: number): void => {
    for (const ask of items.values())
      if (ask.state === "theirs" && ask.back && Date.parse(ask.back) <= at)
        move({
          ...ask,
          state: "open",
          saidAt: ask.back,
          settled: undefined,
          settledAt: undefined,
          clicked: undefined,
          turns: 0,
          parked: false,
          faded: ask.faded && { ...ask.faded, seen: 0 },
        });
  };
  /** What an older version no longer showed stays out. Nobody is told: it was hidden long ago. */
  const fade = (ask: Tracked, faded: Faded): void => {
    ask.faded = faded;
    if (ask.state === "open" && faded.seen >= faded.limit) move({ ...ask, state: "left" });
  };
  const settle = (ask: Tracked, row: AskRow, how: Settled): void => {
    if (how === "left") {
      if (ask.state === "open" && ask.session === row.actor.session)
        move({ ...ask, state: "left", ...(row.keeps === true ? { outAt: row.at } : {}) });
      return;
    }
    // The agent's line says nothing against the person's own word.
    if (how === "said" && !WAITS.has(ask.state)) return;
    const clicked = row.by === "click" ? (true as const) : undefined;
    const closed: Tracked = {
      ...ask,
      state: STATES[how],
      settledAt: row.at,
      clicked,
      outAt: undefined,
    };
    if (how === "said") closed.settled = text(row.answer) ?? "";
    if (how === "theirs") {
      closed.settled = text(row.answer);
      // Listed again and theirs again: the day still holds, unless it came.
      const holds = ask.back !== undefined && Date.parse(ask.back) > Date.parse(row.at);
      closed.due = text(row.due) ?? (holds ? ask.due : undefined);
      closed.back = text(row.back) ?? (holds ? ask.back : undefined);
    }
    move(closed);
  };
  const open = (row: AskRow, item: string, words: string): void => {
    const old = items.get(item);
    const known = old && old.state !== "done" && old.state !== "answered" ? old : undefined;
    const [recommend, piece] = [text(row.recommend), text(row.piece) ?? known?.piece];
    const [due, back] = text(row.back)
      ? [text(row.due), text(row.back)]
      : [known?.back && known.due, known?.back];
    const ask: Tracked = {
      item,
      at: known?.at ?? row.at,
      ...(known ? { saidAt: row.at } : {}),
      host: known?.host ?? row.actor.host,
      session: text(row.session) ?? row.actor.session,
      text: words,
      ...(recommend ? { recommend } : {}),
      ...(piece ? { piece } : {}),
      ...(back ? { due, back } : {}),
      via: row.via === "tool" ? "tool" : "list",
      state: "open",
      facts: settledBy(words),
      turns: row.by === "park" ? -1 : 0,
      parked: row.by === "park",
      faded: fadesOf(row),
    };
    if (known?.state === "open") items.set(item, ask);
    else move(ask);
  };
  for (const row of rows) {
    wake(Date.parse(row.at));
    const [item, words] = [text(row.item), text(row.text)];
    if (row.type === "person.seen") {
      // A `!` line or the command for the catch-up answers nothing, so no `Settled:` line may come from it.
      if (row.answers === false) continue;
      for (const ask of [...items.values()].filter((each) => each.session === row.actor.session)) {
        ask.turns += 1;
        if (ask.faded && ask.state === "open" && row.keeps !== true)
          fade(ask, { ...ask.faded, seen: ask.faded.seen + 1 });
      }
    } else if (row.type === "needs.settled") {
      const ask = item && items.get(item);
      if (ask && isSettled(row.how)) settle(ask, row, row.how);
    } else if (row.type === "needs.asked") {
      if (!asks(row) || !item || !words) continue;
      const session = isOlderList(row) ? row.actor.session : undefined;
      for (const ask of [...items.values()].filter((each) => each.session === session))
        if (ask.item !== item && ask.turns > 0 && ask.faded?.limit === FADES.alone)
          fade(ask, { ...ask.faded, limit: FADES.listed });
      open(row, item, words);
    } else {
      const fact = factOf(row);
      for (const ask of fact ? [...items.values()] : []) {
        ask.facts = ask.facts && ask.facts.filter((each) => each !== fact);
        if (ask.facts?.length === 0 && WAITS.has(ask.state)) items.delete(ask.item);
      }
    }
  }
  wake(now);
  return [...items.values()];
};

/** The words of something that nobody decided yet, as the inside of a pattern. */
export const NOT_YET =
  "(?:not|\\p{L}+n['’]t)(?: \\p{L}+)? (?:yet|decided|settled|answered|resolved|sure|clear|known|chosen|done)|not yet|undecided|unanswered|pending|pendientes?|todavía|aún|pendentes?|não (?:est(?:á|ão)|foi|foram|decidid[oa]s?|resolvid[oa]s?|respondid[oa]s?)|ainda";
/** "none, all open": words that speak against the line that they stand in. "Open source" and "MIT, not Apache" are answers. */
const DOUBT = new RegExp(
  `(?<!\\p{L})(?:${NOT_YET}|(?:still |un)?open(?![- ]source)|none|nothing|wait(?:s|ing)?|abiert[oa]s?|ningun[oa]?|ningún|nada|sigue[n]?|faltan?|no est[áa]n?|abert[oa]s?|nenhuma?|faltam)(?!\\p{L})`,
  "iu",
);

/**
 * Whether a closed ask is one to look at: closed since `since` (epoch ms), or by
 * words that say themselves that it is not. The form alone closes; these words
 * only help to find a wrong one, so a language they lack loses nothing else.
 */
export const worthALook = ({ settled = "", settledAt = "" }: OpenAsk, since: number): boolean =>
  Date.parse(settledAt) >= since || DOUBT.test(settled);

const plain = ({
  state: _s,
  facts: _f,
  turns: _t,
  parked: _p,
  faded: _d,
  ...ask
}: Tracked): OpenAsk => ask;

/** What is open after `rows` (oldest first), in the order it was first asked, and what became of the rest, the last first. */
export const asksIn = (rows: readonly AskRow[], now = Date.now()): Asks => {
  const all = track(rows, now);
  const those = (state: Tracked["state"]): OpenAsk[] =>
    all.filter((ask) => ask.state === state).map(plain);
  return {
    open: those("open"),
    left: those("left"),
    settled: those("settled").toReversed(),
    done: those("done").toReversed(),
    theirs: those("theirs").toReversed(),
    answered: those("answered").toReversed(),
  };
};

/**
 * What a whole list of `session` that has the items `said` leaves out of what was
 * open before it: the newest list takes the place of the older one. What was
 * parked while the person was away stays until they had a chance to read it.
 */
export const leftOut = (
  rows: readonly AskRow[],
  session: string,
  said: ReadonlySet<string>,
): OpenAsk[] =>
  track(rows)
    .filter(
      (ask) =>
        ask.state === "open" &&
        ask.session === session &&
        (ask.turns > 0 || !ask.parked) &&
        !said.has(ask.item),
    )
    .map(plain);

/** What the newest lists left out and nobody settled: the person sees it, whoever was told. */
export const leftToSee = ({ left }: Pick<Asks, "left">): OpenAsk[] =>
  left.filter(({ outAt }) => outAt !== undefined);

/** Names one time that an item fell out: when it does so again, that is news. */
export const outKey = ({ item, outAt }: OpenAsk): string => `${item}@${outAt}`;

/** Of what fell out, that of which the agent was not told: `told` has the `outKey` of the others. */
export const stillOut = (from: Pick<Asks, "left">, told: readonly string[]): OpenAsk[] =>
  leftToSee(from).filter((ask) => !told.includes(outKey(ask)));

/** The items of `session` that its `Settled:` or `Yours:` line may close: those the person wrote after. */
export const settledItems = (
  rows: readonly AskRow[],
  session: string,
  ids: readonly string[],
): OpenAsk[] =>
  track(rows)
    .filter(
      (ask) =>
        WAITS.has(ask.state) &&
        ask.session === session &&
        ask.turns > 0 &&
        ids.includes(shortId(ask)),
    )
    .map(plain);

/** The items that a merge or a release may settle. */
export const mayBeFact = ({ open, left, theirs }: Asks): boolean =>
  [...open, ...left, ...theirs].some((ask) => settledBy(ask.text) !== null);

/** The row that closes `ask`: `session` is the one that asked, whoever closes it. */
export const settledRow = (ask: Pick<OpenAsk, "item" | "session">, how: Settled) => ({
  type: "needs.settled",
  item: ask.item,
  session: ask.session,
  how,
  // An older version hid what it left out, and its rows lack this.
  ...(how === "left" ? { keeps: true } : {}),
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
  // An older version takes any other word for a whole list, which hides what it lacks.
  by: "other",
  ...(ask.back ? { due: ask.due, back: ask.back } : {}),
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
