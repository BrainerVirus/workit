// Workit's own events (docs/specs/events-db.md): `<state>/workit.db`, opened
// under the threads store's rules (0600, WAL, sliced busy waits, forward-only
// migrations, a newer schema refused before any write). Events are numbers and
// keyed hashes only: every column is INTEGER or REAL except meta(key, value)
// and the CLI state table last_failures, whose text only the CLI reads.
//
// No hook loads this module (docs/specs/threads.md#hooks): hooks append to
// the denial spool (hooks/deny-spool.ts) and the CLI moves it in here.
import { createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import { stateDir } from "../../core/workit-paths.mjs";
import { type Migration, openSqliteStore, type ThreadsStore } from "../threads/store";

export const EVENTS_DB = "workit.db";

/** Each entry migrates from the version before it; index 0 makes v1. Forward-only. */
const MIGRATIONS: readonly Migration[] = [
  {
    change: "breaking",
    sql: `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE runs (
     id INTEGER PRIMARY KEY,
     at INTEGER NOT NULL,
     verb INTEGER NOT NULL,
     sub INTEGER NOT NULL,
     code INTEGER NOT NULL,
     reason INTEGER NOT NULL,
     handoff INTEGER NOT NULL,
     exit INTEGER NOT NULL,
     duration_ms INTEGER NOT NULL,
     repo INTEGER,
     branch INTEGER
   ) STRICT;
   CREATE TABLE verdicts (
     run INTEGER NOT NULL REFERENCES runs (id),
     at INTEGER NOT NULL,
     result INTEGER NOT NULL,
     repo INTEGER,
     branch INTEGER
   ) STRICT;
   CREATE TABLE checks (
     run INTEGER NOT NULL REFERENCES runs (id),
     at INTEGER NOT NULL,
     name INTEGER NOT NULL,
     exit INTEGER NOT NULL,
     duration_ms INTEGER NOT NULL,
     cpu_ms INTEGER,
     max_rss_kb INTEGER,
     repo INTEGER
   ) STRICT;
   CREATE TABLE hook_denials (
     at INTEGER NOT NULL,
     host INTEGER NOT NULL,
     rule INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX runs_at ON runs (at);
   CREATE INDEX hook_denials_at ON hook_denials (at);`,
  },
  // v2: CLI state (docs/specs/events-db.md#cli-state); session is a keyed hash.
  // Additive: a v1 build never reads last_failures (compat_version 1).
  {
    change: "additive",
    sql: `CREATE TABLE last_failures (
     session INTEGER PRIMARY KEY,
     at INTEGER NOT NULL,
     verb TEXT NOT NULL,
     exit INTEGER NOT NULL,
     text TEXT NOT NULL
   ) STRICT;`,
  },
  // v3: deterministic integer deduplication key for per-burst hook-denial spool
  // files so concurrent drains or a crash between COMMIT and unlink never insert
  // duplicate rows. Additive: v1/v2 builds insert NULL (compat_version 1).
  {
    change: "additive",
    sql: `ALTER TABLE hook_denials ADD COLUMN dedup_key INTEGER;
   CREATE UNIQUE INDEX hook_denials_dedup_key ON hook_denials (dedup_key);`,
  },
  // v4: agent hand-off events recorded from host plugins (e.g. OpenCode) via
  // `<state>/agent-handoffs/` per-burst spool files (#1202). Every column is an
  // integer or keyed hash; `handoffs_since` records when counting began without
  // rewriting past numbers. Additive: v1-v3 builds ignore it (compat_version 1).
  {
    change: "additive",
    sql: `CREATE TABLE agent_handoffs (
     at INTEGER NOT NULL,
     host INTEGER NOT NULL,
     session INTEGER NOT NULL,
     dedup_key INTEGER NOT NULL UNIQUE
   ) STRICT;
   CREATE INDEX agent_handoffs_at ON agent_handoffs (at);
   INSERT OR IGNORE INTO meta (key, value)
     VALUES ('handoffs_since', CAST(strftime('%s', 'now') AS TEXT) || '000');`,
  },
];

/** `<state>/workit.db` for `env`. */
const eventsDbFile = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(stateDir(env), EVENTS_DB);

/**
 * Opens (creating and migrating when needed) `<state>/workit.db`; throws as
 * openSqliteStore does. The event writer passes a short busy timeout.
 */
export const openEventsStore = (
  options: { env?: NodeJS.ProcessEnv; busyTimeoutMs?: number } = {},
): ThreadsStore =>
  openSqliteStore(eventsDbFile(options.env ?? process.env), MIGRATIONS, {
    busyTimeoutMs: options.busyTimeoutMs,
  });

const SALT_KEY = "hash_salt";

/**
 * The file's random HMAC key, made on first use inside the caller's write
 * transaction. It never leaves workit.db, so a hash means nothing elsewhere.
 */
export const hashKey = (store: ThreadsStore): Buffer => {
  const row = store.db.get("SELECT value FROM meta WHERE key = $key", { key: SALT_KEY });
  if (row && typeof row.value === "string") return Buffer.from(row.value, "hex");
  const salt = randomBytes(32);
  store.db.run("INSERT INTO meta (key, value) VALUES ($key, $value)", {
    key: SALT_KEY,
    value: salt.toString("hex"),
  });
  return salt;
};

/** HMAC-SHA256 of `value` under `key`, as its first 8 bytes (a signed 64-bit INTEGER); null stays null. */
export const keyedHash = (key: Buffer, value: string | null | undefined): bigint | null =>
  value ? createHmac("sha256", key).update(value).digest().readBigInt64BE(0) : null;
