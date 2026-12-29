// The per-user threads store (docs/specs/threads.md): `<state>/threads.db`,
// mode 0600, WAL, a busy timeout, forward-only migrations in BEGIN IMMEDIATE,
// and a refusal (before any write) of a schema newer than this build can write
// (docs/specs/threads.md#migrations).
//
// No hook loads this module (docs/specs/threads.md#hooks).
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "../../core/workit-paths.mjs";
import { isBusy, isNotDatabase, openSqlite, type SqlDb } from "./sqlite";

export const THREADS_DB = "threads.db";

/** How long a writer waits for another process's write lock by default. */
export const BUSY_TIMEOUT_MS = 5000;

/**
 * One forward-only migration and what it does to an older build. `additive`
 * only adds tables, columns or indexes a build without it never reads, so
 * that build still reads and writes the file correctly; `breaking` is
 * anything else (a changed meaning, a dropped or renamed column, a new NOT
 * NULL column without a default an older INSERT leaves out). The first
 * migration is always the floor, whatever it declares.
 */
export type Migration = { readonly change: "additive" | "breaking"; readonly sql: string };

/** Each entry migrates from the version before it; index 0 makes v1. Forward-only. */
const MIGRATIONS: readonly Migration[] = [
  {
    change: "breaking",
    sql: `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE procs (
     id TEXT PRIMARY KEY,
     session TEXT,
     lead TEXT,
     host TEXT,
     host_pid INTEGER,
     repo TEXT,
     cwd TEXT NOT NULL,
     branch TEXT,
     pgid INTEGER,
     pid INTEGER,
     pid_start TEXT,
     cmd TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('server', 'docker', 'browser', 'other')),
     port INTEGER,
     started_at TEXT NOT NULL,
     rss INTEGER,
     rss_at TEXT,
     keep INTEGER NOT NULL DEFAULT 0,
     keep_ref TEXT,
     ended_at TEXT,
     end_reason TEXT
   );
   CREATE INDEX procs_session ON procs (session);
   CREATE INDEX procs_repo ON procs (repo);`,
  },
  {
    // v2: two tables nothing reads or writes; they stay so a file keeps the
    // version older builds write. Additive: a v1 build keeps its procs rows working.
    change: "additive",
    sql: `CREATE TABLE session_links (
     host INTEGER NOT NULL,
     session TEXT NOT NULL,
     issue TEXT NOT NULL,
     source INTEGER NOT NULL CHECK (source IN (1, 2)),
     linked_ms INTEGER NOT NULL,
     PRIMARY KEY (host, session)
   ) STRICT;
   CREATE TABLE time_entries (
     host INTEGER NOT NULL,
     session TEXT NOT NULL,
     issue TEXT NOT NULL,
     minutes INTEGER NOT NULL,
     day_ms INTEGER NOT NULL,
     remote_id TEXT,
     logged_ms INTEGER NOT NULL,
     PRIMARY KEY (host, session, issue)
   ) STRICT;`,
  },
];

/** The schema version this build writes; a newer file opens when its compat_version allows. */
export const SCHEMA_VERSION = MIGRATIONS.length;

/** A DB a newer Workit changed in a way this build cannot write: refused before anything is written. */
export class ThreadsSchemaError extends Error {
  constructor(
    readonly file: string,
    readonly found: number,
    readonly known: number = SCHEMA_VERSION,
  ) {
    super(
      `${file} is at schema v${found}, and this Workit knows only up to v${known}: ` +
        `it was written by a newer Workit. Upgrade Workit (\`workit upgrade\`) to open it; ` +
        `nothing was written.`,
    );
    this.name = "ThreadsSchemaError";
  }
}

export type UnsafeReason = "symlink" | "not-file" | "owner" | "mode" | "not-database" | "lost";

/**
 * A threads.db (or its -wal or -shm file) Workit will not open: a symbolic
 * link, not a regular file, another user's, open to group or other, or not a
 * SQLite database. The store decides which processes the registry signals, so
 * it never follows, repairs or reuses such a file silently.
 */
