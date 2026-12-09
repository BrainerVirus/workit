# Store: the per-clone store.db

Status: roadmap step 10 (#1057, tracker #1046), first slice: blobs.

The per-clone store (`<git-common-dir>/workit`) keeps evidence beside the
repository, shared by every worktree of the clone. Today it is many small
files; `store.db` is the one SQLite file that replaces them, one table at a
time. This slice moves `workit check` logs into it.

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
  captures from `core/blob-file.ts` (node built-ins only), and only the CLI
  reaches `core/blob-store.ts` and `store/clone-db/`. The hook bundling test in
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

## Writes and reads

- `workit check` stores each redacted log in `store.db` and, as before, as
  `blobs/logs/<hex>.log`: the summary line prints that file's path, and
  `workit gc` prunes those files under `LOG_RETENTION` (newest 200, 30 days,
  256 MB). `store.db` is the copy kept while a ledger row names it. A failed
  `store.db` write leaves the file; the check still records its row.
- `readBlob(storeRoot, "sha256:<hex>")` tries `store.db`, then
  `blobs/logs/<hex>.log`, then `blobs/captures/<hex>[.<ext>]`, so a blob
  stored before `store.db` still reads. A read never creates `store.db`.
- Verdict captures (`--capture`) are still files under `blobs/captures`:
  they are stored inside `ledger.ts`, which hooks load.

## Retention

`workit gc --store` lists, and `--apply` drops, each blob that no ledger row
names (any `sha256:<hex>` string in a row: a check's `logDigest`, a verdict's
`captures` and `checkEvidence`) and that was last stored over 30 days ago. A
ledger it cannot read drops nothing. The `blobs/` dir stays until a later
slice.
