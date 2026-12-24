// What the person asked for (docs/specs/requests.md): the `request.*` ledger rows,
// and what is open, worked out from them at each read. The hooks write the rows
// (hooks/requests.ts); `workit requests` shows them and drops one with `--drop`.
import { appendObserved, str, type LedgerActor, type LedgerResult, type StoredRow } from "./ledger";
import { requestsSetting } from "./core/config";
import { requestRows } from "./ledger-queries";
import { requestStore, textOf, unreadHosts } from "./requests-texts";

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
  /** The person's words, masked and bounded; null once they are erased, and where they were never kept. */
  text: string | null;
  /**
   * `waiting`: not read yet; `failed`: given up after the last try; `expired`:
   * nobody read it within a day; `withheld`: it talks of a password or a key.
   */
  how: "read" | "waiting" | "failed" | "expired" | "withheld";
  /** Lines of the small model that broke a rule and were left out. */
  refused: number;
  taken: { what: "asked" | "again" | "changed" | "dropped"; id: string; words: string }[];
};

/** So often a message is given to the small model before it is left alone. */
const MAX_TRIES = 3;
/** After a day a message that waits is no longer read. */
const WAIT_MAX_MS = 86_400_000;
/** After a used-up limit nothing is tried for so long. */
const LIMIT_PAUSE_MS = 15 * 60_000;
/** Bounds of the calls: one session in an hour, one repository in a day. */
const SESSION_HOUR = 40;
const REPO_DAY = 300;
const HOUR_MS = 3_600_000;
const ID_LETTERS = 6;
const DAY_MS = 86_400_000;

/** `rows` without what came from a message that the person took back. */
const standing = (rows: readonly StoredRow[]): readonly StoredRow[] => {
  const undone = new Set(
    rows.flatMap((row) => (row.type === "request.undone" ? [row.message] : [])),
  );
  return undone.size ? rows.filter((row) => !undone.has(row.message)) : rows;
};

/** Every request that `rows` (oldest first) hold, in the order they were first asked. */
export const requestsIn = (rows: readonly StoredRow[]): PersonRequest[] => {
  const requests = new Map<string, PersonRequest>();
  for (const row of standing(rows)) {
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

/** The messages in `rows` (oldest first) and what each one gave; their words are in `store`. */
export const messagesIn = (rows: readonly StoredRow[], store: string | null): ReadMessage[] => {
  const messages = new Map<string, ReadMessage & { tries: number }>();
  const now = Date.now();
  for (const row of standing(rows)) {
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
          text: null,
          how: row.withheld === true ? "withheld" : "waiting",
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
  return [...messages.values()].map(({ tries: _tries, ...message }) => {
    const text = textOf(store, message.message);
    const late = text === null || now - Date.parse(message.at) >= WAIT_MAX_MS;
    return { ...message, text, how: message.how === "waiting" && late ? "expired" : message.how };
  });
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
    value: messagesIn(rows.value, requestStore(cwd)).filter(({ at }) => Date.parse(at) >= from),
  };
};

/** `--drop`: it is no request, or no longer one. */
export const dropRequest = (
  cwd: string,
  actor: LedgerActor,
  { item }: Pick<PersonRequest, "item">,
): LedgerResult<Record<string, unknown>> =>
  appendObserved(cwd, { type: "request.dropped", item, how: "cli", actor });

const readsSince = (rows: readonly StoredRow[], from: number, session?: string): number =>
  rows.filter(
    (row) =>
      row.type === "request.read" &&
      Date.parse(row.at) > from &&
      (session === undefined || row.actor.session === session),
  ).length;

/** Why nothing more is read now, in `session` when it is given; null when something may be. */
export const readingBound = (rows: readonly StoredRow[], session?: string): string | null => {
  const now = Date.now();
  const limit = rows.findLast((row) => row.why === "limit");
  const until = limit ? Date.parse(limit.at) + LIMIT_PAUSE_MS : 0;
  if (until > now)
    return `the small model's provider is at its limit; the next try is after ${new Date(until).toTimeString().slice(0, 5)}`;
  if (readsSince(rows, now - 24 * HOUR_MS) >= REPO_DAY)
    return `${REPO_DAY} messages were read here within a day, which is the bound`;
  if (session !== undefined && readsSince(rows, now - HOUR_MS, session) >= SESSION_HOUR)
    return `${SESSION_HOUR} messages of this session were read within an hour, which is the bound`;
  return null;
};

const HOST_NAMES: Readonly<Record<string, string>> = {
  claude_code: "Claude Code",
  opencode: "OpenCode",
};

/** Each reason why nothing, or not everything, is read now; empty when all is well. */
export const whyNotRead = (cwd: string, configDir?: string): string[] => {
  if (requestsSetting(configDir).mode === "off")
    return ['off: nothing is read until "requests": "silent" is in config.json'];
  const store = requestStore(cwd);
  if (!store) return [];
  const rows = requestRows(cwd);
  const all = rows.ok ? rows.value : [];
  const bound = readingBound(all);
  const last = all.filter((row) => row.type === "request.read").slice(-3);
  const failing = last.length === 3 && last.every((row) => row.how === "failed");
  return [
    ...unreadHosts(store).map(
      ({ host, why }) => `the last session on ${HOST_NAMES[host] ?? host} is not read: ${why}`,
    ),
    ...(bound ? [`nothing is read now: ${bound}`] : []),
    ...(failing && !bound
      ? [`the last 3 readings failed (${String(last[2].why)}); the messages are tried again`]
      : []),
  ];
};
