// What the person asked for (docs/specs/requests.md): the `request.*` ledger rows,
// and what is open, worked out from them at each read. The hooks write the rows
// (hooks/requests.ts); `workit requests` shows them and drops one with `--drop`.
import { appendObserved, str, type LedgerActor, type LedgerResult, type StoredRow } from "./ledger";
import { requestsSaid, requestsSetting } from "./core/config";
import { requestRows } from "./ledger-queries";
import {
  eraseRequest,
  messageWords,
  wordsKept,
  requestWords,
  settleWords,
  unreadHosts,
  wordsIn,
  type Said,
} from "./requests-texts";

/** Stands for words that are gone. */
const ERASED = "(erased)";

export type PersonRequest = {
  /** What shows it and what `--drop` takes: the start of its item. */
  id: string;
  item: string;
  /** The person's own words, the newest ones; "(erased)" once those are gone. */
  words: string;
  erased?: true;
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
   * nobody read it within a day; `withheld`: it may hold a password or a key.
   */
  how: "read" | "waiting" | "failed" | "expired" | "withheld";
  /** Lines of the small model that broke a rule and were left out. */
  refused: number;
  taken: { what: Said["kind"]; id: string; words: string }[];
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

/** The words of a request: the newest that asked or changed it, and those before. */
const wordsNow = (said: readonly Said[]): Pick<PersonRequest, "words" | "before" | "erased"> => {
  const asked = said.filter(({ kind }) => kind === "asked" || kind === "changed");
  // Those that joined it say the same.
  const own = asked.length ? asked : said.filter(({ kind }) => kind === "again");
  const words = own.at(-1)?.words;
  if (words === undefined) return { words: ERASED, erased: true };
  const before = own.slice(0, -1).map((each) => each.words);
  return { words, ...(before.length ? { before } : {}) };
};

/** Every request that `rows` (oldest first) hold, in the order they were first asked; their words are in `dir`. */
export const requestsIn = (rows: readonly StoredRow[], dir: string | null): PersonRequest[] => {
  const requests = new Map<string, PersonRequest>();
  for (const row of standing(rows)) {
    const item = str(row.item);
    if (!item) continue;
    const known = requests.get(item);
    if (row.type === "request.asked") {
      // Asked once more: open again.
      if (known) requests.set(item, { ...known, state: "asked", droppedBy: undefined });
      else
        requests.set(item, {
          id: item.slice(0, ID_LETTERS),
          item,
          ...wordsNow(requestWords(dir, item)),
          state: "asked",
          at: row.at,
          message: str(row.message) ?? "",
          host: row.actor.host,
          session: row.actor.session,
        });
    } else if (row.type === "request.dropped" && known)
      requests.set(item, {
        ...known,
        state: "dropped",
        droppedBy: row.how === "cli" ? "cli" : "person",
      });
  }
  return [...requests.values()];
};

/** The files of the words are as open and closed as the requests of `rows` are. */
export const settleRequests = (rows: readonly StoredRow[], dir: string): void =>
  settleWords(
    dir,
    new Set(requestsIn(rows, null).flatMap(({ state, item }) => (state === "asked" ? item : []))),
  );

/** The messages in `rows` (oldest first) and what each one gave; their words are in `dir`. */
export const messagesIn = (rows: readonly StoredRow[], dir: string | null): ReadMessage[] => {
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
          how: row.withheld ? "withheld" : "waiting",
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
    const item = str(row.item);
    if (!item) continue;
    const kind = row.type === "request.asked" && row.again === true ? "again" : row.type.slice(8);
    const words = requestWords(dir, item).find((said) => said.message === message)?.words ?? ERASED;
    known.taken.push({
      what: kind as Said["kind"],
      id: item.slice(0, ID_LETTERS),
      words,
    });
  }
  return [...messages.values()].map(({ tries: _tries, ...message }) => {
    const text = messageWords(dir, message.message);
    const late = text === null || now - Date.parse(message.at) >= WAIT_MAX_MS;
    return { ...message, text, how: message.how === "waiting" && late ? "expired" : message.how };
  });
};

type Env = NodeJS.ProcessEnv;

/** What the person asked for in this repository, of `session` alone when it is given. */
export const readRequests = (
  cwd: string,
  { session, env }: { session?: string; env?: Env } = {},
): LedgerResult<PersonRequest[]> => {
  const rows = requestRows(cwd);
  if (!rows.ok) return rows;
  // Another session may have changed or dropped it.
  const own = requestsIn(rows.value, wordsIn(cwd, env)).filter(
    (each) => !session || each.session === session,
  );
  return { ok: true, value: own };
};

/** The messages of the last 7 days and what was taken down from each, for a count by hand. */
export const reviewRequests = (cwd: string, env?: Env): LedgerResult<ReadMessage[]> => {
  const rows = requestRows(cwd);
  if (!rows.ok) return rows;
  const from = Date.now() - 7 * DAY_MS;
  return {
    ok: true,
    value: messagesIn(rows.value, wordsIn(cwd, env)).filter(({ at }) => Date.parse(at) >= from),
  };
};

/** `--drop`: it is no request, or no longer one. Its words end in 14 days. */
export const dropRequest = (
  cwd: string,
  actor: LedgerActor,
  { item }: Pick<PersonRequest, "item">,
  env?: Env,
): LedgerResult<Record<string, unknown>> => {
  const row = appendObserved(cwd, { type: "request.dropped", item, how: "cli", actor });
  const [rows, dir] = [requestRows(cwd), wordsIn(cwd, env)];
  if (row.ok && rows.ok && dir) settleRequests(rows.value, dir);
  return row;
};

/** `--forget <id>`: the words of one request go, and the messages that they stood in. */
export const forgetRequest = (
  cwd: string,
  { item }: Pick<PersonRequest, "item">,
  env?: Env,
): void => {
  const dir = wordsIn(cwd, env);
  if (dir) eraseRequest(dir, item);
};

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
export const whyNotRead = (
  cwd: string,
  { configDir, env }: { configDir?: string; env?: Env } = {},
): string[] => {
  if (requestsSaid(configDir) === "damaged")
    return ["nothing is read: config.json cannot be read; what was kept stays"];
  if (requestsSetting(configDir).mode === "off")
    return [
      'off: nothing is read until "requests": "silent" is in config.json',
      ...(wordsKept(env)
        ? [
            "what was kept stays until its end (messages and closed requests 14 days, open requests 90 days without a change); workit requests --forget erases it now",
          ]
        : []),
    ];
  const dir = wordsIn(cwd, env);
  if (!dir) return [];
  const rows = requestRows(cwd);
  const all = rows.ok ? rows.value : [];
  const bound = readingBound(all);
  const last = all.filter((row) => row.type === "request.read").slice(-3);
  const failing = last.length === 3 && last.every((row) => row.how === "failed");
  return [
    ...unreadHosts(dir).map(
      ({ host, why }) => `the last session on ${HOST_NAMES[host] ?? host} is not read: ${why}`,
    ),
    ...(bound ? [`nothing is read now: ${bound}`] : []),
    ...(failing && !bound
      ? [`the last 3 readings failed (${String(last[2].why)}); the messages are tried again`]
      : []),
  ];
};
