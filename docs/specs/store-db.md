# Store: the per-clone store.db

Status: roadmap step 10 (#1057, tracker #1046): blobs (v1), tasks (v2, additive: compat_version stays 1), the ledger copy (v3, additive: compat_version stays 1).

The per-clone store (`<git-common-dir>/workit`) keeps evidence beside the
repository, shared by every worktree of the clone. Today it is many small
files; `store.db` is the one SQLite file that replaces them, one table at a
time. This slice moves `workit check` logs into it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/stores-dark.svg">
  <img alt="Stores and readers: Claude Code JSONL transcripts, the Codex state sqlite threads table and the OpenCode session_v2 table (read only) feed the per-user index.db; the workit CLI and hooks write the per-user workit.db and, per clone, ledger.jsonl and store.db (check logs; on main, verdict captures, tasks and a ledger copy); workit stats and workit sessions read them, and the dashboard, the Claude Code sessions pane, the OpenCode TUI plugin (main only) and agents use the same JSON envelopes" src="../assets/diagrams/stores.svg">
</picture>

## The file

- Path: `<store root>/store.db`: `<git-common-dir>/workit/store.db`, or
  `<state>/folders/<folder>-<hash>/store.db` outside git
  ([file-locations.md](../agents/file-locations.md)).
- Opened with `openSqliteStore` from `store/threads/store.ts`: the same rules
  as [threads.db](threads.md) (0600, link and owner checks, WAL, sliced busy
  waits, forward-only migrations, a newer schema with a breaking change this
  build lacks refused before any write), plus `PRAGMA synchronous = NORMAL`.
- Migrations live in `packages/workit-core/src/store/clone-db/schema.ts`.
  Later slices append to its list; a released migration is never edited. Each
  declares itself `additive` or `breaking`
  ([migrations](threads.md#migrations)); an additive one leaves
  `compat_version` alone, so an older build keeps using the file.
- No hook loads it: `ledger.ts` is on every hook's path, so it takes verdict
  captures from `core/blob-file.ts` (node built-ins only) and copies them to
  `store.db` only through the opener slot; only the CLI reaches
  `core/blob-store.ts` and `store/clone-db/schema.ts`. The hook bundling test in
  `test/workit-core/threads-store.test.ts` fails if a hook reaches
  `store/threads/` or SQLite.
- Only Workit writes it: the write gate's ledger guard denies an agent's edit
  or shell write to `workit/store.db`, `-wal`, `-shm` and `-journal` in a git
  dir or a folder store; reads pass.

## Schema (v1)

All tables are `STRICT`; no TEXT column outside `meta`
(`sqlite-text-column`).

- `meta (key, value)`: `schema_version`, `compat_version` (1).
- `blob (digest BLOB PRIMARY KEY, bytes BLOB, size INTEGER, created_at INTEGER)`:
  the raw 32-byte sha256 of the content, the content zstd-compressed
  (`node:zlib`, in Bun and Node 24), its raw size, and when it was last
  stored (epoch ms; storing it again moves the time).

## Schema (v2): tasks

- `task (id BLOB PRIMARY KEY, seq, last_id BLOB, log_start, snapshot_seq, state BLOB)`:
  per imported task, the seq and id of its last stored event, the byte
  offset where that event starts in `events.jsonl`, the seq its
  `snapshot.json` was last written at, and its reduced state after that
  event (zstd JSON, the shape `snapshot.json` holds). The id is the task
  id's UTF-8 bytes.
- `task_event (task BLOB, seq INTEGER, body BLOB, PRIMARY KEY (task, seq))`,
  `WITHOUT ROWID`: each event once, zstd JSON of its `events.jsonl` line.

## Schema (v3): the ledger copy

Additive (a new table only): `compat_version` stays 1, so a build that knows
v1 or v2 keeps opening the file.

- `ledger (seq INTEGER PRIMARY KEY, id BLOB, hash BLOB, body BLOB)`: each row
  readLedger reads, by its `seq` (1-based, valid rows only, in file order),
  the row id's UTF-8 bytes, the raw sha256 of its trimmed line (the next
  chained row's `prevHash`), and that line zstd-compressed.
- `meta` key `ledger_offset`: the byte in `ledger.jsonl` where the next
  import starts, always just after a newline.

## Tasks

Code: `store/clone-db/tasks.ts`, wired in `core/task-store.ts`.

- Who: only a `TaskStore` with the `storeDb` option, which defaults to on
  when a migration reporter is installed (the CLI router) and off elsewhere.
  `TaskReader` (every hook) and the in-process host (OpenCode) reads and
  write files only. `TaskStore` opens `store.db` through an opener that
  `clone-db/schema.ts` registers as it loads, never by import: a hook
  loads `TaskStore`, and the hook bundling test keeps SQLite out of it. The
  CLI router (`packages/workit-cli/src/main.ts`) loads `schema.ts` where it
  installs the migration reporter; a process that has not loaded it keeps
  tasks in files only.
- Import on first touch: a read of a task with no `task` row reads its files
  as before, then stores every event of its log, in order, and its state.
- Reads: the stored state, then `events.jsonl` from `log_start`; the events
  after the last stored one (appended by a files-only writer) are reduced and
  stored. When the log no longer holds the last stored event there (`workit
  gc` compacted it, or it was rewritten), the task is read from its files and
  imported again. `gc` compaction also drops the stored copy at once.
- Writes: an event is appended to `events.jsonl` first, as before, then
  stored under the row it extends (`seq` must match); otherwise nothing is
  stored and the next read catches up.
- The files stay complete for every task, imported or not: hooks, the
  in-process hosts and an older Workit read them, and `task-index.json` is
  kept as before. A `store.db` that fails to open or write never fails a task
  operation; that process reads files only.
- TaskStore opens store.db for a call and closes it as the call ends; no
  connection outlives a call.

## Ledger

Code: `store/clone-db/ledger.ts`, called from `workit ledger check` and
`workit ledger verify-integrity` (`packages/workit-cli/src/verbs/ledger.ts`).

- `ledger/ledger.jsonl` stays the only write target and the read source of
  every command and hook: hooks append lock-free `O_APPEND` rows
  (`appendHookObserved`) and read it (`readLedger`), and no hook loads
  SQLite. The copy is never read for a decision in step 10.
- Import: from `ledger_offset` to the last newline in the file, in steps of
  at most 4 MiB (widened for a longer line), each one transaction holding its
  rows and the new offset, so a second run, or a second process, stores each
  row once. A line keeps readLedger's rule: JSON object with non-empty `id`,
  `type` and `at`; blank lines, fences and junk are not rows. An unterminated
  tail (a torn row, or an append in flight) waits until its newline lands.
- Rewrites: a file shorter than the offset, or whose byte before the offset is
  no newline, was rewritten; the copy is dropped and imported from the start.
- Parity: after the import, the copy is compared with readLedger's rows: the
  count, each seq's id, and per row its line's sha256 (the copy against
  itself) plus `at`, `type` and `rowHash` (against readLedger). Rows past
  readLedger's read were appended since and are not a mismatch. On a mismatch
  the command warns, naming the first row and why (`missing`, `id`,
  `content`), reads stay on the JSONL, and the copy is dropped so the next
  import rebuilds it. A `store.db` that cannot open is `unavailable` and only
  noted. `--json` carries it as `store: { parity, jsonl_rows, stored_rows,
  mismatch?, reads: "jsonl" }`.
- Cost on the 32 MB / 32,596-row ledger (Bun, this machine): first import
  0.6 s, parity 0.3 s on top of readLedger's own 0.3 s; the copy is 25 MB
  (per-row zstd, no shared dictionary).

## Check logs: writes and reads

- `workit check` stores each redacted log in `store.db` and, as before, as
  `blobs/logs/<hex>.log`: the summary line prints that file's path, and
  `workit gc` prunes those files under `LOG_RETENTION` (newest 200, 30 days,
  256 MB). `store.db` is the copy kept while a ledger row names it. A failed
  `store.db` write leaves the file; the check still records its row.
- `readBlob(storeRoot, "sha256:<hex>")` tries `store.db`, then
  `blobs/logs/<hex>.log`, then `blobs/captures/<hex>[.<ext>]`, so a blob
  stored before `store.db` still reads. A read never creates `store.db`.
- Verdict captures (`--capture`) are stored the same way: the redacted file
  under `blobs/captures/<hex>[.<ext>]`, then a copy in `store.db` by digest.
  `ledger.ts`, which hooks load, writes that copy through the opener slot
  `schema.ts` registers (`withStoreDb` in `clone-db/tasks.ts`), so only a
  process that loaded `schema.ts` (the CLI) writes it; elsewhere the capture
  stays a file. A capture recorded before this still reads from its file.

## Retention

`workit gc --store` lists, and `--apply` drops, each blob that no ledger row
names (any `sha256:<hex>` string in a row: a check's `logDigest`, a verdict's
`captures` and `checkEvidence`) and that was last stored over 30 days ago,
and the `task` and `task_event` rows of each task whose `tasks/<id>/` dir is
gone (a store with no `tasks/` dir at all drops no task row). `--apply` then
runs `VACUUM` and a `wal_checkpoint(TRUNCATE)` and reports `reclaimedBytes`:
how much smaller `store.db` and its WAL are. A VACUUM that fails is reported
as `vacuumError`; the prunes before it stay committed. A ledger it cannot
read drops nothing. The `blobs/` dir stays until a later
slice.