export class ThreadsUnsafeError extends Error {
  constructor(
    readonly file: string,
    readonly reason: UnsafeReason,
    detail: string,
    fix: string,
    options?: { cause?: unknown },
  ) {
    super(`${file} is not safe to open: ${detail}. Fix: ${fix}. Nothing was opened.`, options);
    this.name = "ThreadsUnsafeError";
  }
}

/** Another process held the write lock past the busy timeout. */
export class ThreadsBusyError extends Error {
  constructor(
    readonly file: string,
    readonly waitedMs: number,
    options?: { cause?: unknown },
  ) {
    super(
      `${file} is busy: another Workit process held its write lock for over ${waitedMs} ms. ` +
        `Retry the command; nothing was written.`,
      options,
    );
    this.name = "ThreadsBusyError";
  }
}

export type ThreadsStore = {
  readonly file: string;
  readonly db: SqlDb;
  /** Runs `body` in one BEGIN IMMEDIATE transaction: committed when it returns, rolled back when it throws. */
  write<T>(body: (db: SqlDb) => T): T;
  close(): void;
};

export type OpenOptions = {
  /** Resolves the state dir (WORKIT_STATE_DIR, XDG_STATE_HOME, the platform default). */
  env?: NodeJS.ProcessEnv;
  /** How long a writer waits for the write lock before ThreadsBusyError. */
  busyTimeoutMs?: number;
};

/** `<state>/threads.db` for `env`. */
export const threadsDbFile = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(stateDir(env), THREADS_DB);

/** Creates the file mode 0600 when missing; another process creating it first is fine. */
const createPrivate = (file: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    // O_CREAT | O_EXCL: never follows a link at `file`, dangling or not.
    fs.closeSync(fs.openSync(file, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
};

const moveAside = (file: string): string => `move it aside (\`mv ${file} ${file}.unsafe\`)`;

/**
 * Refuses `file` unless it is absent (`required` false) or a regular file,
 * not a link, owned by this user, with no group or other mode bits. Windows
 * has no POSIX mode or uid (the file inherits the state dir's ACL), so only
 * the link and file-type checks apply there.
 */
const checkSafe = (file: string, required: boolean): fs.Stats | null => {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (stat.isSymbolicLink())
    throw new ThreadsUnsafeError(
      file,
      "symlink",
      "it is a symbolic link, which Workit never follows",
      `remove the link (\`rm ${file}\`); Workit then creates its own file`,
    );
  if (!stat.isFile())
    throw new ThreadsUnsafeError(file, "not-file", "it is not a regular file", moveAside(file));
  if (process.platform === "win32") return stat;
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid)
    throw new ThreadsUnsafeError(
      file,
      "owner",
      `it is owned by uid ${stat.uid}, not by this user (uid ${uid})`,
      moveAside(file),
    );
  const mode = stat.mode & 0o777;
  if (mode & 0o077)
    throw new ThreadsUnsafeError(
      file,
      "mode",
      `its mode is ${mode.toString(8).padStart(4, "0")}, open to group or other`,
      `\`chmod 600 ${file}\``,
    );
  return stat;
};

/**
 * The DB file and the -wal and -shm files SQLite keeps beside it, each checked
 * before SQLite opens them. Refuses a missing or 0-byte DB beside an orphaned
 * -wal or -shm file (matching docs/specs/store.md Why::Lost): SQLite creates
 * those only after the DB has a page, so opening an empty DB beside them would
 * silently discard the WAL.
 */
const checkStoreFiles = (file: string, required: boolean): void => {
  const wal = checkSafe(`${file}-wal`, false);
  const shm = checkSafe(`${file}-shm`, false);
  const db = checkSafe(file, required);
  if ((wal !== null || shm !== null) && (db === null || db.size === 0))
    throw new ThreadsUnsafeError(
      file,
      "lost",
      "a -wal or -shm file exists beside a missing or empty database file (opening it would discard the WAL)",
      `${moveAside(file)} and its -wal/-shm files`,
    );
};

/**
 * The lowest schema version that still reads and writes a file at the newest
 * of `migrations`: the last breaking one, or 1.
 */
const compatVersion = (migrations: readonly Migration[]): number =>
  migrations.reduce(
    (compat, migration, index) => (migration.change === "breaking" ? index + 1 : compat),
    Math.min(1, migrations.length),
  );

/**
 * The file's schema version (0 before the first migration) and its compat
 * version: the `compat_version` row, or the schema version when it has none
 * (a file from before #1057, which only an exact build may write).
 */
const fileVersions = (db: SqlDb): { schema: number; compat: number } => {
  const meta = db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'");
  if (!meta) return { schema: 0, compat: 0 };
  const read = (key: string): number | undefined => {
    const row = db.get("SELECT value FROM meta WHERE key = $key", { key });
    return row ? Number(row.value) : undefined;
  };
  const schema = read("schema_version") ?? 0;
  return { schema, compat: read("compat_version") ?? schema };
};

/**
 * Throws ThreadsSchemaError unless a build knowing `known` migrations may
 * write the file: its schema is not newer, or every newer migration was
 * additive. A compat version that is not a number refuses too.
 */
const checkWritable = (
  file: string,
  found: { schema: number; compat: number },
  known: number,
): void => {
  if (found.schema > known && !(found.compat <= known))
    throw new ThreadsSchemaError(file, found.schema, known);
};

/** One wait inside SQLite's busy handler, between checks for another writer's progress. */
const BUSY_SLICE_MS = 250;
/** A waiter that sees other writers commit keeps waiting, up to this many busy timeouts in all. */
const BUSY_PROGRESS_LIMIT = 12;

/** An attempt that fails faster than this did not wait in SQLite's busy handler. */
const BUSY_FAST_FAIL_MS = 5;

const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms: number): void => {
  Atomics.wait(pause, 0, 0, ms);
};

