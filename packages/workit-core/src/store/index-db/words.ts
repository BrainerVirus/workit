// The words of sessions in index.db (docs/specs/session-words.md): whether one
// may be kept, and how it is found and deleted again. `Keeper.take` is the only
// way in, and masks each text first.
import fs from "node:fs";
import path from "node:path";
import { configDir } from "../../core/workit-paths.mjs";
import { checkoutRemotes } from "../../core/remotes";
import {
  globClaims,
  readWorkspacesResult,
  remoteClaimOf,
  type WorkspaceConfig,
} from "../../core/workspaces";
import { redactProse } from "../../forge/redact";
import { cloneResolver, topOf } from "../../stats/ledgers";
import { addPieces, dropBefore, dropOwner, unpack, type Piece } from "../pack";
import type { SqlDb, SqlRow } from "../threads/sqlite";
import type { ThreadsStore } from "../threads/store";
import { hash48 } from "./hash";
import { under, type SessionFilter } from "./query";
import { hostId, hostName, type HostName } from "./schema";

/** `typed` by the person, an agent's `answer`, a helper's `report`, and what Workit recorded. */
type WordKind = "typed" | "answer" | "report" | "decision" | "finding";
export type Word = Piece & { kind: WordKind };

export const KEEP_DAYS = 400;

// ---------------------------------------------------------------------------
// the setting

/** `sessionWords` of config.json: off, or the workspaces that are left out. Unknown while it cannot be read. */
export type WordsSetting = "off" | "unknown" | { except: WorkspaceConfig[] };

export const wordsSetting = (env: NodeJS.ProcessEnv): WordsSetting => {
  try {
    const { sessionWords = "on" } = JSON.parse(
      fs.readFileSync(path.join(configDir(env), "config.json"), "utf8"),
    ) as { sessionWords?: unknown };
    if (sessionWords === "off") return "off";
    if (sessionWords === "on") return { except: [] };
    const { except } = Object(sessionWords) as { except?: unknown };
    if (!Array.isArray(except)) return "unknown";
    const { entries } = readWorkspacesResult(configDir(env));
    return except.every((name) => entries.some((entry) => entry.name === name))
      ? { except: entries.filter(({ name }) => except.includes(name)) }
      : "unknown";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { except: [] } : "unknown";
  }
};

const metaNumber = (db: SqlDb, key: string): number =>
  Number(db.get("SELECT value FROM meta WHERE key = $key", { key })?.value ?? 0);
const setMeta = (db: SqlDb, key: string, value: number): void => {
  db.run(
    "INSERT INTO meta (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    { key, value: String(value) },
  );
};
/** Nothing said up to then is kept, in any session: when the setting was last seen off, or all was deleted. */
const AFTER = "words_after";
/** What the person was told last: that it began, or that it is off. */
const TOLD = "words_told";
const TOLD_ON = 1;
const TOLD_OFF = 2;
/** The workspaces that were left out at the last run, as a hash. */
const LIMITS = "words_limits";

/** Said once each, when there is something to say it about: that words are kept now, and that they are not any more. */
export const wordsNotice = (store: ThreadsStore, env: NodeJS.ProcessEnv): string | null => {
  const setting = wordsSetting(env);
  const told = metaNumber(store.db, TOLD);
  const next = setting === "off" ? TOLD_OFF : TOLD_ON;
  if (setting === "unknown" || told === next) return null;
  const hasWords = store.db.get("SELECT 1 FROM packs LIMIT 1") !== undefined;
  if (next === TOLD_ON && !told && !hasWords) return null;
  store.write((db) => setMeta(db, TOLD, next));
  if (next === TOLD_OFF)
    return hasWords
      ? "Workit no longer keeps the words of your sessions. What it kept before is still there: `workit sessions forget --all --apply` deletes it."
      : null;
  return told
    ? null
    : `Workit now keeps what you type and what agents answer in your sessions for 400 days, in ${store.file} on this machine only, with known kinds of secrets masked. \`workit sessions search <words>\` finds it. To turn it off, put "sessionWords": "off" in ${path.join(configDir(env), "config.json")}.`;
};

