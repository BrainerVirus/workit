// Blobs by digest across the per-clone store.db and the files stored before
// it: `workit check` writes each log to store.db (store/clone-db), and a read
// tries store.db first, then `blobs/logs` and `blobs/captures`. CLI only: no
// hook loads this module, since it reaches SQLite.
import fs from "node:fs";
import path from "node:path";
import { getBlob, pruneBlobs, putBlob, type BlobPruneReport } from "../store/clone-db/blobs";
import { openStoreDb, storeDbFile } from "../store/clone-db/schema";
import { pruneTasks, type TaskPruneReport } from "../store/clone-db/tasks";

const DIGEST = /^sha256:([0-9a-f]{64})$/u;

const hexOf = (digest: string): string | null => DIGEST.exec(digest)?.[1] ?? null;

/** Stores `content`, whose digest is `sha256:<hex>`, in store.db; false when it could not. */
export const putStoreBlob = (
  storeRoot: string,
  digest: string,
  content: string | Buffer,
  now = Date.now(),
): boolean => {
  const hex = hexOf(digest);
  if (!hex) return false;
  try {
    const store = openStoreDb(storeRoot);
    try {
      putBlob(store, hex, Buffer.from(content), now);
    } finally {
      store.close();
    }
    return true;
  } catch {
    return false;
  }
};

const readFile = (file: string): Buffer | null => {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
};

/** A blob stored as a file: `blobs/logs/<hex>.log` or `blobs/captures/<hex>[.<ext>]`. */
const readFileBlob = (storeRoot: string, hex: string): Buffer | null => {
  const log = readFile(path.join(storeRoot, "blobs", "logs", `${hex}.log`));
  if (log) return log;
  const captures = path.join(storeRoot, "blobs", "captures");
  let names: string[];
  try {
    names = fs.readdirSync(captures);
  } catch {
    return null;
  }
  const name = names.find(
    (item) => item === hex || (item.startsWith(`${hex}.`) && !item.endsWith(".tmp")),
  );
  return name ? readFile(path.join(captures, name)) : null;
};

/**
 * The blob `digest` (`sha256:<hex>`) names: from store.db, else from a file
 * stored before it; null when neither holds it. A read never creates store.db.
 */
export const readBlob = (storeRoot: string, digest: string): Buffer | null => {
  const hex = hexOf(digest);
  if (!hex) return null;
  if (fs.existsSync(storeDbFile(storeRoot)))
    try {
      const store = openStoreDb(storeRoot);
      try {
        const found = getBlob(store, hex);
        if (found) return found;
      } finally {
        store.close();
      }
    } catch {
      // An unreadable store.db: the files still answer.
    }
  return readFileBlob(storeRoot, hex);
};

/** Every sha256 hex a ledger row names: a check's logDigest, a verdict's captures and checkEvidence. */
export const referencedDigests = (rows: readonly unknown[]): Set<string> => {
  const found = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      const hex = hexOf(value);
      if (hex) found.add(hex);
    } else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (value && typeof value === "object")
      for (const item of Object.values(value)) walk(item);
  };
  for (const row of rows) walk(row);
  return found;
};

export type StoreDbGcReport = {
  blobs: BlobPruneReport;
  tasks: TaskPruneReport;
  /** How much smaller store.db (with its WAL) is after VACUUM; 0 on a dry run. */
  reclaimedBytes: number;
  /** Why VACUUM failed, when it did; the prunes before it are committed either way. */
  vacuumError?: string;
};

const fileSize = (file: string): number => {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
};

const storeDbBytes = (storeRoot: string): number =>
  fileSize(storeDbFile(storeRoot)) + fileSize(`${storeDbFile(storeRoot)}-wal`);

/**
 * `workit gc --store`: drops store.db blobs no row names that are older than
 * 30 days (BLOB_UNREFERENCED_MS) and the rows of tasks whose `tasks/<id>/`
 * dir is gone, then VACUUMs. Null when there is no store.db yet.
 */
export const gcStoreDb = (
  storeRoot: string,
  referenced: ReadonlySet<string>,
  options: { now?: number; dryRun?: boolean } = {},
): StoreDbGcReport | null => {
  if (!fs.existsSync(storeDbFile(storeRoot))) return null;
  const before = storeDbBytes(storeRoot);
  const store = openStoreDb(storeRoot);
  const tasksDir = path.join(storeRoot, "tasks");
  let report: Omit<StoreDbGcReport, "reclaimedBytes">;
  try {
    report = {
      blobs: pruneBlobs(store, { referenced, ...options }),
      // No tasks/ directory at all reads as unknown, not as every task gone.
      tasks: fs.existsSync(tasksDir)
        ? pruneTasks(store, (taskId) => fs.existsSync(path.join(tasksDir, taskId)), options.dryRun)
        : { removed: 0, kept: 0 },
    };
    if (!options.dryRun)
      try {
        store.db.exec("VACUUM");
        store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch (error) {
        report.vacuumError = error instanceof Error ? error.message : String(error);
      }
  } finally {
    store.close();
  }
  return {
    ...report,
    reclaimedBytes: options.dryRun ? 0 : Math.max(0, before - storeDbBytes(storeRoot)),
  };
};
