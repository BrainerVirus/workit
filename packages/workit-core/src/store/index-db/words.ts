// The words of sessions in index.db (docs/specs/session-words.md): whether one
// may be kept, and how it is found and deleted again. `Keeper.take` is the only
// way in, and masks each text first.
import fs from "node:fs";
import path from "node:path";
import { configDir } from "../../core/workit-paths.mjs";
import {
  readWorkspacesResult,
  resolveWorkspaceFromEntries,
  type WorkspaceConfig,
} from "../../core/workspaces";
import { redactProse } from "../../forge/redact";
import { cloneResolver } from "../../stats/ledgers";
import { addPieces, dropBefore, dropOwner, unpack, type Piece } from "../pack";
import type { SqlDb, SqlRow } from "../threads/sqlite";
import type { ThreadsStore } from "../threads/store";
import { hash48 } from "./hash";
import type { SessionFilter } from "./query";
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
// ever in, belongs to a workspace that is left out; what was kept of it and of its helpers goes. While that
// cannot be told, nothing is taken in, and it is read again from its start once it can.

/** `sessions.words_state`; NULL: its words are kept. */
const WAITING = 1;
const LEFT_OUT = 2;
/** It was in a folder that nobody saw while it was there: only another setting can change that. */
const GONE = 3;

const above = (folder: string): string[] => {
  const parent = path.dirname(folder);
  return parent === folder ? [folder] : [folder, ...above(parent)];
};

/** Kept beside a folder's place when it was still there, so that it could be told whose it is. */
const seen = (folder: string): number => -hash48(path.resolve(folder));

/** A session with all leads above it. */
const CHAIN = `WITH RECURSIVE chain (id) AS (
    SELECT $id UNION SELECT lead_id FROM sessions JOIN chain USING (id) WHERE lead_id IS NOT NULL
  ) SELECT id, words_state, words_after, EXISTS (SELECT 1 FROM places WHERE session = id) AS is_placed,
    (SELECT max(at) FROM places JOIN forgotten USING (place) WHERE session = id) AS forgotten
  FROM chain JOIN sessions USING (id)`;
/** The sessions of the JSON list `$ids` with all helpers below them. */
const FAMILY = `WITH RECURSIVE family (id) AS (
    SELECT value FROM json_each($ids) UNION SELECT s.id FROM sessions s JOIN family ON s.lead_id = family.id
  ) SELECT id FROM family`;
const familyOf = (db: SqlDb, ids: readonly number[]): number[] =>
  db.all(FAMILY, { ids: JSON.stringify(ids) }).map(({ id }) => Number(id));

const leaveOut = (db: SqlDb, ids: readonly number[]): void => {
  for (const id of familyOf(db, ids)) {
    db.run("UPDATE sessions SET words_state = $state WHERE id = $id", { id, state: LEFT_OUT });
    dropOwner(db, id);
  }
};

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
};
/** Adds a part of the session `id`, in the caller's transaction. */
export type Keeper = { take(db: SqlDb, id: number, part: Taken): void };

