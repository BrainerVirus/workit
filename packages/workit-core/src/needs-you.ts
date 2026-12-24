// What waits for the person (docs/specs/catch-up.md): questions and to-dos as
// `needs.asked` and `needs.settled` ledger rows, and what is still open, worked
// out from them at each read. The hooks write the rows (hooks/needs-you.ts);
// `workit catch-up` shows what is open and closes one with `--done`.
import { appendObserved, type LedgerActor, type LedgerResult, type StoredRow } from "./ledger";
import { askRows, sessionAskRows } from "./ledger-queries";

/** How it was found: the answer's own list, the host's question tool, or read from its text (unsure). */
export type AskedVia = "list" | "tool" | "text";

/** The question tool returned an answer, or `--done`. */
type Settled = "answered" | "done";

export type OpenAsk = {
  /** The same for every row of one question, also when its words change. */
  item: string;
  /** When it was first asked. */
  at: string;
  host: string;
  session: string | null;
  text: string;
  recommend?: string;
  /** The piece of work that waits for the answer: a slice, a branch or an issue. */
  piece?: string;
  via: AskedVia;
  /** The person wrote to the session after it was last asked. */
  personWrote: boolean;
  /** A guess from the text that is hidden from the person's next message on, unless an answer repeats it. */
  expiring: boolean;
};

export type Asks = {
  open: OpenAsk[];
  /** Guesses no answer repeated, newest first. */ expired: OpenAsk[];
};

/** What shows an ask and what `--done` takes: the start of its item. */
export const shortId = (ask: Pick<OpenAsk, "item">): string => ask.item.slice(0, 6);

/** An agent's old words come back as a quote: no tag, no line of its own. */
export const quoted = (text: string): string =>
  text.replace(/\s+/g, " ").replaceAll("<", "‹").replaceAll(">", "›").replaceAll('"', "'");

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

export type Asked = Pick<OpenAsk, "item" | "text">;

/** Every item that `rows` (oldest first) ever asked, open or not, with its newest words. */
export const askedIn = (rows: readonly StoredRow[]): Asked[] => {
  const items = new Map<string, Asked>();
  for (const row of rows) {
    const [item, words] = [text(row.item), text(row.text)];
    if (row.type === "needs.asked" && item && words) items.set(item, { item, text: words });
  }
  return [...items.values()];
};

/** What is open after `rows` (oldest first), in the order it was first asked, and the guesses that expired. */
export const asksIn = (rows: readonly StoredRow[]): Asks => {
  const expired = new Map<string, OpenAsk & { facts: string[] | null; turns: number }>();
  const open = new Map<string, OpenAsk & { facts: string[] | null; turns: number }>();
  for (const row of rows) {
    const item = text(row.item);
    if (row.type === "person.seen") {
      for (const ask of open.values()) {
        if (ask.session !== row.actor.session) continue;
        ask.personWrote = true;
        ask.turns += 1;
        ask.expiring = ask.via === "text" && ask.turns === UNSURE_TURNS;
        if (ask.via !== "text" || ask.turns <= UNSURE_TURNS) continue;
        open.delete(ask.item);
        expired.set(ask.item, ask);
      }
    } else if (row.type === "needs.settled") {
      if (!item) continue;
      open.delete(item);
      expired.delete(item);
    } else if (row.type === "needs.asked") {
      const words = text(row.text);
      if (!item || !words) continue;
      const recommend = text(row.recommend);
      const known = open.get(item) ?? expired.get(item);
      const piece = text(row.piece) ?? known?.piece;
      expired.delete(item);
      open.set(item, {
        item,
        at: known?.at ?? row.at,
        host: row.actor.host,
        session: row.actor.session,
        text: words,
        ...(recommend ? { recommend } : {}),
        ...(piece ? { piece } : {}),
        via: viaOf(row.via),
        personWrote: false,
        expiring: false,
        facts: settledBy(words),
        turns: 0,
      });
    } else {
      const fact = factOf(row);
      for (const ask of fact ? [...open.values(), ...expired.values()] : []) {
        ask.facts = ask.facts && ask.facts.filter((each) => each !== fact);
        if (ask.facts?.length !== 0) continue;
        open.delete(ask.item);
        expired.delete(ask.item);
      }
    }
  }
  const plain = (asks: typeof open): OpenAsk[] =>
    [...asks.values()].map(({ facts: _facts, turns: _turns, ...ask }) => ask);
  return {
    open: plain(open),
    expired: plain(expired).toSorted((a, b) => b.at.localeCompare(a.at)),
  };
};

/** What waits for the person, and the expired guesses: of `session`, or with null of every session of this repository. */
export const readAsks = (cwd: string, session: string | null): LedgerResult<Asks> => {
  const rows = askRows(cwd);
  if (!rows.ok) return rows;
  const all = asksIn(rows.value);
  const own = (asks: OpenAsk[]) =>
    session === null ? asks : asks.filter((ask) => ask.session === session);
  return { ok: true, value: { open: own(all.open), expired: own(all.expired) } };
};

/** What waits for the person. */
export const waitingForPerson = (cwd: string, session: string | null): LedgerResult<OpenAsk[]> => {
  const read = readAsks(cwd, session);
  return read.ok ? { ok: true, value: read.value.open } : read;
};

/** What waits in `session`, for a hook: merges and releases are read only when one could settle an open ask. */
export const waitingInSession = (cwd: string, session: string): LedgerResult<OpenAsk[]> => {
  const rows = sessionAskRows(cwd, session);
  if (!rows.ok) return rows;
  const { open } = asksIn(rows.value);
  return open.some((ask) => settledBy(ask.text))
    ? waitingForPerson(cwd, session)
    : { ok: true, value: open };
};

/** The row that closes `ask`: `session` is the one that asked, whoever closes it. */
export const settledRow = (ask: Pick<OpenAsk, "item" | "session">, how: Settled) => ({
  type: "needs.settled",
  item: ask.item,
  session: ask.session,
  how,
});

/** `--done`: the person or the agent says that it no longer waits. */
export const settleAsk = (
  cwd: string,
  actor: LedgerActor,
  ask: OpenAsk,
): LedgerResult<Record<string, unknown>> =>
  appendObserved(cwd, { ...settledRow(ask, "done"), actor });
