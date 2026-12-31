# Index: the per-user session index

Status: step 0 of #1047 (measure first). Decisions mxdsho0u and mxdshoc3.

Workit needs before/after numbers (tokens, hook denials, refusals, tool calls)
across hosts, and the hosts already record them in their own session stores.
`index.db` copies those numbers into one per-user
SQLite file that a later `workit stats` reads. It is rebuildable from the host
files only while they last (Claude Code transcripts age out), so it lives in
the state dir, not the cache. Since schema v2 it also holds the packed words of the
sessions: [session-words.md](session-words.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/stores-dark.svg">
  <img alt="Stores and readers: Claude Code JSONL transcripts, the Codex state sqlite threads table and the OpenCode session_v2 table (read only) feed the per-user index.db; the workit CLI and hooks write the per-user workit.db and, per clone, ledger.jsonl and store.db (check logs; on main, verdict captures, tasks and a ledger copy); workit stats and workit sessions read them, and the dashboard, the Claude Code sessions pane, the OpenCode TUI plugin (main only) and agents use the same JSON envelopes" src="../assets/diagrams/stores.svg">
</picture>

## The file

- Path: `<state>/index.db`, beside `threads.db` (`WORKIT_STATE_DIR`, else
  `XDG_STATE_HOME/workit`, else the platform default;
  [file-locations.md](../agents/file-locations.md)).
- Opened with `openSqliteStore` from `store/threads/store.ts`: the same rules as
  [threads.db](threads.md) (0600, link and owner checks, WAL, sliced busy
  waits, forward-only migrations, a newer schema with a breaking change this
  build lacks refused before any write;
  [migrations](threads.md#migrations)), plus `PRAGMA synchronous = NORMAL` (losing the last commits on a power cut
  only means the next sync reads those bytes again).
- No hook loads it. `workit sessions list` syncs it on demand, and `workit gc --auto` in the background; there is no
  watcher.
- Only Workit writes it: the write gate's ledger guard denies an agent's edit
  or shell write to `<state>/index.db*` (as for `workit.db*`); reads pass.

## Schema (v2)

All tables are `STRICT`. TEXT is allowed only where the repo rule
`sqlite-text-column` (`scripts/repo-rules/plugin.mts`, `TEXT_COLUMNS`) lists
it: `meta (key, value)` (on a table named `meta` only), and in `sessions` the
native session id, cwd, git branch and model, in `places` the path, real path, clone and origin of a
folder, and in `forgotten` a path. No title, preview, thinking, tool
input or tool output is stored; what was typed and answered is only in the packed bodies of `packs`. The rule also counts a column typed `ANY`, an
untyped one and one whose type it cannot read as able to hold text, and reads
SQL built from template interpolations, same-file `const`s and `+` joins.

- `sessions`: one row per host session. `host` is an integer enum
  (1 claude-code, 2 codex, 3 opencode, 4 cursor, 5 pi; append-only; 4 and 5 are
  retired values kept for old rows: no reader writes them since Workit 3 and they
  still read without error),
  `native_id`, `lead_id` (the lead session's row) and `is_subagent`,
  `started_ms`/`updated_ms` (epoch ms), `model`, `cwd`, `git_branch`,
  `input_tokens`, `output_tokens`, `reasoning_tokens`, `cache_read_tokens`,
  `cache_write_tokens`, `total_tokens`, `cost_micro` (micro-USD, only when the
  host records a cost: OpenCode), and the transcript counters `tool_calls`,
  `workit_calls`, `hook_denials`, `refusals`, `handoffs` (assistant text that
  asks the person to run something themselves, matched with the direction
  review's pattern; Claude Code in `index.db`, since OpenCode keeps message
  text in `part`, which is never scanned — OpenCode hand-offs are recorded by
  the plugin into `workit.db` instead, see [events-db.md](events-db.md#agent-hand-offs)). A counter a host does not give is NULL,
  never 0.
- `session_refusals (session_id, code, count)`: refusal counts per code. The
  code is the index (from 1) into the closed list `REFUSAL_CODES` in
  `store/index-db/schema.ts`; `other` counts a snake_case refusal code not on
  the list.
- `sources (path_hash, session_id, inode, size, offset, head, last_message)`:
  the Claude Code watermark per transcript. `path_hash` is the first 48 bits of
  the path's SHA-256, so no path is stored; `head` hashes the first 256 bytes
  under the watermark, so a file replaced in place (a reused inode, a rewrite
  of any size) is read again from the start instead of from the old offset.
- `marks (host, mark)`: the Codex and OpenCode `updated` watermark.
- v2, for the words: `packs (owner, month, last_ms, body)`, one row per session and month; `records (repo, read_ms)`, when
  Workit's own records of a clone were last read; `places (session, path, real, top, remote)`, each folder a session was in
  as it was read at the time: its real path (NULL when it was gone), the main work tree of its clone and the keys of its origin, one a line (no
  user or password); `forgotten (place, at)`, the folders that `forget --repo` named; in `sessions` `words_state`
  ([left out or waiting](session-words.md)), `words_seq` (the last OpenCode message read) and `words_after` (nothing said up to then is kept). `sources` also holds the
  mark of each Codex rollout. Deleting a session deletes its packs and places (a trigger). A session with `updated_ms` NULL is
  known only from Workit's own records.

## Reader version

`READER_VERSION` (`store/index-db/sync.ts`) names how the readers count; it is
kept in `meta` as `reader_version`. A sync that finds another version (or
none) first drops the watermarks (`sources`, `marks`), so every source still on
disk is read again from the start: a Claude Code session is reset before its
re-read, and Codex and OpenCode rows are overwritten. A change to what a reader
counts bumps it, so a session still on disk never mixes old and new counts. A
session whose transcript the host has since pruned keeps its row, counted by
the reader of its day: the index is the only record left of it (so an OpenCode
copy indexed before version 3 stays when its transcript is already gone).
Version 4 counts again what two syncs at once could double before it, and version 5
reads the words of Claude Code's sessions.

## Readers

Each host root has an override for tests: `WORKIT_CLAUDE_PROJECTS_DIR`,
`WORKIT_CODEX_DIR`, `WORKIT_OPENCODE_DATA_DIR`. A host whose store is missing
is skipped; one that cannot be read is a warning in the envelope, never a
failure.

- **Claude Code**: `<projects>/*/<session>.jsonl` and
  `<projects>/*/<session>/subagents/*.jsonl` (projects:
  `CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`). Append-only, so
  each file keeps (inode, size, byte offset): a sync reads only the bytes after
  the offset, up to the last newline; a torn last line waits for the next
  sync. The file is read in 8 MiB chunks; a line longer than one is kept as
  the list of its chunks and joined once, at its newline, and a line over
  64 MiB is never parsed: its chunks are dropped as it grows and the offset
  moves past it. A new inode or a file shorter than the offset resets the session and
  reads it again. Lines are only parsed when they can count (assistant lines,
  tool results mentioning Workit or a host denial); other lines give their
  timestamp. Tokens are counted once per message id (Claude Code writes one
  line per content block, each with the message's usage); the last id is kept
  across syncs. A transcript whose first line naming an `entrypoint` says
  `opencode` is OpenCode's own copy of a session its reader already counts: it
  is not indexed, and a row an earlier sync gave it is deleted. One without the
  field counts as Claude Code. A subagent's id is its file stem (`agent-<id>`)
  and its lead the session directory it sits in. Counters: `tool_use` blocks, Bash commands
  naming `workit`, tool results holding `hook error: workit <rule>:` (hook
  denials), and Workit refusals (any other tool result of a Workit call naming
  a refusal code). A hook denial is never also counted as a refusal, even when
  its text names a code or says `Retry as`.
  A sync adds a part only while the watermark it read from is unchanged, checked
  in the same transaction; otherwise it reads again from the new watermark, so
  two syncs at once count each part once.
- **Codex**: the `threads` table of the highest `state_<N>.sqlite` under
  `CODEX_HOME` (else `~/.codex`), opened read-only with `PRAGMA query_only`.
  Reads id, created/updated (ms when present, else seconds), `tokens_used`
  (into `total_tokens`), model, cwd and git branch; any of those but id and
  updated may be missing and reads NULL. Rollouts are never read.
- **OpenCode**: `session_v2` in `opencode.db` under `XDG_DATA_HOME/opencode`
  (else `~/.local/share/opencode`; `opencode debug paths` prints the same
  dir), opened read-only with `PRAGMA query_only`, from the `time_updated`
  watermark. Reads cost, the five token kinds, the model id, created/updated,
  `parent_id` (the lead) and `directory`. Never `part`, `session_part` or
  `session_message`, never a write or VACUUM.
- **Cursor** and **Pi** are not read (both hosts were removed in Workit 3).

Codex and OpenCode rows hold absolute values, so a sync re-reads the rows at
the watermark itself and overwrites them; Claude Code counters are added.

## `workit sessions list [--limit <n>] [--json]`

Syncs, then lists the 20 most recently updated sessions (`--limit <n>`; `0`
lists all), newest first: host, id, lead, updated, model, total tokens, cwd,
and a last line saying how many were left out (`--json`: `total`, every column, the
refusal codes by name, and `sync`, per host whether its store was found and
how much was read: bytes for Claude Code, rows for Codex and OpenCode).

## Not in step 0

Retention, rollups, a price table, `fs.watch`, and Codex rollouts. `workit stats` reads this index: [stats.md](stats.md).