/** What one run may keep. The setting is read once, and what follows from a new one is done at once. */
export const keeper = (store: ThreadsStore, env: NodeJS.ProcessEnv, now = Date.now()): Keeper => {
  const setting = wordsSetting(env);
  const except = typeof setting === "string" ? [] : setting.except;
  const cloneOf = cloneResolver();

  const judged = new Map<string, "out" | "in" | "gone">();
  const judge = (folder: string): "out" | "in" | "gone" => {
    const known = judged.get(folder);
    if (known) return known;
    // A worktree belongs to the workspace of its clone, wherever it is.
    const common = cloneOf(folder)?.common;
    const isOut = [folder, ...(common ? [path.dirname(common)] : [])].some((each) =>
      except.some((entry) => resolveWorkspaceFromEntries(each, [entry], undefined, true) !== null),
    );
    const found = isOut ? "out" : fs.existsSync(folder) ? "in" : "gone";
    judged.set(folder, found);
    return found;
  };
  const placed = new Map<string, number[]>();
  const placesOf = (folder: string): number[] => {
    const common = cloneOf(folder)?.common;
    const places =
      placed.get(folder) ??
      [...new Set([...above(path.resolve(folder)), ...(common ? above(common) : [])])].map(hash48);
    placed.set(folder, places);
    return places;
  };

  const limits = except.length ? hash48(JSON.stringify(except)) : 0;
  const waiting = (db: SqlDb): SqlRow[] =>
    db.all("SELECT id, words_state FROM sessions WHERE words_state IN (1, 3)");
  const isPlaced = (db: SqlDb, id: number): boolean =>
    db.all(CHAIN, { id }).every((each) => each.is_placed === 1);
  const hasToBegin = (db: SqlDb): boolean =>
    metaNumber(db, LIMITS) !== limits || waiting(db).length > 0 || hasMarkAfter(db, now + DAY_MS);
  /** Who was in a workspace that is newly left out goes, and who waited is read again. */
  const begin = (db: SqlDb): void => {
    mendMarks(db, now);
    const isNew = metaNumber(db, LIMITS) !== limits;
    if (isNew) {
      setMeta(db, LIMITS, limits);
      const roots = except.flatMap(({ glob }) => /^([^*?[{]+)\/\*\*$/u.exec(glob)?.[1] ?? []);
      const folders = db
        .all("SELECT DISTINCT cwd FROM sessions WHERE cwd IS NOT NULL")
        .map(({ cwd }) => String(cwd))
        .filter((cwd) => judge(cwd) === "out");
      const places = [...roots, ...folders].map((each) => hash48(path.resolve(each)));
      leaveOut(db, sessionsAt(db, places));
    }
    for (const { id, words_state: state } of waiting(db))
      if (isNew || !except.length || (state === WAITING && isPlaced(db, Number(id))))
        readAgain(db, Number(id));
  };
  if (setting === "off") store.write((db) => setMeta(db, AFTER, now));
  else if (setting !== "unknown" && hasToBegin(store.db)) store.write(begin);

  const stateOf = (chain: SqlRow[], isGone: boolean): number | null => {
    const has = (state: number) => chain.some((each) => each.words_state === state);
    if (has(LEFT_OUT)) return LEFT_OUT;
    if (setting === "unknown") return WAITING;
    if (!except.length) return null;
    if (isGone || has(GONE)) return GONE;
    return has(WAITING) || chain.some((each) => each.is_placed === 0) ? WAITING : null;
  };

  return {
    take: (db, id, { folders, words, lead }) => {
      if (lead !== undefined)
        db.run("UPDATE sessions SET lead_id = $lead WHERE id = $id AND lead_id IS NULL", {
          id,
          lead,
        });
      const isFirst = !db.get("SELECT 1 FROM places WHERE session = $id LIMIT 1", { id });
      const wasSeen = (folder: string) =>
        db.get("SELECT 1 FROM places WHERE session = $id AND place = $place", {
          id,
          place: seen(folder),
        }) !== undefined;
      const isGone = folders.some((each) => judge(each) === "gone" && !wasSeen(each));
      db.run("INSERT OR IGNORE INTO places SELECT $id, value FROM json_each($places)", {
        id,
        places: JSON.stringify(
          folders.flatMap((each) => [
            ...placesOf(each),
            ...(judge(each) === "gone" ? [] : [seen(each)]),
          ]),
        ),
      });
      if (folders.some((each) => judge(each) === "out")) leaveOut(db, [id]);
      const chain = db.all(CHAIN, { id });
      const state = stateOf(chain, isGone);
      if (state === LEFT_OUT) return leaveOut(db, [id]);
      if (state !== null) {
        db.run("UPDATE sessions SET words_state = $state WHERE id = $id", { id, state });
        return;
      }
      // Its helpers waited to know where it was.
      if (isFirst && folders.length)
        for (const each of familyOf(db, [id]).filter((helper) => helper !== id))
          if (db.get("SELECT 1 FROM sessions WHERE id = $id AND words_state = 1", { id: each }))
            readAgain(db, each);
      if (setting === "off") return;
      const after = Math.max(
        metaNumber(db, AFTER),
        ...chain.flatMap((each) => [Number(each.words_after), Number(each.forgotten)]),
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

const sessionsAt = (db: SqlDb, places: readonly number[]): number[] =>
  db
    .all(
      "SELECT DISTINCT session FROM places WHERE place IN (SELECT value FROM json_each($places))",
      {
        places: JSON.stringify(places),
      },
    )
    .map(({ session }) => Number(session));

/** A folder, and when it is a worktree its whole clone. */
const repoPlaces = (repo: string): number[] => {
  const clone = fs.existsSync(path.join(repo, ".git")) ? cloneResolver()(repo) : null;
  return [path.resolve(repo), ...(clone ? [clone.common] : [])].map(hash48);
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
  const here = repo === undefined ? null : new Set(sessionsAt(store.db, repoPlaces(repo)));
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
  const places = typeof what === "object" && "repo" in what ? repoPlaces(what.repo) : [];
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
