// The per-user session index (docs/specs/index-db.md): `<state>/index.db`,
// opened under the threads store's rules (0600, WAL, forward-only migrations).
// It holds numbers read from the hosts' own session stores; the only TEXT
// columns are the native session id, cwd, git branch and model (a repo rule,
// `sqlite-text-column`, holds the allow-list). What was typed and answered is
// packed in `packs`, secrets masked (docs/specs/session-words.md). No title,
// thinking, tool input or tool output is ever stored.
//
// No hook loads this module.
import path from "node:path";
import { stateDir } from "../../core/workit-paths.mjs";
import { PACK_TABLE } from "../pack";
import type { SqlDb } from "../threads/sqlite";
import { type Migration, openSqliteStore, type ThreadsStore } from "../threads/store";

const INDEX_DB = "index.db";

/**
 * Host enum stored as an INTEGER. Append-only: a value is never reused.
 * cursor and pi are retired hosts: their rows still read, under their name.
 */
export const HOSTS = ["claude-code", "codex", "opencode", "cursor", "pi", "antigravity"] as const;
export type HostName = (typeof HOSTS)[number];

/** The hosts Workit supports: `--host` takes one of these, and only these resume or answer. */
export const SESSION_HOSTS = [
  "claude-code",
  "codex",
  "opencode",
  "antigravity",
] as const satisfies readonly HostName[];
export type SessionHost = (typeof SESSION_HOSTS)[number];
export const isSessionHost = (host: string): host is SessionHost =>
  (SESSION_HOSTS as readonly string[]).includes(host);
/** 0 for `unknown`: a session that only Workit's own records name. */
export const hostId = (host: HostName | "unknown"): number =>
  (HOSTS as readonly string[]).indexOf(host) + 1;
export const hostName = (id: number): HostName | "unknown" => HOSTS[id - 1] ?? "unknown";

/**
 * The closed list of refusal codes the Claude Code reader counts in Workit's
 * tool results, stored as `index + 1`. Append-only. `other` counts a
 * snake_case refusal code not on the list (`*_denied`, `*_required`, ...).
 */
export const REFUSAL_CODES = [
  "grant_required",
  "approval_refused",
  "branch_policy_denied",
  "NEEDS_VERDICT",
  "recovery_required",
  "invalid_input",
  "protected_ref",
  "protected_branch",
  "head_moved",
  "branch_mismatch",
  "approval_not_bound",
  "requirements_unsatisfied",
  "permission_denied",
  "merge_conflict",
  "retry_as",
  "before_stopping",
  "auto_mode_denied",
  "permission_refused",
  "destructive_or_unwanted",
  "other",
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

/** Each entry migrates from the version before it; index 0 makes v1. Forward-only. */
const MIGRATIONS: readonly Migration[] = [
  {
    change: "breaking",
    sql: `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE sessions (
     id INTEGER PRIMARY KEY,
     host INTEGER NOT NULL,
     native_id TEXT NOT NULL,
     lead_id INTEGER REFERENCES sessions (id),
     is_subagent INTEGER NOT NULL DEFAULT 0,
     started_ms INTEGER,
     updated_ms INTEGER,
     model TEXT,
     cwd TEXT,
     git_branch TEXT,
     input_tokens INTEGER,
     output_tokens INTEGER,
     reasoning_tokens INTEGER,
     cache_read_tokens INTEGER,
     cache_write_tokens INTEGER,
     total_tokens INTEGER NOT NULL DEFAULT 0,
     cost_micro INTEGER,
     tool_calls INTEGER,
     workit_calls INTEGER,
     hook_denials INTEGER,
     refusals INTEGER,
     handoffs INTEGER,
     UNIQUE (host, native_id)
   ) STRICT;
   CREATE INDEX sessions_updated ON sessions (updated_ms);
   CREATE TABLE session_refusals (
     session_id INTEGER NOT NULL REFERENCES sessions (id),
     code INTEGER NOT NULL,
     count INTEGER NOT NULL,
     PRIMARY KEY (session_id, code)
   ) STRICT;
   CREATE TABLE sources (
     path_hash INTEGER PRIMARY KEY,
     session_id INTEGER NOT NULL REFERENCES sessions (id),
     inode INTEGER NOT NULL,
     size INTEGER NOT NULL,
     offset INTEGER NOT NULL,
     head INTEGER,
     last_message INTEGER
   ) STRICT;
   CREATE TABLE marks (host INTEGER PRIMARY KEY, mark INTEGER NOT NULL) STRICT;`,
  },
  {
    // v2: the words of sessions (docs/specs/session-words.md). `places`: each folder a session was in,
    // with what was read of it at the time: where it really is, the main work tree of its clone, and the keys
    // of its origin, one a line. `forgotten`: nothing said there up to `at` is kept.
    // `words_state`: see words.ts; `words_seq`: the last OpenCode message read. The trigger also runs when
    // an older Workit deletes a session: a new one could get its id.
    change: "additive",
    sql: `${PACK_TABLE}
   ALTER TABLE sessions ADD COLUMN words_state INTEGER;
   ALTER TABLE sessions ADD COLUMN words_seq INTEGER;
   ALTER TABLE sessions ADD COLUMN words_after INTEGER;
   CREATE TABLE places (session INTEGER NOT NULL, path TEXT NOT NULL, real TEXT, top TEXT, remote TEXT, PRIMARY KEY (session, path)) STRICT, WITHOUT ROWID;
   CREATE TABLE forgotten (place TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;
   CREATE TABLE records (repo INTEGER PRIMARY KEY, read_ms INTEGER NOT NULL) STRICT;
   CREATE TRIGGER sessions_gone AFTER DELETE ON sessions BEGIN
     DELETE FROM packs WHERE owner = old.id;
     DELETE FROM places WHERE session = old.id;
   END;`,
  },
];

/** `<state>/index.db` for `env`. */
export const indexDbFile = (env: NodeJS.ProcessEnv): string => path.join(stateDir(env), INDEX_DB);

/** Opens (creating and migrating when needed) `<state>/index.db`; see openSqliteStore. */
export const openIndexDb = (env: NodeJS.ProcessEnv): ThreadsStore => {
  const store = openSqliteStore(indexDbFile(env), MIGRATIONS);
  // A rebuildable index: WAL with NORMAL sync never corrupts, it may only lose the last commits.
  store.db.exec("PRAGMA synchronous = NORMAL");
  // What is deleted is overwritten.
  store.db.exec("PRAGMA secure_delete = ON");
  return store;
};

/** The row id of the host's session `nativeId`, inserted with zero counters when new. */
export const sessionRow = (db: SqlDb, host: HostName | "unknown", nativeId: string): number => {
  const params = { host: hostId(host), native: nativeId };
  const found = db.get(
    "SELECT id FROM sessions WHERE host = $host AND native_id = $native",
    params,
  );
  if (found) return Number(found.id);
  db.run("INSERT INTO sessions (host, native_id) VALUES ($host, $native)", params);
  return Number(
    db.get("SELECT id FROM sessions WHERE host = $host AND native_id = $native", params)?.id,
  );
};

/** The host's watermark (0 before its first sync). */
export const readMark = (db: SqlDb, host: HostName): number =>
  Number(db.get("SELECT mark FROM marks WHERE host = $host", { host: hostId(host) })?.mark ?? 0);

export const writeMark = (db: SqlDb, host: HostName, mark: number): void => {
  db.run(
    "INSERT INTO marks (host, mark) VALUES ($host, $mark) " +
      "ON CONFLICT (host) DO UPDATE SET mark = excluded.mark",
    { host: hostId(host), mark },
  );
};