// ---------------------------------------------------------------------------
// whose words may be kept
//
// One rule: a session is left out for good as soon as a folder it was ever in, or one that a lead above it was
// ever in, belongs to a workspace that is left out; what was kept of it and of its helpers goes. `places` holds
// what was read of each folder while the session was there, so `isOut` answers the same for a folder of today and
// for one that is long gone, whenever the workspace is named. While that cannot be told, nothing of the session is
// kept, and it is read again from its start once it can.

/** `sessions.words_state`; NULL: its words are kept. */
const WAITING = 1;
const LEFT_OUT = 2;

/** What a folder is: where it really is (null when nobody saw it), its clone's main work tree, its origin's keys. */
type Place = { path: string; real: string | null; top: string | null; remote: string | null };
/** The folder of a session of which nobody can tell where it began. */
const UNKNOWN: Place = { path: "", real: null, top: null, remote: null };

const realOf = (folder: string): string | null => {
  try {
    return fs.realpathSync.native(folder);
  } catch {
    return null;
  }
};

/** Reads each folder once. */
const placeReader = (): ((folder: string) => Place) => {
  const cloneOf = cloneResolver();
  const read = new Map<string, Place>();
  return (folder) => {
    const known = read.get(folder);
    if (known) return known;
    const real = realOf(folder);
    const common = cloneOf(real ?? folder)?.common;
    const remotes = real && common ? checkoutRemotes(real) : [];
    const origin = remotes instanceof Error ? [] : remotes.filter(({ name }) => name === "origin");
    const place = {
      path: path.resolve(folder),
      real,
      top: common ? topOf(common) : null,
      remote: origin.map(({ key }) => key).join("\n") || null,
    };
    read.set(folder, place);
    return place;
  };
};

/** The session `$id` with all leads above it. */
const CHAIN = `WITH RECURSIVE chain (id) AS (
    SELECT $id UNION SELECT lead_id FROM sessions JOIN chain USING (id) WHERE lead_id IS NOT NULL
  )`;
const chainOf = (db: SqlDb, id: number): SqlRow[] =>
  db.all(
    `${CHAIN} SELECT words_state, words_after,
       updated_ms IS NOT NULL AND EXISTS (SELECT 1 FROM places WHERE session = id) AS is_read
     FROM chain JOIN sessions USING (id)`,
    { id },
  );
const placesOf = (db: SqlDb, id: number): Place[] =>
  db.all(`${CHAIN} SELECT path, real, top, remote FROM places JOIN chain ON session = chain.id`, {
    id,
  }) as Place[];

/** The sessions of the JSON list `$ids` with all helpers below them. */
const FAMILY = `WITH RECURSIVE family (id) AS (
    SELECT value FROM json_each($ids) UNION SELECT s.id FROM sessions s JOIN family ON s.lead_id = family.id
  ) SELECT id FROM family`;
const familyOf = (db: SqlDb, ids: readonly number[]): number[] =>
  db.all(FAMILY, { ids: JSON.stringify(ids) }).map(({ id }) => Number(id));

/** Lets the readers begin the session anew, as if it had never been read. */
const readAgain = (db: SqlDb, id: number): void => {
  db.run("UPDATE sessions SET words_state = NULL, words_seq = NULL WHERE id = $id", { id });
  db.run("DELETE FROM sources WHERE session_id = $id", { id });
  db.exec("DELETE FROM records");
};

const DAY_MS = 86_400_000;
/** So far may the clock be ahead of the sessions before nobody believes it. */
const AHEAD_MS = 10 * DAY_MS;
/**
 * The third newest day with a session, or null: a clock that is wrong for a day or two makes no more than two
 * wrong days.
 */
const lastDays = (db: SqlDb): number | null => {
  const day = db.get(
    `SELECT DISTINCT updated_ms / ${DAY_MS} AS day FROM sessions WHERE updated_ms IS NOT NULL ORDER BY day DESC LIMIT 1 OFFSET 2`,
  )?.day;
  return day === undefined ? null : Number(day) * DAY_MS;
};

const hasMarkAfter = (db: SqlDb, limit: number): boolean =>
  metaNumber(db, AFTER) > limit ||
  db.get(
    "SELECT 1 FROM sessions WHERE words_after > $limit UNION SELECT 1 FROM forgotten WHERE at > $limit",
    { limit },
  ) !== undefined;
