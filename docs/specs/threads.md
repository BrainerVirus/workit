# Threads: the per-user SQLite store

Status: part 1 (the store foundation) ships with #329. Decision mvi73gv3 (B1).
Schema v2 adds session links and logged time (#1057 step 10).

Workit keeps state shared by every session of one user in loose files under the
state dir. Parallel sessions race on them (#292, #311, #312), and the lease,
queue, worker liveness and process registry (#326, #328, #338, #339) need one
transactional store. Threads is that store: one SQLite file per user, opened
through one adapter on both runtimes Workit runs on.

## The file

- Path: `<state>/threads.db`, where `<state>` is Workit's state dir
  (`WORKIT_STATE_DIR`, else `XDG_STATE_HOME/workit`, else the platform default;
  [file-locations.md](../agents/file-locations.md)). SQLite keeps
  `threads.db-wal` and `threads.db-shm` beside it.
- Mode 0600, created by Workit before SQLite opens it (`O_EXCL`, so two
  processes creating it at once both end up on the one file). SQLite gives the
  `-wal` and `-shm` files the main file's mode. Windows has no POSIX mode; the
  file inherits the state dir's ACL.
- An existing file is checked before SQLite opens it, and so are `-wal` and
  `-shm` when present: each must be a regular file (never a symbolic link,
  dangling or not), owned by this user, with no group or other mode bits.
  Anything else is refused with `ThreadsUnsafeError`, naming the path and the
  fix (`chmod 600 <path>` for a loose mode; remove a link; move aside a
  directory, another user's file or a file that is not a SQLite database).
  Workit never follows, chmods or reuses such a file silently: the store
  decides which processes the registry signals. Windows skips the owner and
  mode checks (no POSIX uid or mode; the ACL is inherited).
- Journal mode WAL: readers never block the writer, and one writer at a time.
- A 5000 ms busy timeout: a writer that finds the write lock held waits and
  retries, and fails with a clear "busy" error naming the file once no other
  connection has committed for that long. Callers may pass a shorter wait.
  SQLite's own busy handler polls with growing sleeps and almost never lands
  in the gap between another process's back-to-back transactions, so it
  waits in 250 ms slices (`busy_timeout`) and restarts the clock whenever
  `PRAGMA data_version` shows another commit: a busy writer is progress, a
  lock held with no commit is not. The whole wait stays under 12 timeouts.
- Switching a fresh file to WAL needs every other connection gone, and SQLite
  answers "database is locked" at once (no busy handler) while another process
  has it open, so two processes opening a fresh file together would lose one.
  Opening retries the version read, the WAL switch and the migration with
  backoff until the same deadline.
- Only `threads.db` itself (and `-wal`, `-shm`) must not be a link: a state dir
  reached through a link (macOS's `/var` is one to `/private/var`) is fine.
- One user, one machine. No sync between machines; no transcripts (pointers
  only).

## Runtimes

One synchronous adapter (`packages/workit-core/src/store/threads/sqlite.ts`)
over the runtime's built-in SQLite:

| Runtime | Module | Loaded with |
| --- | --- | --- |
| Bun (`process.versions.bun` set) | `bun:sqlite` `Database` (`strict: true`) | `process.getBuiltinModule` |
| Node >= 24 (every host: support-matrix.ts) | `node:sqlite` `DatabaseSync` | `process.getBuiltinModule` |

Both are loaded at run time, never imported statically, so one source bundles
for either target. Named parameters are bare object keys bound to `$name` in
SQL on both. Node releases before 24.x's stable `node:sqlite` print
`ExperimentalWarning: SQLite is an experimental feature`; the adapter drops
exactly that warning while the module loads and lets every other warning
through.

## Schema

Forward-only migrations, one per version, each run inside `BEGIN IMMEDIATE`
(the version is read again inside the transaction, so two processes opening a
fresh file migrate it once). There is no down-migration.

### Migrations

Each migration declares its `change` (`Migration` in `store.ts`):

- `additive`: it only adds tables, columns or indexes that a build without it
  never reads, so that build still reads and writes the file correctly. A new
  column needs a default or must be nullable, since an older build's
  `INSERT` leaves it out.
- `breaking`: anything else (a changed meaning, a dropped or renamed column, a
  rewrite of existing rows). The first migration is always the floor.

`meta` keeps two versions: `schema_version`, the newest migration applied, and
`compat_version`, the lowest schema version that still reads and writes the
file correctly: the version of its last breaking migration. A build writes
both whenever it migrates.

A build whose newest migration is `N` opens a file at `schema_version` above
`N` when its `compat_version` is at most `N`: it runs no migration and never
lowers either version. A file whose `compat_version` is above `N` is refused
before anything is written (no WAL switch, no migration): the error names both
schema versions and says to upgrade Workit. A file with no `compat_version`
(written before #1057) counts as `compat_version = schema_version`, so only
an exact or newer build opens it. Releases before this rule (2.44 and older)
refuse every newer file whatever it declares.

### v1

`meta`: key-value facts about the file.

| Column | Type | Notes |
| --- | --- | --- |
| `key` | TEXT PRIMARY KEY | `schema_version`, `compat_version` |
| `value` | TEXT NOT NULL | `1` for both |

`procs`: the process registry (#328). One row per long-running process an
agent started through Workit (a dev server, a container, a browser).

| Column | Type | Notes |
| --- | --- | --- |
| `id` | TEXT PRIMARY KEY | Workit's id for the process |
| `session` | TEXT | the Workit session that started it |
| `lead` | TEXT | the lead session when a worker started it |
| `host` | TEXT | claude-code, opencode, codex or cli (cursor and pi are retired values kept for old rows) |
| `host_pid` | INTEGER | the host process, for orphan proof (ruling B) |
| `repo` | TEXT | the repo's git common dir |
| `cwd` | TEXT NOT NULL | where it was started |
| `branch` | TEXT | the checkout's branch at start |
| `pgid` | INTEGER | process group |
| `pid` | INTEGER | the leader's pid |
| `pid_start` | TEXT | the leader's start time, against pid reuse (ruling C) |
| `cmd` | TEXT NOT NULL | the command line |
| `kind` | TEXT NOT NULL | `server`, `docker`, `browser` or `other` |
| `port` | INTEGER | a server's port |
| `started_at` | TEXT NOT NULL | ISO 8601 |
| `rss` | INTEGER | last measured resident memory, bytes |
| `rss_at` | TEXT | when `rss` was measured |
| `keep` | INTEGER NOT NULL DEFAULT 0 | 1: cleanup leaves it running |
| `keep_ref` | TEXT | the ledger decision that kept it |
| `ended_at` | TEXT | when it stopped or was found gone |
| `end_reason` | TEXT | why |

Indexes: `procs(session)`, `procs(repo)`.

Writes to a row are read-modify-write inside one `BEGIN IMMEDIATE`
transaction: the second writer waits for the first to commit, then reads its
result, so no update is lost.

#### The per-row sidecar

The process registry (#328, `core/procs.ts`) needs a few facts per row that
v1 has no column for. It keeps them in one JSON file per row,
`<state>/procs/rows/<id>.json` (mode 0600, written atomically by rename):

| Field | What |
| --- | --- |
| `name` | the `--name` of a `workit run --bg` start (default `dev`): one server per repo and name |
| `argv` | the command as started, for `workit run --bg --restart <id>` |
| `state` | `starting`, `refused`, `running`, `exited` or `failed`: how the supervisor tells the starting CLI what happened |
| `hostPidStart` | the start time of `host_pid`, so a reused host pid never keeps a dead owner alive (ruling B) |
| `starterPid`, `starterStart` | the `workit run --bg` that reserved the row; until `pid` is set, the row is live only while it or the supervisor runs |
| `supervisorPid`, `supervisorStart` | the supervisor that holds the child, for the stop channel (ruling C) |
| `containers` | the container ids a docker start created (a `docker ps -q` diff); null when the diff could not be read, which makes the row report-only (ruling 4) |
| `exitCode`, `message`, `unblock` | how the command ended, or why the start was refused |
| `noticed` | whether the RSS ceiling notice was written |
| `stopSignal` | the signal the supervisor's own stop ended the child with |

Beside it, `<id>.stop` is the stop channel: `workit stop` writes a request
there and the row's supervisor, which polls for it, ends its child tree. It is
the only stop on Windows; with the supervisor gone the stop is report-only.

Why not v2 columns yet: a migration changes the file every Workit version
reads, and the sidecar fields were still moving while the registry landed.
Part 2 (wave 10) adds them as v2 columns in the same migration that moves the
other loose files in, reads a row's sidecar once while migrating it, and then
removes the sidecar reader and the `rows/` files. The stop channel stays a
file: the supervisor polls it without opening the store.

### v2

Session links and logged time (#1057 step 10, absorbs #330); an additive
migration ([Migrations](#migrations)), so `compat_version` stays 1 and an older
build that knows v1 keeps using the procs registry. A person
confirms both, so they are authoritative and live here, not in the rebuildable
`index.db` ([index-db.md](index-db.md)). Both tables are `STRICT`; a session is
keyed by its host (`1` claude-code, `2` codex, `3` opencode, `4` cursor, `5` pi, the last two
retired and kept for old rows: index.db's order) and the host's own session id. No title, prompt or path is
kept: the text columns are ids only, on the `sqlite-text-column` rule's
allow-list.

`session_links`: which YouTrack issue a host session worked on
(`workit sessions link`). One row per session; linking again replaces it.

| Column | Type | Notes |
| --- | --- | --- |
| `host` | INTEGER NOT NULL | the host, as above |
| `session` | TEXT NOT NULL | the host's session id |
| `issue` | TEXT NOT NULL | a YouTrack issue id (`APP-123`) |
| `source` | INTEGER NOT NULL | `1` manual (`--issue`), `2` the session's branch |
| `linked_ms` | INTEGER NOT NULL | when it was linked |

Primary key `(host, session)`.

`time_entries`: time logged for a session through `workit sessions time --log`
(`ytrack work-item add`, after the user's yes through the same gate as every
`workit youtrack` write). The first row for a session and issue wins
(`ON CONFLICT DO NOTHING`), so a second `--log` finds it and spawns nothing:
no duplicate work item.

| Column | Type | Notes |
| --- | --- | --- |
| `host` | INTEGER NOT NULL | the host, as above |
| `session` | TEXT NOT NULL | the host's session id |
| `issue` | TEXT NOT NULL | the issue the time went on |
| `minutes` | INTEGER NOT NULL | the minutes logged |
| `day_ms` | INTEGER NOT NULL | the work item's date, UTC midnight of that day |
| `remote_id` | TEXT | the work item id ytrack returned; null when it printed none |
| `logged_ms` | INTEGER NOT NULL | when it was logged |

Primary key `(host, session, issue)`.

The time is an estimate from the session's events: the gaps between them
summed, each capped at 5 minutes, rounded up to whole minutes. Only Claude Code
transcripts carry a time per event today; another host's session is refused
as `unavailable`, never estimated from its start and end alone.

## Later parts (not in part 1)

Part 2 (deferred to wave 10, decider ruling 7) moves in the state that lives in
loose files today, migrated lazily on read with the old files left readable
for a downgrade:

- issued session and verifier ids, and their tokens (#312);
- live-session markers;
- lease and queue state (#326);
- an index over the per-repo JSONL ledgers, which stay the source of truth,
  and the verdict mirror for throwaway clones (#311).

## Hooks

No hook loads the store in part 1: per-turn hooks must stay fast. The write
gate's ledger guard denies an agent's edit or shell write to
`<state>/threads.db*` (with `-wal` and `-shm`), as for `workit.db*` (#1061;
`test/workit-core/index-db/store-guard.test.ts`); reads pass. `test/workit-core/threads-store.test.ts` bundles every hook entry
and fails if one reaches the store or a SQLite module. A later part that wants
a hook to read the store measures the hook's start-up cost first (#329 target:
under 10 ms for open plus one SELECT).

Measured on Linux x64 (Bun 1.4.4, Node 24.20.0) for an existing v1 file: open,
the version read, the WAL pragma and one SELECT by id, then close.

| Runtime | First open in a fresh process (driver load included), median of 9 | Later opens in one process, median of 50 |
| --- | --- | --- |
| Bun | 2.2 ms | 0.24 ms |
| Node (bundled) | 1.6 ms | 0.46 ms |
