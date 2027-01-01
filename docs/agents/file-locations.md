# File locations

Read before adding a file Workit keeps outside a repository, or code that names
one. Every user-level Workit location comes from one resolver,
[`packages/workit-core/src/core/workit-paths.mjs`](../../packages/workit-core/src/core/workit-paths.mjs):
`workitDir(kind, env, platform)` and its `configDir`, `stateDir`, `dataDir`,
`cacheDir` and `runtimeDir` shorthands. TypeScript imports it. The hook launchers
carry byte-equal copies (`workit-claude-code/bin/`, `workit-codex/bin/`), and the POSIX shell launchers embed its `STATE_DIR_SH`,
`CONFIG_DIR_SH`, `DATA_DIR_SH` and `RUNTIME_DIR_SH` functions verbatim
(`workit-claude-code/bin/workit`, the owned launcher `workit upgrade` writes,
`workit-core/scripts/lib/config-dir.sh`). `test/workit-core/workit-paths.test.ts`
holds the copies equal and runs the shell functions against the JavaScript;
`test/workit-core/file-locations-lint.test.ts` fails when other code builds a
Workit location from `homedir()`, an `XDG_*` variable, `APPDATA`,
`LOCALAPPDATA` or `Library/Application Support`.

Linux and macOS follow the
[XDG Base Directory spec](https://specifications.freedesktop.org/basedir-spec/latest/).
An absolute `XDG_*` variable wins on every platform; a relative one is ignored,
as the spec says. A `WORKIT_*` override names the directory itself and wins over
everything.

## Locations

| Kind    | Linux and macOS                                            | Windows                                    | Env override (first wins)                           | What lives there                                                                                                                                                                                          | Written by                                                                                    |
| ------- | ---------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| config  | `$XDG_CONFIG_HOME/workit`, else `~/.config/workit`         | `%APPDATA%\workit`                         | `WORKIT_CONFIG`, `WORKIT_CONFIG_DIR`, `XDG_CONFIG_HOME` | `workspaces.json` (grants, roles; the hooks' write gate denies an agent's write to it, and so do the native deny rules `workit setup` writes on Claude Code and OpenCode, [configuration](../guides/configuration.md)), `workspaces.json.seal` (the authority fields the user last accepted with `workit workspace seal`; account dir only, [grants](../guides/grants.md#the-seal)), `config.json`, `vcs.json`, `youtrack.json`, `rules/`, `templates/`. Grants, the endpoint, verification, remote caps and remote matches (a checkout no glob covers placed by its `origin`), `youtrack.writes: auto` and `youtrack.autoHosts` are read only from the default dir under the account home (a redirect only lowers them to the defaults), which comes from the OS account record on every runtime and never from `HOME`, `USERPROFILE` or an override (D15, `core/account-home.ts`); a bench world (`WORKIT_EVAL_WORLD`, [eval.md](eval.md)) shows and writes grants in its own `config/` dir and counts only where no real workspace matches, and only for its endpoint and lowered grants. A bench run gets a world `HOME`, so none of these resolve to yours ([isolation](eval.md#isolation-and-the-tripwire)). | the user, `workit init`, `workit setup`, `workit grant`, `workit workspace` (`seal`: the user's terminal only), `workit upgrade` (update settings, the first-seal offer)    |
| state   | `$XDG_STATE_HOME/workit`, else `~/.local/state/workit`     | `%LOCALAPPDATA%\workit`                    | `WORKIT_STATE_DIR`, `XDG_STATE_HOME`                | `logs/`, `node.json` (the hook Node), `heavy-commands.json`, `hook-runs/`, `hook-skips.jsonl`, `leases/`, `issued/`, `issued-tokens/` (token hashes of issued subagent ids; read from the state dir the hooks pinned in each checkout's `<git-common-dir>/workit/ledger/issued-registry`, never from a call's own env, #980), `live-sessions/` (one live-session marker per checkout), `worktree-bind/` (the worktree each implementer is bound to), `agent-stamps/` (one empty file per `workit` call a Claude Code or Codex hook let through, naming the calling subagent, or none for the lead, for the CLI to claim, kept 2 minutes, #883; a check row records whether a claimed stamp named its agent, `agentFrom`, and on those hosts only such rows hold a verdict, #972), `stale-plugin/` (Claude Code's once-per-session stale-plugin markers), `said-once/` (which rule for **Needs you** a session began with), `verdicts/` (a per-remote mirror of recorded verdicts, and `verdicts/sets/` the set verdicts every repository's merge gate reads, #891), `host-permissions.json` (what setup wrote into host settings) and `host-permissions-backup/`, `approvals/` (approval requests and the user's grants, which agents may not write), `threads.db` (with its `-wal` and `-shm` files: the per-user SQLite store, mode 0600; no hook opens it yet and the write gate denies an agent's write to it; [threads spec](../specs/threads.md)), `index.db` (with `-wal` and `-shm`: per-session numbers `workit sessions list` reads from each host's own session store, and for 400 days the [words of the sessions](../specs/session-words.md), secrets masked, mode 0600, not writable by agents; kept in state, not cache, because hosts prune the transcripts it was read from; [index.db spec](../specs/index-db.md)), `workit.db` (with `-wal` and `-shm`: Workit's own events, numbers and keyed hashes only, one row per CLI run written after its output, or on exit when a verb exits inside `main()`, mode 0600; and the [state markers](#state-markers) only the CLI reads, as tables: `last_failures`, each session's last failing verb and its output for `workit feedback`; [events spec](../specs/events-db.md)), `telemetry-machine-id` (random 32-char opaque hex machine id, mode 0600, generated once for `workit stats export|sync`), `telemetry-consent.json` (consented schema version and destination for `workit stats sync`, mode 0600), `telemetry-cache/` (local mirror of synced `m/<machine>/<yyyy-mm>.json` rollups for offline `workit stats --all` / `--compare`, mode 0600), `hook-denials/` (one immutable `<ts>-<pid>-<rand>.jsonl` per-burst file per hook deny, written via `.tmp-*` `O_EXCL` mode 0600 + atomic rename and imported idempotently into `workit.db` by the next CLI run; legacy `hook-denials.spool*` files from earlier builds are still drained), `procs/` (the process registry's files: `logs/<id>.log` each background process's output, `notices/<session>.json` the RSS ceiling and idle notices for one owner session, `idle/` the idle rule's session stamps, plans and watcher state, `rows/<id>.json` per-row facts the `procs` table has no column for and `rows/<id>.stop` a stop request its supervisor polls for; `teardown.log` the session-end teardown's log and `reap-at-start.stamp` (with its `.claim`) the once-per-10-minutes reap stamp; [background processes](../guides/processes.md)), `gc/` (`auto.stamp`, `auto-trigger.stamp`, their `.claim` locks, `pending-notice.json` `old-notes-notice.txt` (what is deleted in a week, until the person saw it) and `told.stamp` (when they last did, and which one) for `workit gc --auto`), `model-limits.jsonl` (usage limits and once-only claims, one line each; `.old` is the set-aside file; an older Workit's `model-limits.json` is still read), `notices/`, `ytrack-skill.json` (the ytrack skill dirs an older Workit installed, until `workit upgrade` retires them), `upgrades/` (config backups), heartbeats, managed worktrees in `worktrees/<repo>/<slice>` (`<repo>-<hash>` when another checkout with that name already has worktrees there), merged ones for 14 days in `worktrees/<repo>/.trash/<name>` (5 GB per repository at most, [cleanup](../guides/cleanup.md#the-trash)); they hold uncommitted work, so they are state; the task store of each folder outside git in `folders/<folder>-<hash>` (ledger, tasks, plans, retros, handoffs, notes: what `<git-common-dir>/workit/` holds for a clone), and each fanout worker's scratch dir in `scratch/<repo>/<slice>` (the same `<repo>` dir name, mode 0700, outside every working tree; race attempts use `<slice>+try<n>` beside it; they go with the slice's worktree on `fanout worktree release`, `workit gc --worktrees --apply` and the cleanup after a merge: a merged slice's scratch waits in `scratch/<repo>/.trash/<name>` as long as its worktree does), and in `old-notes/<repo>/` the packed scratch folders of finished work (`<slice>.tar.zst` or `.tar.gz` with its index `<slice>.json`; `.waiting/<id>/` holds those not packed yet; [old notes](../guides/cleanup.md#old-notes)) | the CLI (`workit run --bg` and its supervisor write `procs/`), every host's hooks and launchers, `workit setup` and `workit upgrade`               |
| data    | `$XDG_DATA_HOME/workit`, else `~/.local/share/workit`      | `%LOCALAPPDATA%\workit` (install in `install\`) | `WORKIT_INSTALL_ROOT` (the install root), `WORKIT_STORE_DIR` (the store's own directory), `XDG_DATA_HOME` | the owned CLI install: `versions/`, `current`, `bin/workit`; and `store/`, the per-user store `workit.db` with `-wal`, `-shm` and `workit.db.lock` (mode 0600 in a 0700 directory). No command makes it yet; a gate will read only its default place under the account home, whatever the variables say ([store spec](../specs/store.md#what-a-gate-reads))                                                                                                                                   | `workit upgrade --cli`; the dev share-clone installers (`install-*.sh`, via `workit_data_dir`) |
| cache   | `$XDG_CACHE_HOME/workit`, else `~/.cache/workit`           | `%LOCALAPPDATA%\workit\cache`              | `XDG_CACHE_HOME`                                    | reserved: regenerable files. Worktrees from before the move stay in `~/.cache/workit-wt` (never moved; cleanup and `workit gc --worktrees --apply` sweep merged ones and remove the dir once empty; `workit doctor` `legacy_dirs` reports it as info until then) | nothing yet                                                                                   |
| runtime | `$XDG_RUNTIME_DIR/workit`, else `$TMPDIR/workit-<uid>`     | `%TEMP%\workit`                            | `XDG_RUNTIME_DIR`                                   | sockets and locks that die with the session                                                                                                                                                              | the dev `sync-runtime.sh` lock (`sync.lock`), via `workit_runtime_dir` in `scripts/lib/config-dir.sh` |

`APPDATA` and `LOCALAPPDATA` fall back to `<profile>\AppData\Roaming` and
`<profile>\AppData\Local` when unset.

### State markers

Small per-user files under `<state>` that remember one fact per session,
checkout or lead. Hooks never load SQLite (the threads store's
[hook rule](../specs/threads.md#hooks)), so a marker a hook reads or writes
stays a file and `workit gc` prunes it by age (mtime; a heartbeat or rewrite
refreshes it) or, for a worktree binding, once its worktree is gone
(`--dry-run` only counts,
[`core/markers.ts`](../../packages/workit-core/src/core/markers.ts)). A
marker only the CLI reads moves into `workit.db`, and its old files are
imported once on the CLI's first open and deleted
([events spec](../specs/events-db.md#cli-state)).

| Marker | Read by | Where | Retention |
| --- | --- | --- | --- |
| `live-sessions/` | hooks (write gate) | file | `workit gc`: 30 days (TTL 15 min), as long as issued ids, whose guard reads it |
| `worktree-bind/` | hooks (`hooks/worktree-confine.ts`) | file | `workit gc`: once the bound worktree is gone (written once, never refreshed, so never by age while it exists); an unreadable one after 30 days |
| `issued/`, `issued-tokens/` | hooks and CLI (`host-session.ts`) | file | `workit gc`: a lead's ids and tokens together, once all are 30 days old and no live-session marker of that lead is left (#312); 64 per lead at issue |
| `issued-install` | the CLI, once it installed the [compiled program](compiled.md#hooks-and-mcp-servers-without-node); `bin/start.sh` reads it where nobody can judge a tool call | file | `workit uninstall` |
| `antigravity-helpers/` | Antigravity hooks (`hooks/antigravity-helpers.ts`): the role of each helper a lead started, by conversation id | file | the hooks: a lead's dir after 30 days, at a later start |
| `agent-stamps/` | written by hooks, read by the CLI | file | 2 minutes at the next stamp; `workit gc`: a session's dir after 7 days |
| `stale-plugin/` | Claude Code hooks | file | `workit gc`: 7 days |
| `hook-runs/` | written by hooks, read by `workit doctor` | file | none needed: one per host and event |
| `said-once/` | hooks up to 5.0.1 (a session's rule for **Needs you**; no longer written or read) | file | `workit gc`: 30 days after its last use |
| `breaks-told` | none since 5.1 (the removed verb `breaks` of 5.0; empty) | file | left alone: one empty file per setup |
| `last-failure/` | CLI only (`workit feedback`) | `workit.db` `last_failures` | rows older than a day go on each write |
| `drafts-shown/` | CLI only (`youtrack`, `release` drafts) | file: each holds a draft's full text, and `workit.db` takes a new free-text column only through a privacy-reviewed `TEXT_COLUMNS` entry (`scripts/repo-rules/plugin.mts`) | `workit gc`: 30 days |
| `thread-cards/` | written by hooks and the card's server, read by both (`hooks/catch-up-thread.ts`, [the card in T3 Code](../specs/catch-up.md#the-card-in-t3-code)) | file (0600, with the words of the questions): `<session hash>.json`, the newest card of a thread; `<card>.said`, what the person wrote on a card, sent or not (10,000 letters each); `<host>.draws`, empty: the app draws pages; `<session hash>.say`, a catch-up that the agent was asked to say (`hooks/catch-up-say.ts`), until it did | `workit gc`, also the automatic one: 14 days after the last write. An older card draws from the copy in the app |
| `requests/` | none since 5.1 (the removed verb `requests` of 5.0 wrote it); `core/old-requests.ts` reads it | file: one dir per repository with the user's own words: `<message>.txt`, `<item>.open` and `.closed`, `store` | `.open`: only the user, and `workit doctor` (`removed_requests`) names the folder while there is one; a `.txt` that an `.open` one names stays with it. All else: `workit gc` and the automatic gc, after 14 days; an empty dir goes too |
| `clean-checks/`, `config-cleanup/` | nothing (an older Workit) | file | left alone: `config-cleanup/` holds config backups |

The Claude Code plugin also keeps two files a session in its own data folder, which the host names
(`CLAUDE_PLUGIN_DATA`, `~/.claude/plugins/data/<plugin>/`), since its mod can neither load `workit-paths.mjs` nor read the
environment: `catch-up-<session>.seen.json` (whether the band above the prompt can be seen, the host's
process and the time) and `catch-up-<session>.back.json` (0600: the last absence and the catch-up's text, emptied as soon as the mod
has read it). The next catch-up in any session removes those older than a day (`core/src/catch-up-band.ts`).

### The account home (grants)

Grants, and the user's own ssh and git config that the remote checks trust,
are read under the account home (`packages/workit-core/src/core/account-home.ts`),
which no variable a caller sets moves:

| Runtime | Linux | macOS | Windows |
| --- | --- | --- | --- |
| node | `os.userInfo()` (`getpwuid_r`) | `os.userInfo()` (`getpwuid_r`) | `os.userInfo()` (the process token's profile dir) |
| bun | the `/etc/passwd` line of the uid (`#` lines skipped), else `/usr/bin/getent passwd <uid>` | the `/etc/passwd` line of the uid, else `/usr/bin/id -P` | `C:\Windows\System32\whoami.exe /user` for the SID, then `reg.exe query` of its `ProfileList` `ProfileImagePath` |

Bun's `os.userInfo()` follows `HOME` (`USERPROFILE` on Windows), so bun uses
the record directly. An account absent from `/etc/passwd` (LDAP, NIS, sssd)
goes through `getent`, with a 3 s timeout. Each program runs by absolute path
with a fixed env (none, or `SystemRoot` on Windows) and no shell. On Windows
only `%SystemDrive%` and `%SystemRoot%` in `ProfileImagePath` are expanded,
from `C:\Windows`; any other variable fails closed. When no record answers
there is no account home: no grants are read (the D4 defaults apply), `grant
set` refuses, and no fallback path is built. The bench's isolation self-check
judges the `workit` first on the run's `PATH` ([eval.md](eval.md#isolation-and-the-tripwire)).

### Shell completion files (legacy cleanup)

Shell completion generation was removed (#1255); `workit uninstall` still cleans up
per-user completion files an earlier Workit wrote (`# workit-owned-completion`
marker only) via
[`packages/workit-cli/src/completion/install.ts`](../../packages/workit-cli/src/completion/install.ts).

| Shell | Linux and macOS                                                                                             |
| ----- | ----------------------------------------------------------------------------------------------------------- |
| zsh   | `$XDG_DATA_HOME/zsh/site-functions/_workit`, else `~/.local/share/zsh/site-functions/_workit`               |
| bash  | `$XDG_DATA_HOME/bash-completion/completions/workit`, else `~/.local/share/bash-completion/completions/workit` |
| fish  | `$XDG_CONFIG_HOME/fish/completions/workit.fish`, else `~/.config/fish/completions/workit.fish`              |

### Agent skill dirs (ytrack)

ytrack 0.6.0 and newer installs and refreshes its own agent skill
(`~/.agents/skills/ytrack`, `~/.claude/skills/ytrack`); Workit writes none.
An older Workit installed `<root>/ytrack` into each host's own user skills dir
(sources in [hosts.md](hosts.md#host-parity)) and recorded them in
`ytrack-skill.json`. Once `~/.agents/skills/ytrack` exists, `workit upgrade`
removes the recorded Codex and OpenCode copies (and any Cursor or Pi copy, since
Workit 3) and deletes the record; `workit uninstall` removes recorded dirs that are left, never
`~/.claude/skills/ytrack` while ytrack keeps its skill.

## Repository locations

Workit never asks a repository to ignore anything: no Workit file it or an
agent writes lands in a working tree where Prettier, ESLint or Jest would scan
it, so no Workit name has to enter a shared repo's `.gitignore`,
`.prettierignore` or tool config (#742).

Per-repo files have two homes. A repo's `.workit/` holds only committed team
config; everything a clone writes for itself lives in the store,
`<git-common-dir>/workit/`, which every worktree of the clone shares and which
`git clean` and worktree removal never touch. Outside git the store is
`<state>/folders/<folder>-<hash>` (`folderStoreDir` in `workit-paths.mjs`,
keyed like a checkout by the folder's canonical path), never in the folder:
a non-git parent, a home folder or a synced folder gets no Workit file (#892).
`workit dir <kind>` prints (and for a per-clone kind creates) a
location, so agents never invent one; its user-level kinds print the table above.
[`core/repo-paths.ts`](../../packages/workit-core/src/core/repo-paths.ts) resolves
the per-clone kinds.

| Location                             | Scope                     | What lives there                                                                                    | Written by                                            |
| ------------------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `.workit/`                           | committed, shared by team | `checks.json`, `risk-paths` and future shared config; no `.gitignore`, no runtime files              | the team; `workit doctor --fix` moves a root config in |
| `<git-common-dir>/workit/ledger`     | per clone                 | the shared ledger (`ledger.jsonl`)                                                                  | `workit ledger`, checks, verdicts, hooks              |
| `<git-common-dir>/workit/store.db`   | per clone                 | SQLite (0600, WAL): `workit check` logs and verdict captures as zstd blobs by digest, kept while a ledger row names them; the CLI's copy of each task it touched (`task`, `task_event`), whose `tasks/<id>/` files stay complete for hooks and in-process hosts ([store-db.md](../specs/store-db.md)) | `workit check`, CLI task commands; `workit gc --store` drops old unreferenced blobs and the rows of removed tasks, then vacuums |
| `<git-common-dir>/workit/blobs`      | per clone                 | stored candidates, the file copy of `workit check` logs (`blobs/logs`, pruned by `workit gc`), verdict captures (`blobs/captures`) | the task store, `workit check`, `workit ledger verdict` |
| `<git-common-dir>/workit/plans`      | per clone                 | plan files (shape, fanout plan JSON, the one-slice plan an ad-hoc `fanout worktree create <slice>` writes): `workit dir plans` | agents, `workit fanout worktree create` |
| `<git-common-dir>/workit/retros`     | per clone                 | retro reports and unposted `workit feedback` drafts (mode 0600): `workit dir retros` | agents (workit-retro), `workit feedback` |
| `<git-common-dir>/workit/handoffs`   | per clone                 | handoff notes too long for `--note`: `workit dir handoffs`                                           | agents (workit-continue)                              |
| `<git-common-dir>/workit/notes`      | per clone                 | an agent's or user's notes, never in `.workit/`: `workit dir notes`                                 | agents, the user; `workit doctor --fix` moves untracked `.workit/` files here |
| `<worktree>/.workit-scratch`         | per worktree              | a verifier's or reviewer's probes in the candidate worktree (hidden through `info/exclude`); a worker's scratch is `<state>/scratch/<repo>/<slice>` | the judge agents                                      |

The store's `hooks/` holds small per-session hook markers. `skills-<session>.json.seen`
is empty: its mtime is when the prompt hook last wrote a `person.seen` ledger row
(at most one a minute per session; the row has no text of the message). A stop or
question hook that keeps an ask removes it, and one older than `<state>/away-ended.json` does
not count, so the person's next message always gets its row. `skills-<session>.json.asks` exists from the first message of a session on, `{}` while it never asked anything: whether
the next message may need a note (`due`; else the prompt hook does not read the
ledger), the ids of the open items, of what fell out of a list and was told, and the host's message id at the last note, and
the characters of all notes, never a text. It is written in one step; a missing or broken one means that nothing was told yet. `skills-<session>.json.compact` holds the time
at which the session's last summary was asked for and, until it came, the word of its heading; `.recap` beside it holds the
recap an OpenCode session got after its last compaction (secrets masked) with the host's id of that checkpoint, since each request needs
the same bytes, also after a restart; `.next` which model an OpenCode session left at a usage limit, which one it is on, when it last compacted for that, and the lines not said yet, written in one step; `.break` only 5.0 wrote and nothing reads: it goes with its session's markers after 30 days. `helpers-failed/<hash>.json` is there while a helper's failed run waits to be taken up: ids, title, branch and time, never the error; one older than 3 days goes with the next look.
`person.seen` is empty: its mtime is the
person's last message in any session of the repository. `catch-up-<epoch ms>.shown` is empty:
the catch-up for the absence that began then was shown; the next one replaces it. `catch-up.last-shown` is empty: its mtime is
when that was. `<state>/person.seen` is empty too: when the person last typed in any session of this
machine. The mtime of `<state>/person.back` is when they last came back to it after an absence; it has how often that was tried to tell, when an announced one began, which process holds it while a command for the catch-up waits, and whether they heard that it failed; it is
empty once they were told. `skills-<session>.json.typed`: when the session told its own questions after that return; older than it, with a count of tries, while it did not. `.here` beside it is
empty: the last row of a `!` line or the command for the catch-up. And
`catch-up-<epoch ms>-<session hash>.shown` says that the session showed its own questions then.
`skills-<session>.json…` files ending in `.away` hold the start of the absence that the session was told
of (`lost` once a compaction took that line or it did not arrive), and `.away-shown` the one whose line the person saw. The absence itself is per user, without words:
`<state>/away.json` (`since`, `until`), and `<state>/away-goes/`, one file per session that says how often
its stops went on; both are removed when it ends. `<state>/away-ended.json` (`at`) stays: when an agent
last ended one.

The store also holds the task store (`tasks/`, `checkouts/`, `store.json`) and
`legacy/<checkout>/v2/`, the backup of what older runtimes left in a checkout's
`.workit/`. Older Workit wrote a self-ignoring `.workit/.gitignore` and
kept a 2.x marker (`workspace.json`) and migrated 2.x task files there. The
store now moves those leftovers into the backup once, on the next write or CLI
call, deleting only exact markers it wrote; `ensureWorkitDir` removes a
generated `.gitignore` (`*`, or `*` with `!risk-paths`) on the next config write
and keeps any other.

`workit doctor` row `workit_notes` warns when a checkout's `.workit/` holds
untracked files other than team config (`checks.json`, `risk-paths`; a
`.gitignore` and the old store files the task store moves into its own
`legacy/` backup, such as `ledger/`, `tasks/` or `metadata.lock`, are left
alone too), with their count. `workit doctor --fix` moves
each into `workit dir notes` at the same relative path, prints each move, never
overwrites (a taken name gets `-2`, `-3`, … before its extension), never
touches a tracked file or team config, removes the `.workit/` dirs it emptied,
and does nothing outside git. A second run finds nothing to move.

### A `.workit/` outside git

Older Workit kept a non-git folder's store in `<folder>/.workit` (`store.json`,
`ledger/`, `checkouts/`, `tasks/`, `keys/`, `hooks/`, and any plans or retros
written there). The first Workit call that resolves the store for that folder
(any CLI verb, hook or `workit dir`) moves it into `<state>/folders/<folder>-<hash>`
once ([`store/folder-store.ts`](../../packages/workit-core/src/store/folder-store.ts))
and prints one line naming both paths. It never replaces an entry the new
store already has: those stay, beside a `MOVED-TO-STATE.txt` naming the new
store and the merge command. The folder's own config (`checks.json`,
`risk-paths`) stays, and so do what a 2.x migration left for 2.x readers
(`recovery/`, `tasks/<id>.json` stubs and the `workspace.json` marker); the
marker and a generated `.gitignore` go once nothing else is left. A second run
finds nothing to move.

`workit doctor` row `stray_workit` warns about each `.workit/` holding Workit
state in the cwd or a parent that is not inside a repository, with the command
that moves it (`workit --cwd <folder> dir notes`). A `.workit/` holding only
`checks.json` or `risk-paths`, or one inside a repository, is not listed.

## Not Workit locations

The lint test allowlists these: they are other tools' files, which Workit reads
or writes where those tools keep them.

- Node version managers (fnm, nvm, volta, mise, asdf), including
  `~/Library/Application Support/fnm`: `node-resolve.mjs` and the shell launchers
  scan them for a Node 24.
- Host files: `~/.claude`, `~/.codex`, `$XDG_CONFIG_HOME/opencode`, the OpenCode
  cache, Claude Code's managed settings; `~/.cursor` and `~/.pi` only for the
  Workit 3 cleanup of an old Cursor or Pi install (`workit upgrade`,
  `workit uninstall --hosts=cursor|pi`).
- `~/.ssh/config`, `gh` and `glab` config dirs, `~` in a shell command, the
  systemd user runtime dir, the user's `bin` dir on PATH (`XDG_BIN_HOME`,
  `~/.local/bin`) and sandbox environments a probe hands a child process.

## Migration from older locations

Before this resolver, macOS kept state in `~/Library/Application Support/workit`
and Windows kept config in `~\.config\workit`. The first CLI run or hook run
(`migrateLegacyDirs`) moves such a directory to its new place when the new one
does not exist yet and no override or `XDG_*` variable is set for that kind. It
leaves `<old dir>.moved-<UTC stamp>` beside the old place, naming the new one,
and the CLI logs one line in the new state dir. A second run finds nothing to
move.

`workit doctor` row `legacy_dirs` reports the result: `info` after a move,
`warn` when an old directory is left beside an existing new one, with the exact
command that merges it (`cp -Rn <old>/. <new>/ && mv <old> <old>.moved-<stamp>`;
`robocopy … /E /XC /XN /XO; Rename-Item …` on Windows).

| Old location (until this change)        | New location             | Platform |
| --------------------------------------- | ------------------------ | -------- |
| `~/Library/Application Support/workit`  | `~/.local/state/workit`  | macOS    |
| `~\.config\workit`                      | `%APPDATA%\workit`       | Windows  |
