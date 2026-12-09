// Each session's last failing verb and its exit text (#916 item 6), so
// `workit feedback` fills `--verb` and the exit text in by itself. One row per
// session in workit.db's `last_failures` (docs/specs/events-db.md#cli-state),
// keyed by WORKIT_SESSION_ID (else `terminal`) as a keyed hash; the next
// failure in that session replaces it, and rows older than FRESH_MS go on
// each write. Kept raw on the machine: feedback redacts it into the draft.
//
// An older Workit kept one file per session in `<state>/last-failure/`: the
// first open here imports them all and deletes the dir (#1057).
import { readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { stateDir as workitStateDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import type { SqlDb } from "@workit-dev/core/src/store/threads/sqlite";
import { hashKey, keyedHash, openEventsStore } from "@workit-dev/core/src/store/events/store";
import type { Io } from "./output";

export type LastFailure = { at: number; verb: string; exit: number; text: string };

/** The exit text kept: its last characters, where the error and unblock lines are. */
const TEXT_LIMIT = 4_000;
const VERB_LIMIT = 500;
/** An older failure is not the one the agent is reporting. */
export const FRESH_MS = 24 * 60 * 60 * 1000;
/** How long a failing run waits for another writer's lock before it drops the hint. */
const BUSY_TIMEOUT_MS = 50;

/** The session as the older files named it (`:` read as `_`), so an imported row matches. */
const sessionKey = (env: NodeJS.ProcessEnv): string =>
  (env.WORKIT_SESSION_ID?.trim() || "terminal")
    .replaceAll(/[^\w.:-]+/gu, "_")
    .slice(0, 120)
    .replaceAll(":", "_");

const legacyDir = (env: NodeJS.ProcessEnv): string =>
  path.join(workitStateDir(env), "last-failure");

const parse = (text: string): LastFailure | null => {
  try {
    const value = JSON.parse(text) as Partial<LastFailure>;
    return typeof value.at === "number" &&
      typeof value.verb === "string" &&
      typeof value.exit === "number" &&
      typeof value.text === "string"
      ? { at: value.at, verb: value.verb, exit: value.exit, text: value.text }
      : null;
  } catch {
    return null;
  }
};

/** Keeps `record` as `session`'s row unless the row holds a newer one. */
const upsert = (db: SqlDb, session: bigint | null, record: LastFailure): void => {
  db.run(
    `INSERT INTO last_failures (session, at, verb, exit, text)
     VALUES ($session, $at, $verb, $exit, $text)
     ON CONFLICT (session) DO UPDATE SET at = excluded.at, verb = excluded.verb,
       exit = excluded.exit, text = excluded.text
     WHERE excluded.at >= last_failures.at`,
    { session, ...record },
  );
};

/**
 * Runs `body` in one workit.db transaction after importing an older Workit's
 * files, which are deleted once it commits. Null when workit.db cannot be
 * used: only the hint is lost.
 */
const withFailures = <T>(env: NodeJS.ProcessEnv, body: (db: SqlDb, key: Buffer) => T): T | null => {
  let store: ReturnType<typeof openEventsStore> | null = null;
  try {
    store = openEventsStore({ env, busyTimeoutMs: BUSY_TIMEOUT_MS });
    const dir = legacyDir(env);
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith(".json"));
    } catch {
      // No files from an older Workit.
    }
    const result = store.write((db) => {
      const key = hashKey(store!);
      for (const name of names) {
        let record: LastFailure | null = null;
        try {
          record = parse(readFileSync(path.join(dir, name), "utf8"));
        } catch {
          // Unreadable: dropped with the dir.
        }
        if (record) upsert(db, keyedHash(key, name.slice(0, -".json".length)), record);
      }
      return body(db, key);
    });
    if (names.length) rmSync(dir, { recursive: true, force: true });
    return result;
  } catch {
    return null;
  } finally {
    store?.close();
  }
};

/** `workit <argv>`, each word with spaces or quotes shell-quoted. */
export const verbLine = (argv: readonly string[]): string =>
  ["workit", ...argv]
    .map((word) => (/^[\w./:=@%+,-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`))
    .join(" ")
    .slice(0, VERB_LIMIT);

/**
 * Run `run`, keeping what it writes; on a non-zero exit record it as this
 * session's last failure. Recording never fails the verb.
 */
export async function recordingFailure(
  io: Io,
  argv: readonly string[],
  run: (io: Io) => Promise<number>,
  now: () => number = Date.now,
): Promise<number> {
  let text = "";
  const keep = (chunk: string) => {
    text = (text + chunk).slice(-TEXT_LIMIT);
  };
  const code = await run({
    ...io,
    stdout: (chunk) => {
      keep(chunk);
      io.stdout(chunk);
    },
    stderr: (chunk) => {
      keep(chunk);
      io.stderr(chunk);
    },
  });
  if (code !== 0) {
    const record: LastFailure = { at: now(), verb: verbLine(argv), exit: code, text };
    withFailures(io.env, (db, key) => {
      upsert(db, keyedHash(key, sessionKey(io.env)), record);
      db.run("DELETE FROM last_failures WHERE at < $cutoff", { cutoff: record.at - FRESH_MS });
    });
  }
  return code;
}

/** This session's last failure when it is under a day old, else null. */
export function readLastFailure(
  env: NodeJS.ProcessEnv,
  now: () => number = Date.now,
): LastFailure | null {
  const row = withFailures(env, (db, key) =>
    db.get("SELECT at, verb, exit, text FROM last_failures WHERE session = $session", {
      session: keyedHash(key, sessionKey(env)),
    }),
  );
  if (!row || typeof row.verb !== "string" || typeof row.text !== "string") return null;
  const record: LastFailure = {
    at: Number(row.at),
    verb: row.verb,
    exit: Number(row.exit),
    text: row.text,
  };
  return now() - record.at <= FRESH_MS ? record : null;
}
