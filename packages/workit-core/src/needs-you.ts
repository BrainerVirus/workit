// What waits for the person (docs/specs/catch-up.md): questions and to-dos as
// `needs.asked` and `needs.settled` ledger rows. needs-rules.ts says what is still
// open; this reads and writes the rows. The hooks write most of them
// (hooks/needs-you.ts); `workit catch-up` shows what is open and closes one with `--done`.
import { appendObserved, type LedgerActor, type LedgerResult } from "./ledger";
import { askRows, sessionAskRows } from "./ledger-queries";
import { asksIn, mayBeFact, reopenedRow, settledRow, type Asks, type OpenAsk } from "./needs-rules";

export * from "./needs-rules";

/** An agent's old words come back as a quote: no tag, no line of its own. */
export const quoted = (text: string): string =>
  text.replace(/\s+/g, " ").replaceAll("<", "‹").replaceAll(">", "›").replaceAll('"', "'");

/** What a click on a question quotes into the message box: the recommendation has a line of its own. */
export const quoteOf = (question: string, advice: string): string =>
  advice ? `${question}\n${advice}` : question;
/** The question of such a quote. */
export const quotedQuestion = (quote: string): string => quote.split("\n", 1)[0];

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

/**
 * What waits for the person, and what became of the rest: of `session`, or with null of
 * every session of this repository. What a list left out comes from every session in both:
 * the person may never go back to the one that asked.
 */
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
      left: all.left.filter((ask) => ask.outAt || session === null || ask.session === session),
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
  return mayBeFact(asks) ? readAsks(cwd, session) : { ok: true, value: asks };
};

/** What waits in `session`, for a hook. */
export const waitingInSession = (cwd: string, session: string): LedgerResult<OpenAsk[]> => {
  const read = asksInSession(cwd, session);
  return read.ok ? { ok: true, value: read.value.open } : read;
};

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
