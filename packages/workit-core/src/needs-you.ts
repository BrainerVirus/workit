// What waits for the person (docs/specs/catch-up.md): questions and to-dos as
// `needs.asked` and `needs.settled` ledger rows, and what is still open, worked
// out from them at each read. The hooks write the rows (hooks/needs-you.ts);
// `workit catch-up` shows what is open and closes one with `--done`.
import { appendObserved, type LedgerActor, type LedgerResult, type StoredRow } from "./ledger";
import { askRows } from "./ledger-queries";

/** How it was found: the answer's own list, the host's question tool, or read from its text (unsure). */
export type AskedVia = "list" | "tool" | "text";

/** The question tool returned an answer, a newer list left it out, or `--done`. */
type Settled = "answered" | "left_out" | "done";

export type OpenAsk = {
  /** The same for every row of one question, also when its words change. */
  item: string;
  /** When it was first asked. */
  at: string;
  host: string;
  session: string | null;
  text: string;
  recommend?: string;
  via: AskedVia;
  /** The person wrote to the session after it was last asked. */
  personWrote: boolean;
};

const MERGE = /\b(?:merg\w*|land|fusion\w*|mezcl\w*|integra\w*)\b/i;
const RELEASE = /\b(?:releas\w*|publish\w*|public\w*|tag|ship|lanza\w*)\b/i;
/** "after #12 merges, which color?" asks for something else than the merge. */
const LATER =
  /\b(?:once|after|when|until|before|cuando|después|despues|antes|luego|depois|quando|then)\b/i;
const PRS = /(?:#|\b[PM]R\s*[#!]?)(\d+)\b/gi;
const VERSION = /(?<![\w.])v?(\d+\.\d+\.\d+(?:-[\w.]+)?)(?![\w.]*\d)/gi;

const named = (text: string, pattern: RegExp): string[] => [
  ...new Set([...text.matchAll(pattern)].map((match) => match[1])),
];

/** The facts that would settle an ask to merge or release what it names; null when it asks for more. */
const settledBy = (text: string): string[] | null => {
  if (LATER.test(text)) return null;
  const versions = RELEASE.test(text) ? named(text, VERSION).map((version) => `v${version}`) : [];
  const merges = MERGE.test(text) ? named(text, PRS).map((pr) => `#${pr}`) : [];
  return versions.length + merges.length ? [...versions, ...merges] : null;
};

/** What a ledger row proves done: `#<pr>` merged, or `v<version>` released. */
const factOf = (row: StoredRow): string | null => {
  if (row.observer !== "workit_cli") return null;
  if (row.type === "released") return `v${String(row.version)}`;
  const merged =
    row.type === "pr.merged" ||
    (row.type === "pr.status" && row.state === "merged") ||
    (row.type === "delivery.verified" && row.expect === "merged");
  return merged && row.pr !== undefined ? `#${row.pr}` : null;
};

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const viaOf = (value: unknown): AskedVia => (value === "list" || value === "tool" ? value : "text");

/** What is open after `rows` (oldest first), in the order it was first asked. */
export const openAsks = (rows: readonly StoredRow[]): OpenAsk[] => {
  const open = new Map<string, OpenAsk & { facts: string[] | null }>();
  for (const row of rows) {
    const item = text(row.item);
    if (row.type === "person.seen") {
      for (const ask of open.values())
        if (ask.session === row.actor.session) ask.personWrote = true;
    } else if (row.type === "needs.settled") {
      if (item) open.delete(item);
    } else if (row.type === "needs.asked") {
      const words = text(row.text);
      if (!item || !words) continue;
      const recommend = text(row.recommend);
      const known = open.get(item);
      open.set(item, {
        item,
        at: known?.at ?? row.at,
        host: row.actor.host,
        session: row.actor.session,
        text: words,
        ...(recommend ? { recommend } : {}),
        via: viaOf(row.via),
        personWrote: false,
        facts: settledBy(words),
      });
    } else {
      const fact = factOf(row);
      for (const ask of fact ? open.values() : []) {
        ask.facts = ask.facts && ask.facts.filter((each) => each !== fact);
        if (ask.facts?.length === 0) open.delete(ask.item);
      }
    }
  }
  return [...open.values()].map(({ facts: _facts, ...ask }) => ask);
};

/** What waits for the person: of `session`, or with null of every session of this repository. */
export const waitingForPerson = (cwd: string, session: string | null): LedgerResult<OpenAsk[]> => {
  const rows = askRows(cwd);
  if (!rows.ok) return rows;
  const open = openAsks(rows.value);
  return {
    ok: true,
    value: session === null ? open : open.filter((ask) => ask.session === session),
  };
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