/** Marks from a clock that was ahead would keep everything out until then. */
const mendMarks = (db: SqlDb, now: number): void => {
  if (now < (lastDays(db) ?? 0)) return;
  const limit = now + DAY_MS;
  if (metaNumber(db, AFTER) > limit) setMeta(db, AFTER, now);
  db.run("UPDATE sessions SET words_after = $now WHERE words_after > $limit", { now, limit });
  db.run("UPDATE forgotten SET at = $now WHERE at > $limit", { now, limit });
};

export type Taken = {
  /** Each folder it was in, as far as this part of it tells. */
  folders: readonly string[];
  words: readonly Word[];
  /** The row of the session that started it, when the reader knows one. */
  lead?: number;
  /** The row of the session whose messages it began with. */
  from?: number;
};
/** Adds a part of the session `id`, in the caller's transaction. */
export type Keeper = { take(db: SqlDb, id: number, part: Taken): void };

/** What one run may keep. The setting is read once, and what follows from a new one is done at once. */
export const keeper = (store: ThreadsStore, env: NodeJS.ProcessEnv, now = Date.now()): Keeper => {
  const setting = wordsSetting(env);
  const except = typeof setting === "string" ? [] : setting.except;
  const placeOf = placeReader();

  /** Whether the folder belongs to a workspace that is left out; null when nobody can tell. */
  const isOut = ({ path: at, real, top, remote }: Place): boolean | null => {
    const paths = [at, real, top].filter((each) => each !== null);
    const keys = remote?.split("\n") ?? [];
    const isClaimed = except.some(
      (entry) =>
        paths.some((each) => globClaims(entry.glob.replace(/[\\/]+$/u, ""), each)) ||
        (keys.length > 0 && keys.every((key) => remoteClaimOf(entry, key) !== undefined)),
    );
    return isClaimed || (real === null ? null : false);
  };

  /** Why nothing of the session may be kept; null when it may. */
  const stateOf = (db: SqlDb, id: number): number | null => {
    const chain = chainOf(db, id);
    if (chain.some((each) => each.words_state === LEFT_OUT)) return LEFT_OUT;
    if (setting === "unknown") return WAITING;
    if (!except.length) return null;
    const outs = new Set(placesOf(db, id).map(isOut));
    if (outs.has(true)) return LEFT_OUT;
    return outs.has(null) || chain.some((each) => !each.is_read) ? WAITING : null;
  };

  /** What was kept of them and their helpers goes, but not for a setting that cannot be read for a moment. */
  const keepOut = (db: SqlDb, ids: readonly number[], state: number): void => {
    for (const id of familyOf(db, ids)) {
      db.run(
        `UPDATE sessions SET words_state = $state WHERE id = $id AND words_state IS NOT ${LEFT_OUT}`,
        { id, state },
      );
      if (setting !== "unknown") dropOwner(db, id);
    }
  };

  const limits = except.length ? hash48(JSON.stringify(except)) : 0;
  const waiting = (db: SqlDb): Set<number> =>
    new Set(
      db.all(`SELECT id FROM sessions WHERE words_state = ${WAITING}`).map(({ id }) => Number(id)),
    );
  const hasToBegin = (db: SqlDb): boolean =>
    metaNumber(db, LIMITS) !== limits || waiting(db).size > 0 || hasMarkAfter(db, now + DAY_MS);
  /** Who was in a workspace that is newly left out goes, and who waited is read again when that can be told now. */
  const begin = (db: SqlDb): void => {
    mendMarks(db, now);
    const isNew = metaNumber(db, LIMITS) !== limits;
    if (isNew) setMeta(db, LIMITS, limits);
    const waited = waiting(db);
    const out: Record<number, number[]> = { [WAITING]: [], [LEFT_OUT]: [] };
    const owners = isNew ? db.all("SELECT DISTINCT owner FROM packs") : [];
    for (const id of new Set([...owners.map(({ owner }) => Number(owner)), ...waited])) {
      const state = stateOf(db, id);
      if (state !== null) out[state].push(id);
      else if (waited.has(id)) readAgain(db, id);
    }
    for (const state of [WAITING, LEFT_OUT]) keepOut(db, out[state], state);
  };
  if (setting === "off") store.write((db) => setMeta(db, AFTER, now));
  else if (setting !== "unknown" && hasToBegin(store.db)) store.write(begin);

  return {
    take: (db, id, { folders, words, lead, from }) => {
      if (lead !== undefined)
        db.run("UPDATE sessions SET lead_id = $lead WHERE id = $id AND lead_id IS NULL", {
          id,
          lead,
        });
      const live = folders.map(placeOf);
      const copied = from === undefined ? [] : placesOf(db, from);
      if (from !== undefined && !copied.length) copied.push(UNKNOWN);
      db.run("DELETE FROM places WHERE session = $id AND path = $path", { id, path: UNKNOWN.path });
      // What was read while the folder was there stays.
      for (const place of [...copied, ...live])
        db.run(
          `INSERT INTO places (session, path, real, top, remote) VALUES ($id, $path, $real, $top, $remote)
           ON CONFLICT (session, path) DO UPDATE SET real = excluded.real, top = excluded.top, remote = excluded.remote
           WHERE real IS NULL`,
          { id, ...place },
        );
      const hasWaited =
        db.get("SELECT words_state FROM sessions WHERE id = $id", { id })?.words_state === WAITING;
      const isLeftOut =
        live.some((place) => isOut(place) === true) ||
        (from !== undefined && stateOf(db, from) === LEFT_OUT);
      const state = isLeftOut ? LEFT_OUT : stateOf(db, id);
      if (state !== null) return keepOut(db, [id], state);
      // One that waited is read from its start at the next run.
      if (hasWaited || setting === "off" || !words.length) return;
      const places = placesOf(db, id);
      const after = Math.max(
        metaNumber(db, AFTER),
        ...chainOf(db, id).map((each) => Number(each.words_after)),
        ...db
          .all("SELECT place, at FROM forgotten")
          .filter(({ place }) => places.some((each) => isAt(each, [String(place)])))
          .map(({ at }) => Number(at)),
      );
      addPieces(
        db,
        id,
        words
          .filter(({ at, text }) => at > after && text.trim())
          .map((word) => ({ ...word, text: redactProse(word.text.trim()) })),
      );
    },
  };
};

