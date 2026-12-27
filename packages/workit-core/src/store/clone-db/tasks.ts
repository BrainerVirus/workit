// Tasks in the per-clone store.db (schema.ts v2). `tasks/<id>/events.jsonl`
// stays complete and is what hooks, in-process hosts and older runtimes read;
// the CLI's TaskStore imports a task on first touch and stores each later
// event once (core/task-store.ts). Bodies are zstd-compressed JSON.
//
// This module reaches no SQLite code (types only): TaskStore, which a hook
// loads, imports it and opens store.db through storeDbOpener, which
// schema.ts sets as it loads (the CLI router loads it); a process that never
// loads schema.ts keeps tasks in files only.
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { StoreEvent } from "../event-log";
import type { ThreadsStore } from "../threads/store";

const OPENER = Symbol.for("workit.storeDbOpener");

/** Called by schema.ts as it loads. */
export const setStoreDbOpener = (open: (storeRoot: string) => ThreadsStore): void => {
  (globalThis as Record<symbol, unknown>)[OPENER] = open;
};

/** openStoreDb when this process loaded schema.ts, else null. */
export const storeDbOpener = (): ((storeRoot: string) => ThreadsStore) | null => {
  const open = (globalThis as Record<symbol, unknown>)[OPENER];
  return typeof open === "function" ? (open as (storeRoot: string) => ThreadsStore) : null;
};

const held = new Map<string, { db: ThreadsStore | null; depth: number }>();

/**
 * Runs `body` with `storeRoot`'s store.db (null when this process cannot open
 * it). Re-entrant: nested calls share the connection the outermost one opened,
 * and it is closed as that call ends, so no connection outlives a call (Windows
 * cannot remove a store directory while one holds its file).
 */
export const withStoreDb = <T>(storeRoot: string, body: (db: ThreadsStore | null) => T): T => {
  let entry = held.get(storeRoot);
  if (!entry) {
    let db: ThreadsStore | null = null;
    try {
      db = storeDbOpener()?.(storeRoot) ?? null;
    } catch {}
    entry = { db, depth: 0 };
    held.set(storeRoot, entry);
  }
  entry.depth += 1;
  try {
    return body(entry.db);
  } finally {
    entry.depth -= 1;
    if (entry.depth === 0) {
      held.delete(storeRoot);
      try {
        entry.db?.close();
      } catch {}
    }
  }
};

/** A task's reduced state, as its snapshot.json holds it. */
export type TaskState = { record: unknown; key: unknown; legacy: unknown };

export type TaskRow = {
  /** Seq and id of the last event stored. */
  seq: number;
  lastId: string;
  /** Byte offset in events.jsonl where that event starts. */
  logStart: number;
  /** Seq the task's snapshot.json was last written at (0: none known). */
  snapshotSeq: number;
  /** The state after that event. */
  state: TaskState;
};

const text = (value: string): Uint8Array => Buffer.from(value, "utf8");
const pack = (value: unknown): Uint8Array => zstdCompressSync(Buffer.from(JSON.stringify(value)));
const unpack = (bytes: unknown): unknown =>
  JSON.parse(zstdDecompressSync(bytes as Uint8Array).toString("utf8"));

/** The stored row of `taskId`, or null when it was never imported. */
export const readTaskRow = (store: ThreadsStore, taskId: string): TaskRow | null => {
  const row = store.db.get(
    "SELECT seq, last_id, log_start, snapshot_seq, state FROM task WHERE id = $id",
    { id: text(taskId) },
  );
  return row
    ? {
        seq: Number(row.seq),
        lastId: Buffer.from(row.last_id as Uint8Array).toString("utf8"),
        logStart: Number(row.log_start),
        snapshotSeq: Number(row.snapshot_seq),
        state: unpack(row.state) as TaskState,
      }
    : null;
};

/** The stored events of `taskId`, oldest first. */
export const taskEvents = (store: ThreadsStore, taskId: string): StoreEvent[] =>
  store.db
    .all("SELECT body FROM task_event WHERE task = $task ORDER BY seq", { task: text(taskId) })
    .map((row) => unpack(row.body) as StoreEvent);

/**
 * Stores `events` and `row` for `taskId` in one transaction. `after` is the
 * seq the stored row must have (null: no row yet); "replace" swaps every
 * stored event for `events` unless a newer seq is already stored, or a row at
 * the same seq already has an equal or smaller `logStart` (so post-compaction
 * logs with a strictly smaller `logStart` heal store.db while stale
 * pre-compaction readers are rejected). Returns false, storing nothing, when
 * the stored row is not the one expected.
 */
export const saveTask = (
  store: ThreadsStore,
  taskId: string,
  after: number | null | "replace",
  events: readonly StoreEvent[],
  row: TaskRow,
): boolean => {
  const id = text(taskId);
  return store.write((db) => {
    const current = db.get("SELECT seq, log_start FROM task WHERE id = $id", { id });
    const seq = current ? Number(current.seq) : null;
    if (after === "replace") {
      if (
        seq !== null &&
        (seq > row.seq || (seq === row.seq && row.logStart >= Number(current?.log_start ?? 0)))
      )
        return false;
      db.run("DELETE FROM task_event WHERE task = $id", { id });
    } else if (seq !== after) return false;
    for (const event of events)
      db.run("INSERT INTO task_event (task, seq, body) VALUES ($task, $seq, $body)", {
        task: id,
        seq: event.seq,
        body: pack(event),
      });
    db.run(
      "INSERT INTO task (id, seq, last_id, log_start, snapshot_seq, state) " +
        "VALUES ($id, $seq, $last, $start, $snapshot, $state) ON CONFLICT (id) DO UPDATE SET " +
        "seq = excluded.seq, last_id = excluded.last_id, log_start = excluded.log_start, " +
        "snapshot_seq = excluded.snapshot_seq, state = excluded.state",
      {
        id,
        seq: row.seq,
        last: text(row.lastId),
        start: row.logStart,
        snapshot: row.snapshotSeq,
        state: pack(row.state),
      },
    );
    return true;
  });
};

/** Forgets `taskId` (its next touch imports it again from its files). */
export const dropTask = (store: ThreadsStore, taskId: string): void => {
  const id = text(taskId);
  store.write((db) => {
    db.run("DELETE FROM task_event WHERE task = $id", { id });
    db.run("DELETE FROM task WHERE id = $id", { id });
  });
};

export type TaskPruneReport = { removed: number; kept: number };

/**
 * `workit gc --store`: drops the rows of each stored task `exists` says has no
 * `tasks/<id>/` dir left (a removed task can never be touched again).
 * `dryRun` only reports.
 */
export const pruneTasks = (
  store: ThreadsStore,
  exists: (taskId: string) => boolean,
  dryRun = false,
): TaskPruneReport =>
  store.write((db) => {
    const report: TaskPruneReport = { removed: 0, kept: 0 };
    for (const row of db.all("SELECT id FROM task")) {
      const id = row.id as Uint8Array;
      if (exists(Buffer.from(id).toString("utf8"))) {
        report.kept += 1;
        continue;
      }
      if (!dryRun) {
        db.run("DELETE FROM task_event WHERE task = $id", { id });
        db.run("DELETE FROM task WHERE id = $id", { id });
      }
      report.removed += 1;
    }
    return report;
  });
