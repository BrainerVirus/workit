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
| The database empty or missing beside its `-wal` or `-shm` | refused as lost: SQLite would start again and drop the WAL |
| A migration that would leave rows pointing at nothing | undone and refused |
| A link, or a file open to other users | refused |
| A network file system | refused, naming `WORKIT_STORE_DIR` |
| SQLite before 3.51.3 | refused (`sqlite.rs`) |

A live database copied without its `-wal` opens as an older store, with the rows
of the last checkpoint: nothing in the file tells that newer ones existed. It is
never taken for a new store, since the tables are written into the database
itself as soon as they are made. Copy a store with `VACUUM INTO`. An empty or
missing database with neither `-wal` nor `-shm` beside it looks like no store at
all, and a new one is made.

Foreign keys are off while a migration runs, so it may make a table anew, and
are checked before it commits.

## Schema

[`schema/v1.sql`](../../crates/wk-store/src/schema/v1.sql) is the schema and
says what each table is for. A released migration is never edited. Each is
`Additive` or `Breaking`, with the meaning they have in
[threads.md](threads.md#migrations); `meta` holds `schema_version` and
`compat_version`.

- `event` holds every line of every ledger file, in the order of its `source`:
  a clone's ledger, the verdict mirror of a remote, or the set verdicts, which
  have no repository. An id is one row per source, not in the store: the mirror
  copies a verdict into other ledgers, chained anew, and a set verdict has its
  verdict's id.
- A line written twice is `repeated` and one that is no row is `damaged`. Both
  stay, so every `prev_hash` finds its line; queries read `fault IS NULL`.
- `verdict`, `check_run` and `decision` are projections of `event`, written in
  the same transaction.
- Rows are read by time (`at`), not by `seq`: the ledgers of a repository's
  clones are imported one after another. Each named query of
  `ledger-queries.ts` for the newest rows has its index
  (`crates/wk-store/tests/ledger.rs`).
- **Hash chain and retention.** Decisions and reviews stay for ever; check
  detail goes 30 days after the merge. Pruning sets `event.line` to NULL and
  keeps the row with its hashes, so the chain of a source still links across a
  pruned range. Only the content of a pruned line can no longer be verified.
- `search` holds no text of its own; `kind` and `ref` name the row of a hit.
- `meta.machine` is minted with the database. A clone's folder means something
  only on its own machine.

## Identity

A repository is a minted id (UUIDv7). **In doubt two repositories stay two.** A
split can be joined later; a mix of work and personal history cannot be taken
apart.

For a checkout, the first answer wins:

1. **`origin` is a known address**: that repository, whatever the folder was
   before. A clone of another repository gets a new clone id, since the rows of
   the old one stay where they are.
2. **The clone is known**, by one of two proofs, never by its path:
   - its id, in `<git common dir>/workit/clone-id`. It moves with the folder and
     every worktree shares it. When the clone still lives elsewhere with the
     same id, this folder is a copy and a new clone.
   - the git dir itself, when the id is missing (a sandbox that cannot write
     `.git`): its device, its number there and its time of birth. Where the
     system does not give all three, there is no proof.

   With an `origin` the store does not know, it is a fork when another remote
   still has an address of the old repository (`gh repo fork` calls it
   `upstream`), so it is a new repository. Else the forge renamed it, if a root
   commit of HEAD is one the store has of that repository, and the address is
   added. Without that proof it is a new repository: another history, or a
   shallow or empty clone, which has no root commit to show.
3. **A new repository.**

| Case | Result |
| --- | --- |
| Renamed or moved | the same clone |
| Copied | a new clone; the same repository only through `origin` |
| Two clones | one repository, when `origin` says so |
| Fork, cloned or made in a clone | another repository |
| No remote | a repository of its own |
| Folder deleted, another repository made there | two; `clone.gone_at` marks the first, its history stays |
| `.git` restored from a backup without its id, no `origin` | another repository |

An address is `host[:port]/path`, without scheme, password, `.git` or a default
port. Differences from `remoteIdentity` in `ledger.ts`:

- An ssh alias stands for itself. So an https clone and an alias clone of one
  repository are two until a later slice reads ssh's config.
- Only github.com, gitlab.com and bitbucket.org ignore case and a leading slash.
  On any other host `git@host:/srv/x`, `git@host:srv/x` and `git@host:srv/X` are
  three, and `git@host:/srv/x` and `ssh://git@host/srv/x` are two.
  `https://host/g/p` and `git@host:g/p` are one.
- With another ssh user than `git`, a relative path belongs to that user's home.
- A path on this machine counts through that repository's own `origin`. A plain
  folder inside a repository is no address.

Root commits never join two repositories by themselves: forks and templates
share them. Beside the rename above, they are a hint for a person who links two.

A folder outside git is refused; how it is named here is not decided.

## Not here yet

`store doctor`, backups (also the one before a migration), the gate journal,
the spool, the import, retention and the views for `workit sql`.

The import has to know which ledgers it has read. A clone can become another
repository (a new `origin`) while its old ledger is still in its `.git`: that
ledger must not come in again under the new repository.