// ---------------------------------------------------------------------------
// finding and deleting

export type FoundWords = {
  at: number;
  kind: string;
  host: HostName | "unknown";
  session: string;
  lead: string | null;
  cwd: string | null;
  model: string | null;
  text: string;
};

const SESSIONS =
  "SELECT s.id, s.host, s.native_id, s.cwd, s.model, l.native_id AS lead_native FROM sessions s LEFT JOIN sessions l ON l.id = s.lead_id";

/** Whether the place is one of `dirs`, below one, or in a clone that is. */
const isAt = ({ path: at, real, top }: Place, dirs: readonly string[]): boolean =>
  [at, real, top].some((each) => dirs.some((dir) => under(each, dir)));
const sessionsAt = (db: SqlDb, dirs: readonly string[]): number[] => [
  ...new Set(
    db
      .all("SELECT session, path, real, top FROM places")
      .filter((row) => isAt(row as Place, dirs))
      .map(({ session }) => Number(session)),
  ),
];

/** A folder, and when it is a work tree its whole clone. */
const dirsOf = (repo: string): string[] => {
  const clone = fs.existsSync(path.join(repo, ".git")) ? cloneResolver()(repo) : null;
  return [path.resolve(repo), realOf(repo), clone && topOf(clone.common)].filter(
    (each) => each !== null,
  );
};

/**
 * The newest texts with every word of `query`, at most `limit` (0: all). `isMore` when older ones were not looked at.
 */
