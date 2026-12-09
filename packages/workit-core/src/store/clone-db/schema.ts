// The per-clone store (roadmap step 10, #1057): `<store root>/store.db`, the
// store root being `<git common dir>/workit` (or a non-git folder's store),
// so every worktree of a clone shares it. Opened under the threads store's
// rules (0600, WAL, forward-only migrations). Later slices append migrations;
// a migration is never edited once released.
//
// No hook loads this module: the write gate guards the file like the ledger.
import path from "node:path";
import { type Migration, openSqliteStore, type ThreadsStore } from "../threads/store";

const STORE_DB = "store.db";

/**
 * Each entry migrates from the version before it; index 0 makes v1. Forward-only.
 * v1: `blob` holds content-addressed blobs (check logs): the raw sha256 as
 * `digest`, the zstd-compressed bytes, the raw size and when it was last
 * stored (epoch ms).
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