/** Changes whenever another connection commits; undefined when it cannot be read just now. */
const dataVersion = (db: SqlDb): number | undefined => {
  try {
    return Number(db.get("PRAGMA data_version")?.data_version);
  } catch (error) {
    if (isBusy(error)) return undefined;
    throw error;
  }
};

/**
 * Takes the write lock. SQLite's busy handler polls with growing sleeps, so a
 * waiter almost never lands in the gap between another process's back-to-back
 * short transactions and starves for that writer's whole burst, though no
 * single transaction holds the lock long. So the wait is per slice, and the
 * busy timeout counts from the last commit any other connection made: a
 * writer that keeps committing is progress, while a lock held with no commit
 * for the whole timeout (a stuck or long transaction) is ThreadsBusyError.
 * SQLite can also answer busy at once, without its handler: then the loop
 * sleeps itself, 5 ms doubling up to 50, and never spins.
 */
export const beginWrite = (
  db: SqlDb,
  file: string,
  waitMs: number,
  clock: { now: () => number; sleep: (ms: number) => void } = { now: Date.now, sleep },
): void => {
  const start = clock.now();
  let quietSince = start;
  let seen = dataVersion(db);
  let backoff = 0;
  for (;;) {
    const attempt = clock.now();
    try {
      db.exec("BEGIN IMMEDIATE");
      return;
    } catch (error) {
      if (!isBusy(error)) throw error;
      const now = clock.now();
      const version = dataVersion(db);
      if (version !== undefined && version !== seen) {
        seen = version;
        quietSince = now;
      }
      if (now - quietSince >= waitMs || now - start >= waitMs * BUSY_PROGRESS_LIMIT)
        throw new ThreadsBusyError(file, waitMs, { cause: error });
      if (now - attempt < BUSY_FAST_FAIL_MS) {
        backoff = Math.min(backoff === 0 ? 5 : backoff * 2, 50);
        clock.sleep(backoff);
      } else backoff = 0;
    }
  }
};

const transaction = <T>(db: SqlDb, file: string, waitMs: number, body: () => T): T => {
  beginWrite(db, file, waitMs);
  try {
    const result = body();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    // SQLite may already have rolled back (a busy COMMIT, an I/O error).
    try {
      db.exec("ROLLBACK");
    } catch {}
    if (isBusy(error)) throw new ThreadsBusyError(file, waitMs, { cause: error });
    throw error;
  }
};

