// A host's live SQLite store (OpenCode, Codex), opened read-only with
// `PRAGMA query_only`: Workit never writes, vacuums or checkpoints it. The
// threads adapter (../threads/sqlite.ts) opens read-write only, so this loads
// the same built-in drivers with their read-only flag.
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

const connect = (file: string): Connection => {
  if (process.versions.bun) {
    const { Database } = builtin("bun:sqlite") as {
      Database: new (file: string, options: { readonly: boolean; strict: boolean }) => Connection;
    };
    return new Database(file, { readonly: true, strict: true });
  }
  const { DatabaseSync } = builtin("node:sqlite") as {
    DatabaseSync: new (file: string, options: { readOnly: boolean }) => Connection;
  };
  return new DatabaseSync(file, { readOnly: true });
};

/** Opens `file` read-only; throws when it is missing or not a database. */
export const openReadOnly = (file: string): ReadOnlyDb => {
  const connection = connect(file);
  try {
    connection.exec("PRAGMA query_only = ON");
  } catch (error) {
    connection.close();
    throw error;
  }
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
