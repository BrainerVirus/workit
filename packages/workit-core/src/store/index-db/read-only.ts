// A host's live SQLite store (OpenCode, Codex), opened read-only with
// `PRAGMA query_only`: Workit never writes, vacuums or checkpoints it. The
// threads adapter (../threads/sqlite.ts) opens read-write only, so this loads
// the same built-in drivers with their read-only flag.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import type { SqlParams, SqlRow } from "../threads/sqlite";

type ReadOnlyDb = {
  all(sql: string, params?: SqlParams): SqlRow[];
  /** One row after the other, for what is too much to hold at once; stops when `onRow` answers true. */
  each(sql: string, params: SqlParams, onRow: (row: SqlRow) => boolean | void): void;
  close(): void;
};

type Statement = {
  all(params?: SqlParams): unknown[];
  iterate(params?: SqlParams): Iterable<unknown>;
  finalize?(): void;
};
type Connection = { exec(sql: string): void; prepare(sql: string): Statement; close(): void };

const builtin = (id: string): unknown => (process.getBuiltinModule as (id: string) => unknown)(id);

const connect = (target: string): Connection => {
  if (process.versions.bun) {
    const { Database } = builtin("bun:sqlite") as {
      Database: new (file: string, options: { readonly: boolean; strict: boolean }) => Connection;
    };
    return new Database(target, { readonly: true, strict: true });
  }
  const { DatabaseSync } = builtin("node:sqlite") as {
    DatabaseSync: new (file: string, options: { readOnly: boolean }) => Connection;
  };
  return new DatabaseSync(target, { readOnly: true });
};

/**
 * A WAL-mode SQLite file whose writer closed cleanly (no `-shm`, no non-empty
 * `-wal`) fails a plain read-only open with SQLITE_CANTOPEN because SQLite
 * refuses to create `-shm` in read-only mode. When no uncheckpointed `-wal`
 * sits beside it, opening with `?immutable=1` reads it safely without touching
 * disk.
 */
const canOpenImmutable = (file: string): boolean => {
  try {
    if (!fs.existsSync(file)) return false;
    const wal = `${file}-wal`;
    return !fs.existsSync(wal) || fs.statSync(wal).size === 0;
  } catch {
    return false;
  }
};

const isCantOpen = (error: unknown): boolean => {
  const err = error as { code?: unknown; errcode?: unknown } | null;
  if (err?.code === "SQLITE_CANTOPEN" || err?.errcode === 1544) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /unable to open database file|attempt to write a readonly database/iu.test(message);
};

const openConnection = (file: string): Connection => {
  const tryOpen = (target: string): Connection => {
    const connection = connect(target);
    try {
      connection.exec("PRAGMA query_only = ON");
      // Force SQLite to read the database header now so WAL-without-shm surfaces SQLITE_CANTOPEN here.
      const probe = connection.prepare("SELECT 1 FROM sqlite_master LIMIT 1");
      try {
        probe.all({});
      } finally {
        probe.finalize?.();
      }
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  };
  try {
    return tryOpen(file);
  } catch (error) {
    if (!isCantOpen(error) || !canOpenImmutable(file)) throw error;
    return tryOpen(`${pathToFileURL(file).href}?immutable=1`);
  }
};

/** Opens `file` read-only; throws when it is missing or not a database. */
export const openReadOnly = (file: string): ReadOnlyDb => {
  const connection = openConnection(file);
  return {
    all: (sql, params = {}) => {
      const statement = connection.prepare(sql);
      try {
        return statement.all(params) as SqlRow[];
      } finally {
        statement.finalize?.();
      }
    },
    each: (sql, params, onRow) => {
      const statement = connection.prepare(sql);
      try {
        for (const row of statement.iterate(params)) if (onRow(row as SqlRow)) break;
      } finally {
        statement.finalize?.();
      }
    },
    close: () => connection.close(),
  };
};

/** The columns `table` has, empty when the table is missing. */
export const columnsOf = (db: ReadOnlyDb, table: string): Set<string> =>
  new Set(db.all(`PRAGMA table_info(${table})`).map((row) => String(row.name)));