const setMeta = (db: SqlDb, key: string, value: number): void => {
  db.run(
    "INSERT INTO meta (key, value) VALUES ($key, $value) " +
      "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    { key, value: String(value) },
  );
};

const migrate = (db: SqlDb, file: string, waitMs: number, migrations: readonly Migration[]): void =>
  transaction(db, file, waitMs, () => {
    // Read again under the write lock: another process may have migrated first.
    const found = fileVersions(db);
    checkWritable(file, found, migrations.length);
    // A newer, still writable file keeps its versions: never lowered.
    if (found.schema > migrations.length) return;
    for (let version = found.schema + 1; version <= migrations.length; version++)
      db.exec(migrations[version - 1].sql);
    setMeta(db, "schema_version", migrations.length);
    setMeta(db, "compat_version", compatVersion(migrations));
  });

/**
 * Brings an open file to WAL at its newest migration, refusing a newer schema
 * this build cannot write before the WAL switch (which would rewrite its
 * header). Switching a rollback-journal file to WAL needs every other
 * connection gone, and SQLite answers SQLITE_BUSY at once, without its busy
 * handler, while another process has the file open: two processes opening a
 * fresh file at the same moment hit it every few runs. So the whole step
 * retries, with backoff, until the busy timeout's deadline.
 */
const settle = (
  db: SqlDb,
  file: string,
  waitMs: number,
  migrations: readonly Migration[],
): void => {
  const deadline = Date.now() + waitMs;
  for (let attempt = 1; ; attempt++) {
    try {
      const found = fileVersions(db);
      checkWritable(file, found, migrations.length);
      const mode = db.get("PRAGMA journal_mode = WAL");
      // SQLite may also decline the switch without an error, naming the old mode.
      if (String(mode?.journal_mode).toLowerCase() !== "wal")
        throw new ThreadsBusyError(file, waitMs);
      if (found.schema < migrations.length) migrate(db, file, waitMs, migrations);
      return;
    } catch (error) {
      if (!(error instanceof ThreadsBusyError) && !isBusy(error)) throw error;
      if (Date.now() >= deadline)
        throw error instanceof ThreadsBusyError
          ? error
          : new ThreadsBusyError(file, waitMs, { cause: error });
      sleep(Math.min(5 * attempt, 50) + Math.floor(Math.random() * 5));
    }
  }
};

/**
 * Opens (creating and migrating when needed) a per-user SQLite store at
 * `file` under the threads store's rules: 0600, WAL, sliced busy waits,
 * forward-only `migrations` (index 0 makes v1, the first creating `meta`).
 * A file a newer Workit migrated only additively past them opens as it is.
 * Throws ThreadsUnsafeError for a file it will not trust (checked before
 * SQLite opens it), ThreadsSchemaError for a file a newer Workit changed in a
 * breaking way, having written nothing, and ThreadsBusyError when another
 * process holds the write lock too long.
 */
export const openSqliteStore = (
  file: string,
  migrations: readonly Migration[],
  options: Pick<OpenOptions, "busyTimeoutMs"> = {},
): ThreadsStore => {
  const waitMs = options.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
  checkStoreFiles(file, false);
  createPrivate(file);
  checkStoreFiles(file, true);
  const db = openSqlite(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.min(Math.trunc(waitMs), BUSY_SLICE_MS))}`);
    db.exec("PRAGMA foreign_keys = ON");
    settle(db, file, waitMs, migrations);
  } catch (error) {
    db.close();
    if (isNotDatabase(error))
      throw new ThreadsUnsafeError(
        file,
        "not-database",
        "it is not a SQLite database, or it is damaged",
        `${moveAside(file)}; Workit then creates a new one`,
        { cause: error },
      );
    throw error;
  }
  return {
    file,
    db,
    write: (body) => transaction(db, file, waitMs, () => body(db)),
    close: () => db.close(),
  };
};

/** Opens the threads store (`<state>/threads.db`); see openSqliteStore. */
export const openThreadsStore = (options: OpenOptions = {}): ThreadsStore =>
  openSqliteStore(threadsDbFile(options.env ?? process.env), MIGRATIONS, options);