export const findWords = (
  store: ThreadsStore,
  { query = "", host, repo, sinceMs = 0 }: SessionFilter,
  limit: number,
): { found: FoundWords[]; isMore: boolean } => {
  const wanted = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const here = repo === undefined ? null : new Set(sessionsAt(store.db, dirsOf(repo)));
  const sessions = new Map(
    store.db
      .all(SESSIONS)
      .filter(
        (row) =>
          (host === undefined || Number(row.host) === hostId(host)) &&
          (here?.has(Number(row.id)) ?? true),
      )
      .map((row) => [Number(row.id), row]),
  );
  const packs = store.db
    .all("SELECT owner, month, last_ms FROM packs WHERE last_ms >= $since ORDER BY last_ms DESC", {
      since: sinceMs,
    })
    .filter(({ owner }) => sessions.has(Number(owner)));
  let found: FoundWords[] = [];
  for (const { owner, month, last_ms: last } of packs) {
    // The rest is older than all that were asked for.
    if (limit && found.length > limit && Number(last) < found[limit].at) break;
    const body = store.db.get("SELECT body FROM packs WHERE owner = $owner AND month = $month", {
      owner,
      month,
    })?.body;
    const session = sessions.get(Number(owner));
    if (!body || !session) continue;
    const hits = unpack(body).filter(({ at, text }) => {
      const small = text.toLowerCase();
      return at >= sinceMs && wanted.every((word) => small.includes(word));
    });
    if (!hits.length) continue;
    found = [
      ...found,
      ...hits.map((hit) => ({
        ...hit,
        host: hostName(Number(session.host)),
        session: String(session.native_id),
        lead: session.lead_native === null ? null : String(session.lead_native),
        cwd: session.cwd === null ? null : String(session.cwd),
        model: session.model === null ? null : String(session.model),
      })),
    ].toSorted((a, b) => b.at - a.at);
    if (limit) found = found.slice(0, limit + 1);
  }
  return {
    found: limit ? found.slice(0, limit) : found,
    isMore: limit > 0 && found.length > limit,
  };
};

/** All that is kept of the session, oldest first. */
export const wordsOf = (store: ThreadsStore, host: HostName | "unknown", native: string): Piece[] =>
  store.db
    .all(
      "SELECT body FROM packs JOIN sessions ON sessions.id = owner WHERE host = $host AND native_id = $native ORDER BY month",
      { host: hostId(host), native },
    )
    .flatMap(({ body }) => unpack(body));

/** What `forget` deletes: one session with its helpers and theirs, all of a repository, or everything. */
export type Forget = { host: HostName | "unknown"; session: string } | { repo: string } | "all";

/** Overwrites in the file what was deleted; false while another process still reads the old state. */
export const erase = (store: ThreadsStore): boolean =>
  Number(store.db.get("PRAGMA wal_checkpoint(TRUNCATE)")?.busy) === 0;

/**
 * Deletes the words with those of the helpers, and lets nothing said until now in again; answers how many
 * sessions had some, and whether the file is free of them already. `isApplied: false` only counts. The
 * numbers of the sessions stay.
 */
export const forgetWords = (
  store: ThreadsStore,
  what: Forget,
  isApplied: boolean,
  now = Date.now(),
): { sessions: number; isErased: boolean } => {
  const places = typeof what === "object" && "repo" in what ? dirsOf(what.repo) : [];
  const meant =
    what === "all"
      ? store.db.all("SELECT id FROM sessions").map(({ id }) => Number(id))
      : "repo" in what
        ? sessionsAt(store.db, places)
        : store.db
            .all("SELECT id FROM sessions WHERE host = $host AND native_id = $native", {
              host: hostId(what.host),
              native: what.session,
            })
            .map(({ id }) => Number(id));
  const owners = new Set(
    store.db.all("SELECT DISTINCT owner FROM packs").map(({ owner }) => Number(owner)),
  );
  const ids = familyOf(store.db, meant).filter((id) => owners.has(id));
  if (!isApplied) return { sessions: ids.length, isErased: false };
  store.write((db) => {
    if (what === "all") setMeta(db, AFTER, now);
    for (const place of places)
      db.run(
        "INSERT INTO forgotten (place, at) VALUES ($place, $now) ON CONFLICT (place) DO UPDATE SET at = excluded.at",
        { place, now },
      );
    if (typeof what === "object" && "session" in what)
      for (const id of meant)
        db.run("UPDATE sessions SET words_after = $now WHERE id = $id", { id, now });
    for (const id of ids) dropOwner(db, id);
  });
  return { sessions: ids.length, isErased: erase(store) };
};

/** Drops what is over KEEP_DAYS old, but by no clock that is far ahead of the sessions. */
export const dropOldWords = (store: ThreadsStore, now: number): void => {
  const last = lastDays(store.db);
  if (last === null) return;
  const cutoff = Math.min(now, last + AHEAD_MS) - KEEP_DAYS * DAY_MS;
  store.write((db) => dropBefore(db, cutoff));
};
