// The per-clone store (roadmap step 10, #1057): `<store root>/store.db`, the
// store root being `<git common dir>/workit` (or a non-git folder's store),
// so every worktree of a clone shares it. Opened under the threads store's
// rules (0600, WAL, forward-only migrations). Later slices append migrations;
// a migration is never edited once released.
//
// No hook loads this module: the write gate guards the file like the ledger.
import path from "node:path";
import { type Migration, openSqliteStore, type ThreadsStore } from "../threads/store";
import { setStoreDbOpener } from "./tasks";

const STORE_DB = "store.db";

/**
 * Each entry migrates from the version before it; index 0 makes v1. Forward-only.
 * v1: `blob` holds content-addressed blobs (check logs): the raw sha256 as
 * `digest`, the zstd-compressed bytes, the raw size and when it was last
 * stored (epoch ms).
 * v2: tasks (#1057), mirrored from `tasks/<id>/events.jsonl` (clone-db/tasks.ts):
 * `task` holds each imported task's reduced state after its last stored
 * event and where that event starts in the file; `task_event` holds each
 * event once, zstd-compressed JSON keyed by (task, seq).
 * v3: a copy of `ledger/ledger.jsonl` (clone-db/ledger.ts): `ledger` holds
 * each row readLedger reads, by its seq, with its id, the sha256 of its line
 * and the zstd line; meta `ledger_offset` is the byte where the next import
 * starts.
 */
const MIGRATIONS: readonly Migration[] = [
  {
    change: "breaking",
    sql: `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE blob (
     digest BLOB PRIMARY KEY,
     bytes BLOB NOT NULL,
     size INTEGER NOT NULL,
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX blob_created ON blob (created_at);`,
  },
  {
    // v2: the CLI's copy of tasks (docs/specs/store-db.md#tasks). Additive: new
    // tables only, so a build that knows v1 keeps reading and writing blobs.
    change: "additive",
    sql: `CREATE TABLE task (
     id BLOB PRIMARY KEY,
     seq INTEGER NOT NULL,
     last_id BLOB NOT NULL,
     log_start INTEGER NOT NULL,
     snapshot_seq INTEGER NOT NULL,
     state BLOB NOT NULL
   ) STRICT;
   CREATE TABLE task_event (
     task BLOB NOT NULL,
     seq INTEGER NOT NULL,
     body BLOB NOT NULL,
     PRIMARY KEY (task, seq)
   ) STRICT, WITHOUT ROWID;`,
  },
  {
    // v3: the ledger's copy (docs/specs/store-db.md#ledger). Additive: a new
    // table only; ledger.jsonl stays the only write target.
    change: "additive",
    sql: `CREATE TABLE ledger (
     seq INTEGER PRIMARY KEY,
     id BLOB NOT NULL,
     hash BLOB NOT NULL,
     body BLOB NOT NULL
   ) STRICT;`,
  },
];

/** `<storeRoot>/store.db`. */
export const storeDbFile = (storeRoot: string): string => path.join(storeRoot, STORE_DB);

/** Opens (creating and migrating when needed) `<storeRoot>/store.db`; see openSqliteStore. */
export const openStoreDb = (storeRoot: string): ThreadsStore => {
  const store = openSqliteStore(storeDbFile(storeRoot), MIGRATIONS);
  // A crash may lose the last commits under NORMAL, never corrupt the file.
  store.db.exec("PRAGMA synchronous = NORMAL");
  return store;
};

// TaskStore opens store.db through this, never by import (clone-db/tasks.ts).
setStoreDbOpener(openStoreDb);
