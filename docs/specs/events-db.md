# Events: Workit's own events in workit.db

Status: step 0 (#1047, measure first), slice S1. Decisions mxdsho0u, mxdshoc3.

Workit had no history of what its own verbs and hooks did: how often a run is
refused, how often a refusal hands the work back to the user, how often a hook
denies a call, how long checks take. `<state>/workit.db` records those as
numbers, so a later `workit stats` can compare releases.

## The file

- Path: `<state>/workit.db` (with `-wal` and `-shm`), beside `threads.db`,
  which it does not touch. `<state>` is Workit's state dir
  ([file-locations.md](../agents/file-locations.md)).
- Opened with the threads store's rules (`openSqliteStore` in
  `packages/workit-core/src/store/threads/store.ts`): mode 0600, the unsafe-file
  refusals, WAL, sliced busy waits, forward-only migrations in `BEGIN
  IMMEDIATE`, and a newer schema with a breaking change this build lacks
  refused before any write ([threads spec](threads.md#migrations)).
- Events are numbers and keyed hashes only. Every column is `INTEGER` or
  `REAL` in a `STRICT` table, except `meta(key, value)` and the
  [CLI state](#cli-state) table. No argv, environment, error text,
  path, branch name or id is stored: a closed set (verb, subcommand, envelope
  code, refusal reason, verdict result, host, hook rule) is an integer id, and
  a repository, branch or check name is a keyed hash.
- Keyed hash: HMAC-SHA256 under a random 32-byte key made on first use and kept
  in `meta` (`hash_salt`), stored as the digest's first 8 bytes (a signed
  64-bit `INTEGER`). The key never leaves the file, so a hash cannot be matched
  against a guess elsewhere.

## Schema v4

v1 made the event tables; v2 added `last_failures` ([CLI state](#cli-state));
v3 added `hook_denials.dedup_key`; v4 added `agent_handoffs` (OpenCode lead
assistant hand-off events, #1202) and `meta.handoffs_since`.
v2–v4 are additive, so `compat_version` is 1: a v1 build that knows
`compat_version` keeps recording runs in a v4 file
([migrations](threads.md#migrations)). 2.44 predates the rule and refuses it.

| Table | Columns |
| --- | --- |
| `meta` | `key`, `value` (`schema_version`, `compat_version`, `hash_salt`, `handoffs_since`) |
| `runs` | `id`, `at` (epoch ms the run started), `verb`, `sub`, `code`, `reason`, `handoff` (0/1), `exit`, `duration_ms` (process start to the write), `repo`, `branch` |
| `verdicts` | `run`, `at`, `result`, `repo`, `branch` |
| `checks` | `run`, `at`, `name`, `exit`, `duration_ms`, `cpu_ms`, `max_rss_kb`, `repo` |
| `hook_denials` | `at`, `host`, `rule`, `dedup_key` |
| `agent_handoffs` | `at`, `host`, `session` (keyed hash), `dedup_key` (unique keyed hash) |
| `last_failures` | `session` (keyed hash, primary key), `at`, `verb` (text), `exit`, `text` (text) |

`repo` is the hash of the checkout's git common dir (a worktree and its main
checkout share it) and `branch` of the checked-out branch, both read from the
files under `.git` without running git; null outside a repository.

## Enums

`packages/workit-core/src/store/events/enums.ts` holds the lists; an id is the
index, and the lists are append-only. Id 0 is "none" (no verb, no
subcommand, no refusal) and 1 is "other": a token a list does not hold is
stored as 1, never as text. A test fails when the CLI registry routes a verb or
subcommand the list lacks.

- `reason`: the last envelope's `data.reason`, else its error's leading
  `<snake_case>:` code.
- `handoff`: 1 when `reason` is in `HANDOFF_REASONS`, the refusals only the
  user can clear in their own terminal: `grant_required`, `account_required`,
  `identity_unsealed`, `release_notes_unapproved`.

## The run write

`emit()` only remembers the envelope it printed last (`lastEmitted()` in
`packages/workit-cli/src/output.ts`); it writes nothing. After `main()`
returns, its output written, the CLI entry (`import.meta.main` in
`packages/workit-cli/src/main.ts`) calls `recordRunEvent` once, before it
flushes the streams and exits: one
transaction writes the run row, a verdict row for a recorded `ledger verdict`,
a check row per check child the run started, and the hook denials the spool
holds. A verb that calls `process.exit` inside `main()` (a signal handler, an
uncaught exception) never returns to it: a `process.on("exit")` handler then
makes the same write synchronously, with the exit code, so the run still
gets its one row. The entry starts loading the store module before `main()`
for that; an exit before it loads writes nothing. Shell completion
(`__complete`) records nothing; a verb called in process (tests, `main()` from
another module) records nothing.

Best effort: the writer waits at most 50 ms for another writer's lock, and
any failure (busy, unsafe file, newer schema, read-only state dir) is
swallowed. A run's exit code and output never depend on workit.db, and a
locked file costs a run about 50 to 100 ms.

## Checks

`runCheckCommand` (`packages/workit-core/src/checks.ts`) measures each check
child and leaves the numbers in a process-wide slot
(`Symbol.for("workit.checkUsage")`) for the run write; it does not import the
store. On Linux:

- `cpu_ms`: user plus system CPU of the child's reaped process tree, the
  change in `/proc/self/stat` `cutime + cstime` across the run (another child
  this process reaps meanwhile counts too).
- `max_rss_kb`: the peak of the child tree's summed `VmRSS`, sampled every
  200 ms; null for a run shorter than one sample.

Elsewhere both are null: Node has no rusage for a child process. `name` is the
keyed hash of the check's own name, which `workit check` passes to
`runCheckCommand` (each member of a check group gets its own row); a run
with no name falls back to argv (`--name <n>`, else the first word).

## Hook denials

Hooks never load the store ([threads spec](threads.md#hooks)). When
`dispatchHook` (`packages/workit-core/src/hooks/handle.ts`) renders a deny, it
writes one line `<epoch ms> <host id> <rule id>` into an immutable per-burst
file `<state>/hook-denials/<ts>-<pid>-<rand>.jsonl` (written first to a hidden
`.tmp-*` file with `O_EXCL` mode `0600` and atomically renamed) through
`hooks/deny-spool.ts`, which imports only `node:crypto`, `node:fs`, `node:path`
and the state-dir resolver. Any other decision writes nothing. The
rule id comes from the deny reason's first words matched against
`DENY_RULES`; an unmatched reason is 0. The host id indexes `DENY_HOSTS`
(`hooks/deny-spool.ts`, append-only; 0 is a host the build does not name);
`cursor` and `pi` are retired values kept so old rows still decode, and no hook
writes them since Workit 3.

The run write lists `<state>/hook-denials/*.jsonl` in sorted order without
renaming, inserts each row via `INSERT OR IGNORE` keyed on a deterministic
integer `dedup_key` (derived from the burst filename and line index), and
unlinks the drained files only after SQLite `COMMIT`. Concurrent drainers and
crashes between `COMMIT` and unlink therefore drop zero denials and insert zero
duplicates; stale `.tmp-*` files from crashed writers are pruned after 60 s.
Any legacy `<state>/hook-denials.spool` (and `hook-denials.spool.<pid>.<n>`
files from earlier builds) continues to be drained for backward compatibility.
`test/workit-core/threads-store.test.ts` bundles every hook entry and fails
if one reaches `store/threads/`, `store/events/` or a SQLite module.

OpenCode denies from its plugin, not through `dispatchHook`, and spools each
deny there itself: shell and write permissions
(`packages/workit-opencode/src/v2/permissions.ts`) and refused subagent
launches (`v2/lifecycle.ts`; only a deliberate refusal, a `LaunchRefused`
throw, is spooled: an unexpected exception still fails the launch but is not
counted).

Only Workit writes these files: the write gate's ledger guard denies an
agent's edit or shell write to `<state>/workit.db*`, `<state>/hook-denials/`,
`<state>/hook-denials/*.jsonl`, legacy `<state>/hook-denials.spool*`, and
`<state>/agent-handoffs/` (and to the other per-user stores,
`<state>/threads.db*` and `<state>/index.db*`).

## Agent hand-offs

OpenCode's `opencode.db` `part` table is never scanned (`index-db.md`), so
OpenCode's plugin (`packages/workit-opencode/src/v2/stop.ts`) inspects each
finished lead run's assistant text blocks with the same hand-off matcher
Claude Code's transcript reader uses (`hooks/handoff-spool.ts`,
`isHandoffText`) and writes one `<at> <hostId> <sessionHash> <eventHash>` line
per matching block into an immutable per-burst `O_EXCL` file under
`<state>/agent-handoffs/`. Neither message text nor raw session ids are
written. Both the CLI run write and `workit stats` drain pending files into
`agent_handoffs` via `INSERT OR IGNORE` on the keyed `dedup_key` (preventing
double-counting across duplicate plugin instances or crashes before unlink),
and unlink them only after SQLite `COMMIT`. Past windows are never rewritten:
`meta.handoffs_since` records when counting began.

## CLI state

Per-user markers that only the CLI reads move from files in `<state>` into
workit.db (#1057); markers a hook reads stay files, because no hook loads
SQLite, and get retention in `workit gc`
([file-locations.md](../agents/file-locations.md#state-markers)). This is
the one exception to the numbers-only rule: a CLI state table holds the text
its file held, under the same mode 0600, and no stats query reads it.

- `last_failures`: each session's last failing verb and the last 4,000
  characters of its output, for `workit feedback`
  (`packages/workit-cli/src/last-failure.ts`). `session` is the keyed hash of
  `WORKIT_SESSION_ID` (else `terminal`). A failure replaces its session's
  row, and each write deletes rows older than a day, which feedback ignores.
  The writer waits at most 50 ms for the lock; a failure only loses the
  hint.
- Import: an older Workit kept `<state>/last-failure/<session>.json`. The
  first open, a write or a read, inserts every well-formed file (a newer row
  wins) in the same transaction, and deletes the dir once it commits.

## Not in this slice

Retention, rollups, a stats verb, and the transcript-derived counters
(`index.db`) are other slices of #1047.
