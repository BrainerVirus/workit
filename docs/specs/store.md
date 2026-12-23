# Store: one database per user

Status: schema and repository identity (#1253), in Rust (`crates/wk-store`).
No verb, hook or adapter opens it yet, so no user has this file. The per-clone
[store.db](store-db.md) and the ledger stay in use until the import.

One SQLite database holds every repository of a user, work and personal, and
each repository carries its workspace (`repo.scope`).

## The file

- `<data>/workit/store/workit.db`, with `-wal` and `-shm`, and
  `workit.db.lock`, which is held only while the database is created or
  migrated. The system drops that lock with its process.
- Directory 0700 and files 0600, created so. Windows has no such mode; the
  files inherit the access list of the profile.
- WAL, `synchronous = NORMAL`, foreign keys on, 4 KB pages, incremental
  auto-vacuum, the WAL cut to 16 MB. A writer waits 5 s for another.
- `-wal` and `-shm` stay on disk after the last close (`PERSIST_WAL`). Without
  them, a process that may only read cannot open the database.

## When it does not open

Opening checks first and writes after. No case repairs, replaces or empties a
file, and each message says what to do (`error.rs`).

| Found | Answer |
| --- | --- |
| Two processes create it at once | one creates, the other waits; one database |
| A process killed in a migration | the version before it; the next open runs the migration again |
| A newer version, only additions since | opens; its versions are not lowered |
| A newer version with a breaking change | refused: upgrade Workit. It can be read (`open_read_only`) |
| No write access | refused, so nothing is recorded into the void. It can be read, on Linux and macOS |
| No SQLite file, a damaged one, or another program's database | refused, left as it is |
| The database empty or missing beside its `-wal` | refused as lost: SQLite would start again and drop the WAL |
| A link, or a file open to other users | refused |
| A network file system | refused, naming `WORKIT_STORE_DIR` |
| SQLite before 3.51.3 | refused (`sqlite.rs`) |

## Schema

[`schema/v1.sql`](../../crates/wk-store/src/schema/v1.sql) is the schema and
says what each table is for. A released migration is never edited. Each is
`Additive` or `Breaking`, with the meaning they have in
[threads.md](threads.md#migrations); `meta` holds `schema_version` and
`compat_version`.

- `event` is the ledger. `verdict`, `check_run` and `decision` are projections
  of it, written in the same transaction.
- **Hash chain and retention.** Decisions and reviews stay for ever; check
  detail goes 30 days after the merge. Pruning sets `event.line` to NULL and
  keeps the row with its hashes, so the chain of a clone still links across a
  pruned range. Only the content of a pruned line can no longer be verified.
- `search` holds no text of its own; `kind` and `ref` name the row of a hit.
- `meta.machine` is minted with the database. A clone's folder means something
  only on its own machine.

## Identity

A repository is a minted id (UUIDv7). For a checkout, the first answer wins:

1. **The clone's id**, in `<git common dir>/workit/clone-id`. It moves with the
   folder, and every worktree of the clone shares it. When the folder it was
   last seen in is still there with the same id, this one is a copy: it gets an
   id of its own and goes on with step 2.
2. **The folder**, when the id is missing: a sandbox that cannot write `.git`,
   or a deleted `.git/workit`. Not when `origin` is no known address of that
   repository: then another repository took the folder.
3. **`origin`**, as `host/path` without scheme, user or `.git`, the rule of
   `remoteIdentity` in `ledger.ts`. The clone joins that repository. For a clone
   of a checkout on this machine, that checkout's `origin` counts.
4. **A new repository.**

| Case | Result |
| --- | --- |
| Renamed or moved | the same clone |
| Copied | a new clone; the same repository only through `origin` |
| Two clones | one repository, when `origin` says so |
| Fork | another repository |
| No remote | a repository of its own |
| `origin` changed | the same repository, with one more address |
| Folder deleted | the history stays; `clone.gone_at` is set once another clone takes the folder |

The root commits are kept as a hint for a person who links two repositories.
They never merge any: forks and templates share them. A shallow clone gives
none.

A folder outside git is refused; how it is named here is not decided.

## Not here yet

`store doctor`, backups (also the one before a migration), the gate journal,
the spool, the import, retention and the views for `workit sql`.
