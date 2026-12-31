// The words of sessions in index.db (docs/specs/session-words.md): what of a
// transcript is a word, whether it may be kept, and how it is found and deleted
// again. `Keeper.keep` is the only way in, and masks each text first.
import fs from "node:fs";
import path from "node:path";
import { configDir } from "../../core/workit-paths.mjs";
import { readWorkspacesResult, resolveWorkspaceFromEntries } from "../../core/workspaces";
import { redactProse } from "../../forge/redact";
import { ownWords, relayedMessage } from "../../hooks/prompt-text";
import { cloneResolver } from "../../stats/ledgers";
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
const KEEP_MS = KEEP_DAYS * 86_400_000;

/** Blocks that the host or a plugin wrote, one or more behind each other: a tag has two words, and the first starts a line. */
const HOST_BLOCKS = /^(?:\s*<([a-z]+[-_][\w-]+)(?=[\s>])[^>]*>[^]*?(?:<\/\1>|(?![^])))+/gmu;
/** How Claude Code writes `/review the login form`. */
const COMMAND =
  /<command-name>(?<name>[^<]*)<\/command-name>[^]*?<command-args>(?<args>[^]+?)<\/command-args>/u;
/** What `workit sessions continue-in` starts a host with, and Claude Code's mark of a stopped turn. */
const NOT_TYPED = /^\s*(?:Continue the work of [\w-]+ session |\[Request interrupted by user)/u;

/** What the person typed themselves in a message: without pasted text and what a host or a plugin added. */
export const typedText = (message: string): string => {
  if (NOT_TYPED.test(message) || relayedMessage(message)) return "";
  const command = COMMAND.exec(message)?.groups;
  if (command) return `${command.name} ${command.args}`.trim();
  return ownWords(message).replace(HOST_BLOCKS, "").trim();
};

// ---------------------------------------------------------------------------
// the setting

/** `sessionWords` of config.json: off, or the workspaces that are left out. What cannot be read is off. */
export const wordsSetting = (env: NodeJS.ProcessEnv): "off" | { except: string[] } => {
  try {
    const { sessionWords = "on" } = JSON.parse(
      fs.readFileSync(path.join(configDir(env), "config.json"), "utf8"),
    ) as { sessionWords?: unknown };
    if (sessionWords === "on") return { except: [] };
    const { except } = Object(sessionWords) as { except?: unknown };
    return Array.isArray(except) && except.every((name) => typeof name === "string")
      ? { except }
      : "off";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { except: [] } : "off";
  }
};

/** Whether the workspaces `except` leave out all of `folders`; a folder that is gone cannot be told, so it is left out. */
const leavesOut = (env: NodeJS.ProcessEnv, except: string[]): ((folder: string) => boolean) => {
  if (!except.length) return () => false;
  const read = readWorkspacesResult(configDir(env));
  const named = except.map((name) => read.entries.filter((entry) => entry.name === name));
  if (named.some((entries) => !entries.length)) return () => true;
  return (folder) =>
    !fs.existsSync(folder) ||
    named.some((entries) => resolveWorkspaceFromEntries(folder, entries, undefined, true) !== null);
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
/** That the person was told, since the setting is off, how to delete what is there. */
const TOLD = "words_told";

export type Keeper = {
  /** Adds `words` to the session `id`, in the caller's transaction. `folders`: where they were said. */
  keep(db: SqlDb, id: number, words: readonly Word[], folders: readonly string[]): void;
};

/** What one run may keep. The setting is read once, and an off one is noted at once. */
export const keeper = (store: ThreadsStore, env: NodeJS.ProcessEnv, now = Date.now()): Keeper => {
  const setting = wordsSetting(env);
  if (setting === "off") {
    store.write((db) => setMeta(db, AFTER, now));
    return { keep: () => {} };
  }
  const isLeftOut = leavesOut(env, setting.except);
  const cloneOf = cloneResolver();
  const known = new Map<string, boolean>();
  const leftOut = (folder: string): boolean => {
    // A worktree belongs to the workspace of its clone, wherever it is.
    const common = cloneOf(folder)?.common;
    const answer =
      known.get(folder) ??
      (isLeftOut(folder) || (common ? isLeftOut(path.dirname(common)) : false));
    known.set(folder, answer);
    return answer;
  };
  return {
    keep: (db, id, words, folders) => {
      if (!words.length) return;
      const session = db.get(
        "SELECT s.cwd, s.words_after, l.cwd AS lead_cwd FROM sessions s LEFT JOIN sessions l ON l.id = s.lead_id WHERE s.id = $id",
        { id },
      );
      // An agent may go to another folder, and its helper starts in one: each of them counts.
      const all = [...folders, session?.cwd, session?.lead_cwd].filter(
        (folder) => typeof folder === "string",
      );
      if (all.some(leftOut)) {
        db.run("UPDATE sessions SET words_after = $now WHERE id = $id", { id, now });
        return;
      }
      const clone = all.map(cloneOf).find((each) => each !== null);
      if (clone)
        db.run("UPDATE sessions SET repo = $repo WHERE id = $id", {
          id,
          repo: hash48(clone.common),
        });
      const after = Math.max(
        metaNumber(db, AFTER),
        Number(session?.words_after ?? 0),
        now - KEEP_MS,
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

/** Once after the setting went off, while words are still there: how to delete them. */
export const offNotice = (store: ThreadsStore, env: NodeJS.ProcessEnv): string | null => {
  const isOff = wordsSetting(env) === "off";
  const wasTold = metaNumber(store.db, TOLD) === 1;
  if (isOff === wasTold) return null;
  store.write((db) => setMeta(db, TOLD, isOff ? 1 : 0));
  return isOff && store.db.get("SELECT 1 FROM packs LIMIT 1")
    ? "Workit no longer keeps the words of your sessions. What it kept before is still there: `workit sessions forget --all --apply` deletes it."
    : null;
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
  "SELECT s.id, s.host, s.native_id, s.cwd, s.repo, s.model, l.native_id AS lead_native FROM sessions s LEFT JOIN sessions l ON l.id = s.lead_id";

/** Whether a session was in the folder `repo`, under it, or in another worktree of its clone. */
const inRepo = (repo: string): ((row: SqlRow) => boolean) => {
  const clone = cloneResolver()(repo);
  const isTop = clone !== null && fs.existsSync(path.join(repo, ".git"));
  return (row) =>
    under(typeof row.cwd === "string" ? row.cwd : null, repo) ||
    (isTop && Number(row.repo) === hash48(clone.common));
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
  const isHere = repo === undefined ? () => true : inRepo(repo);
  const sessions = new Map(
    store.db
      .all(SESSIONS)
      .filter((row) => (host === undefined || Number(row.host) === hostId(host)) && isHere(row))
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
      { host: host === "unknown" ? 0 : hostId(host), native },
    )
    .flatMap(({ body }) => unpack(body));

/** What `forget` deletes: one session with its helpers and theirs, all of a repository, or everything. */
export type Forget = { host: HostName | "unknown"; session: string } | { repo: string } | "all";

const WITH_HELPERS = `WITH RECURSIVE family (id) AS (
    SELECT id FROM sessions WHERE host = $host AND native_id = $native
    UNION SELECT s.id FROM sessions s JOIN family ON s.lead_id = family.id
  ) SELECT id FROM family`;

/**
 * Deletes the words, and lets nothing said until now in again; answers how many sessions had some.
 * `isApplied: false` only counts. The numbers of the sessions stay.
 */
export const forgetWords = (
  store: ThreadsStore,
  what: Forget,
  isApplied: boolean,
  now = Date.now(),
): number => {
  const rows =
    what === "all"
      ? store.db.all("SELECT id FROM sessions")
      : "repo" in what
        ? store.db.all(SESSIONS).filter(inRepo(what.repo))
        : store.db.all(WITH_HELPERS, {
            host: what.host === "unknown" ? 0 : hostId(what.host),
            native: what.session,
          });
  const ids = rows.map(({ id }) => Number(id));
  const owners = new Set(
    store.db.all("SELECT DISTINCT owner FROM packs").map(({ owner }) => Number(owner)),
  );
  const count = ids.filter((id) => owners.has(id)).length;
  if (!isApplied) return count;
  store.write((db) => {
    if (what === "all") setMeta(db, AFTER, now);
    for (const id of ids) {
      dropOwner(db, id);
      db.run("UPDATE sessions SET words_after = $now WHERE id = $id", { id, now });
    }
  });
  // What a deleted or an older row held is still in the file's free pages and in its log.
  store.db.exec("PRAGMA busy_timeout = 5000");
  store.db.exec("VACUUM");
  store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return count;
};

/** Drops what is over KEEP_DAYS old. */
export const dropOldWords = (store: ThreadsStore, now: number): void => {
  store.write((db) => dropBefore(db, now - KEEP_MS));
};
