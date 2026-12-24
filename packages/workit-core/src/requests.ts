// What the person asked for (docs/specs/requests.md): the `request.*` ledger rows,
// and what is open, worked out from them at each read. The hooks write the rows
// (hooks/requests.ts); `workit requests` shows them and drops one with `--drop`.
import { appendObserved, str, type LedgerActor, type LedgerResult, type StoredRow } from "./ledger";
import { requestRows } from "./ledger-queries";

export type PersonRequest = {
  /** What shows it and what `--drop` takes: the start of its item. */
  id: string;
  item: string;
  /** The person's own words, the newest ones. */
  words: string;
  /** What they said before, the first words first. */
  before?: string[];
  /** Later states come from the ledger's facts (a pull request, a release); nothing reads those yet. */
  state: "asked" | "dropped";
  /** Who dropped it: the person's own words, or the verb. */
  droppedBy?: "person" | "cli";
  /** When it was first asked, and in which message. */
  at: string;
  message: string;
  host: string;
  session: string | null;
};

/** One typed message and what was taken down from it. */
export type ReadMessage = {
  message: string;
  at: string;
  host: string;
  session: string | null;
  /** The person's words, masked and bounded. */
  text: string;
  /** `waiting`: not read yet; `failed`: given up after the last try. */
  how: "read" | "waiting" | "failed";
  /** Lines of the small model that broke a rule and were left out. */
  refused: number;
  taken: { what: "asked" | "again" | "changed" | "dropped"; id: string; words: string }[];
};

/** So often a message is given to the small model before it is left alone. */
export const MAX_TRIES = 3;
const ID_LETTERS = 6;
const DAY_MS = 86_400_000;

/** Every request that `rows` (oldest first) hold, in the order they were first asked. */
export const requestsIn = (rows: readonly StoredRow[]): PersonRequest[] => {
  const requests = new Map<string, PersonRequest>();
  for (const row of rows) {
    const [item, words] = [str(row.item), str(row.words)];
    if (!item) continue;
    const known = requests.get(item);
    if (row.type === "request.asked" && words) {
      // Asked once more: open again, in the words it had.
      if (known) requests.set(item, { ...known, state: "asked", droppedBy: undefined });
      else
        requests.set(item, {
          id: item.slice(0, ID_LETTERS),
          item,
          words,
          state: "asked",
          at: row.at,
          message: str(row.message) ?? "",
          host: row.actor.host,
          session: row.actor.session,
        });
    } else if (row.type === "request.changed" && known && words)
      requests.set(item, { ...known, words, before: [...(known.before ?? []), known.words] });
    else if (row.type === "request.dropped" && known)
      requests.set(item, {
        ...known,
        state: "dropped",
        droppedBy: row.how === "cli" ? "cli" : "person",
      });
  }
  return [...requests.values()];
};

/** The messages in `rows` (oldest first) and what each one gave. */
export const messagesIn = (rows: readonly StoredRow[]): ReadMessage[] => {
  const messages = new Map<string, ReadMessage & { tries: number }>();
  for (const row of rows) {
    const message = str(row.message);
    if (!message) continue;
    const known = messages.get(message);
    if (row.type === "request.message") {
      if (!known)
        messages.set(message, {
          message,
          at: row.at,
          host: row.actor.host,
          session: row.actor.session,
          text: str(row.text) ?? "",
          how: "waiting",
          refused: 0,
          taken: [],
          tries: 0,
        });
      continue;
    }
    if (!known) continue;
    if (row.type === "request.read") {
      if (row.how === "read") {
        known.how = "read";
        known.refused = typeof row.refused === "number" ? row.refused : 0;
      } else {
        // A used-up limit says nothing about the message.
        if (row.why !== "limit") known.tries += 1;
        if (known.how === "waiting" && known.tries >= MAX_TRIES) known.how = "failed";
      }
      continue;
    }
    const [item, words] = [str(row.item), str(row.words)];
    if (!item || !words) continue;
    const kind = row.type === "request.asked" && row.again === true ? "again" : row.type.slice(8);
    known.taken.push({
      what: kind as ReadMessage["taken"][number]["what"],
      id: item.slice(0, ID_LETTERS),
      words,
    });
  }
  return [...messages.values()].map(({ tries: _tries, ...message }) => message);
};

/** What the person asked for in this repository, of `session` alone when it is given. */
export const readRequests = (cwd: string, session?: string): LedgerResult<PersonRequest[]> => {
  const rows = requestRows(cwd);
  if (!rows.ok) return rows;
  // Another session may have changed or dropped it.
  const own = requestsIn(rows.value).filter((each) => !session || each.session === session);
  return { ok: true, value: own };
};

/** The messages of the last `days` and what was taken down from each, for a count by hand. */
export const reviewRequests = (
  cwd: string,
  { days = 7, now = Date.now() }: { days?: number; now?: number } = {},
): LedgerResult<ReadMessage[]> => {
  const rows = requestRows(cwd);
  if (!rows.ok) return rows;
  const from = now - days * DAY_MS;
  return {
    ok: true,
    value: messagesIn(rows.value).filter(({ at }) => Date.parse(at) >= from),
  };
};

/** `--drop`: it is no request, or no longer one. */
export const dropRequest = (
  cwd: string,
  actor: LedgerActor,
  { item }: Pick<PersonRequest, "item">,
): LedgerResult<Record<string, unknown>> =>
  appendObserved(cwd, { type: "request.dropped", item, how: "cli", actor });
