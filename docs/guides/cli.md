# CLI reference

`workit help <command> [<subcommand>]`, or `-h`/`--help` anywhere after a
command (before a bare `--`), prints its usage, flags and examples and runs
nothing. A bare `--` ends any command's options: after it `-h` is an ordinary
value, and a command that takes no positional arguments refuses anything there
(exit 2) before it runs. A value that starts with `-`
goes as `--flag=value` (`workit git commit --message=-h`); `-h` right after a
flag that takes a value is refused as ambiguous. A `--flag` a command does not
take fails with exit 2 and an `unblock` naming the closest valid flag (or the
right form: `workit status` points at `workit task status`, `pr create --head`
at switching branches). Alternate spellings work: `--fanout` and `--name` both
select a fanout plan, `ledger verdict --sha <sha>` is `--head <sha>` (the sha
must be the head being judged), and `task list --status all` lists every task.
`pr status|merge|ready|edit|threads|reply <n>` is `--pr <n>`; two different
numbers are refused. An unknown `pr` or `ledger` subcommand, verdict result or
argument names the nearest valid one.
Global flags:
`--json` (envelope `{"ok","code","data","error"?,"unblock"?}`), `--cwd <dir>`,
`--session <id>` (act as that session; beats `WORKIT_SESSION_ID`), `--version`. Exit codes: `0` ok, `1` failed, `2` usage, `3` blocked,
`4` busy/pending, `5` unavailable.

In a color terminal, help prints bold headings, commands and flags in cyan
and dim summaries; `NO_COLOR`, `--json`, a pipe or `TERM=dumb` give the plain
text.

| Command | Purpose |
| --- | --- |
| `workit init` | Interactive setup wizard (hosts, config, optional project files) |
| `workit setup [--hosts=…] [--dry-run \| --yes]` | Write Workit's host permission block after showing the diff |
| `workit doctor [--json] [--fix] [--fix-lock]` | Offline installation health; repair what it can; clear a stale store lock |
| `workit upgrade [--preview \| --yes] [--hosts=…] [--cli]` | Upgrade the CLI and every host after one confirmation, then verify with doctor |
| `workit upgrade --check` / `--set-updates=prompt\|auto\|off` | Compare installed and latest versions; choose how a launch handles a new release |
| `workit launch <host> --auto-upgrade` | Upgrade, then start a host |
| `workit completion zsh\|bash\|fish\|powershell` | Print the shell completion script (setup and upgrade install it for `$SHELL`) |
| `workit dir [plans\|retros\|handoffs\|notes\|config\|state\|…]` | Print where a kind of file lives (plans, retros, handoffs and notes per clone; config, state, data, cache and runtime per user) |
| `workit gc [--dry-run]` | Compact task logs, drop unreferenced blobs and old check logs, and remove state markers past their retention ([file locations](../agents/file-locations.md#state-markers)); `--worktrees`, `--branches` and `--procs` list (`--apply` removes or stops) what finished work left; `--trash` lists the merged worktrees and branches of the last 14 days (`--purge-now` deletes them for good) and `--restore <name>` brings one back ([cleanup](cleanup.md#the-trash)) |
| `workit install --hosts=<h,…> [--preview\|--yes]` | Install or repair Workit on the named hosts only; a healthy host changes nothing |
| `workit uninstall [--hosts=<h,…> [--preview\|--yes]]` | Pick hosts (and the owned CLI install), or name them, and remove what Workit put there (keeps `~/.config/workit`) |
| `workit grant show\|set\|unset` | Workspace autonomy grants and `defaultEndpoint` |
| `workit approve <id>…` | Ask you to approve a Workit request (a YouTrack write, release notes under review) on a host with no prompt on the action; your yes is recorded once ([approvals](approvals.md)) |
| `workit config show` | The effective config here (workspace, VCS provider, target branch, role models, heavy-check resources), each value with its source |
| `workit workspace list\|add\|set\|rm\|seal` | List, add, edit or remove workspace entries without the wizard (never raises a grant); `seal` accepts the authority fields at your terminal |
| `workit models show` | The model and effort each role (decider, implementer tiers, verifier, reviewer, explore, babysit) runs on for a host, how it reaches a spawn there (`agent file`, `spawn fill` or `advisory`) and the `models.enforce` mode |
| `workit task status\|start\|note\|close\|adopt` | The current branch's task |
| `workit handoff` | Resume brief: branch, HEAD, dirty state, verdict, then `next:`, the newest step recorded with `--record --next` (its age, and why it may be outdated once the branch landed or is gone), and `gates:`, the computed command; other sessions' steps on the branch are listed below. With no recorded step, `next:` is the computed command |
| `workit catch-up [--session <id> \| --repo] [--agent] [--since <time>] [--expired] [--done <id>] [--set auto\|off]` | What happened while you were away, in at most 25 lines: needs you, done, running, trouble, next. Of this session inside a host, of the repository in a terminal; `--session` and `--repo` choose. `--agent` prints the same facts as a recap with ids, paths and commands (4 KB). `--since 8h` or `--since 2026-01-31` counts from there. `--done <id>` closes a question; a position in the list is refused, and the refusal names the ids. `--set off` keeps it from showing by itself when you are back, `--set auto` turns that on again ([catch up](concepts.md#catch-up)) |
| `workit check <name>` | Run a configured check and record observed evidence |
| `workit lock status\|reap\|cancel\|wait\|run\|heavy` | The machine-wide heavy-check lease: holders and waiters, freeing a stuck holder's slot, dropping queued checks, waiting, running a command under it, heavy patterns |
| `workit run --bg [--port <n>] [--name <n>] -- <cmd…>` | Start a dev server or `docker compose up` under the process registry: one server per repo and name, its memory charged to the heavy-check budget ([background processes](processes.md)) |
| `workit ps [--all]` | The registered background processes: id, pid, port, RSS, owner session |
| `workit sessions list [--limit <n>] [--host <host>] [--repo <dir>] [--since YYYY-MM-DD]` | Sync the per-user session index (`<state>/index.db`) from the Claude Code, Codex and OpenCode session stores, read-only and only what changed, then list the newest 20 (`--limit 0`: all): host, id, lead, updated, model, tokens, cwd. Numbers only: no title, prompt or tool input is kept ([spec](../specs/index-db.md)) |
| `workit sessions show <id\|prefix>` | Sync index.db, then print one session (a unique id prefix is enough): host, id, cwd, branch, model, start and update times, token totals, and its title, read from the host's own store at display time and never kept. An ambiguous prefix exits `invalid_input` listing the candidates |
| `workit sessions search <query> [--host <host>] [--repo <dir>] [--since YYYY-MM-DD] [--limit <n>]` | Sync index.db, then list the sessions whose id, cwd, branch or model contains the query (case-insensitive), newest first. `--host` keeps one host, `--repo` the sessions whose cwd is that directory or under it, `--since` those updated from that UTC day on (`list` takes the same filters). A host whose store cannot be read is a warning; the others still list |
| `workit sessions resume <id\|prefix> [--print]` | Resume the session in its own host from its recorded cwd: `claude --resume`, `codex resume` or `opencode --session`, run as an argv (no shell). `--print` prints the command instead. A subagent is refused naming its lead; a session whose cwd no longer exists is refused naming the directory |
| `workit sessions continue-in <id\|prefix> --host <host> [--print]` | Start a new session in `<host>` from the session's cwd, its first prompt a resume brief of at most 4 KB: the source host, id, title and transcript path, the command that resumes the original, then the cwd's `workit handoff` state (branch, dirty files, PR, next step, rulings, recent ledger). Workit never writes the other host's session format; the new session reads the source transcript when it needs detail |
| `workit sessions ask <id\|prefix> <question> [--host <host>] [--print]` | Ask a host run headless (`claude -p`, `codex exec`, `opencode run`; default the session's own host) a question about the session, from its cwd. The prompt is the question plus the resume brief (source host, id, transcript path, git and ledger state); the host reads the transcript itself with its own configured model, and the question and brief go only to that host. `--print` prints the command instead |
| `workit stats [--since YYYY-MM-DD] [--until YYYY-MM-DD]` | Sync index.db, then print a window's baseline (default: the last 7 days), each metric with its n: hand-offs per week, hook denials per 1k tool calls, refusal rate by model, tokens per merged PR (from the Workit ledgers of the repos the sessions ran in, with their coverage) and by model and role, check p50/p95, check hours by name and the share that re-ran an already-passed tree and command, plus what Workit recorded itself in workit.db (runs, refusals, hand-offs, hook denials, check CPU and RSS); `--json` is one envelope under 2 KB ([spec](../specs/stats.md)) |
| `workit stats --audit [--since YYYY-MM-DD] [--until YYYY-MM-DD]` | The weekly verdict audit of this repository: the share of the PRs the forge reports merged in the window that carry a non-author verdict the gate accepted at the merged head (fresh or carried), every miss by class (`outside_workit`, `no_verdict`, `self_only`, `head_mismatch`), lane-none PRs as exempt, the verdict kinds and the overrides used; without the forge it prints the ledger-only rate and says the denominator is unknown ([spec](../specs/stats.md#workit-stats---audit)) |
| `workit dashboard [--port <n>]` | Serve a local web view of `workit stats` and the session index on 127.0.0.1 (a free port unless `--port`) and print its token URL once; Ctrl-C stops it. Every request needs the token (in the URL or as `Authorization: Bearer <token>`), a `127.0.0.1` or `localhost` Host on that port and no other Origin, else 403; a POST also needs the `x-workit-dashboard: 1` header, else 403. `GET /api/stats[?since=&until=]` returns the `workit stats --json` envelope for that window; `GET /api/sessions[?q=&host=&limit=]` and `GET /api/session?id=<id\|prefix>` return `workit sessions list\|search\|show --json` with every string stripped of terminal escapes and HTML-escaped. `GET /api/settings` shows, and `POST /api/settings {"disabledHosts": [...], "retentionDays": <1-3650\|null>}` sets, the hosts the session index skips and how many days it keeps a session after its last update; every sync (sessions verbs, stats, the dashboard) honours both, a disabled host's rows already indexed stay, and stats then counts only what the index kept. The page ships in the package (no CDN) |
| `workit stop <id>… \| --session <s> \| --within <dir> \| --orphans \| --idle` | Stop registered processes (process group, SIGTERM then SIGKILL; docker rows stop only their containers), with a ledger row each. `--idle` is what the [idle servers](processes.md#idle-servers-and-stacks) watcher runs |
| `workit test-audit [--diff] [--mutate]` | Flag tautological tests; optional diff-scoped mutation |
| `workit deslop scan\|result` | Class the comments, suppressions and debug leftovers a branch adds, by review lane, with no agent; record one result line per PR ([review depth](review.md)). `deslop scan <paths…> \| --all [--limit <n>]` classes every line of existing files (`--all`: the repo's tracked files), ranked per file and class, skipped files counted; advisory, as the classifier was tuned on added lines |
| `workit knowledge lint` | Lint AGENTS.md budget, local links, scaffold-only and duplicated rules; register as `workit check knowledge` |
| `workit ledger decision\|ruling\|risk\|verdict\|standing\|list\|check\|verify-integrity\|finding\|void\|add` | Decisions, rulings, a branch's risk (`risk high --why "<why>"` raises its review lane), SHA-keyed verdicts, a fanout's standing orders and the hash chain; `finding` runs `workit finding`; `void` (yours, at a terminal) voids a verdict that is wrong on its face; `verdict --pr <n>` records this checkout's HEAD (or `--head`) under the PR's branch, only while that is the PR's head on the remote; the other actions only read, and move no ref |
| `workit git branch\|commit\|stage\|unstage\|push\|rebase\|merge\|hold\|trailers` | Policy-checked branch (`--carry` moves uncommitted work onto it) and commit; hunk staging; leased push with verified remote tip; rebase onto the trunk, or merge it in through the repo's hooks (`merge --continue` after a conflict); `hold` records your "not yet" so the Stop hook stops asking to push |
| `workit pr status\|create\|template\|ready\|edit\|threads\|reply\|merge` | PR state and next action; SHA-bound create; the body template; review threads; gated merge, whose squash header is the PR title (with ` (#n)` on GitHub; a GitLab project's own squash template is kept). A read the forge answers with a 5xx is retried; a create is looked up before it is sent again |
| `workit issue view\|comment\|close\|create` | Read, comment on, close or open an issue on the workspace's GitHub or GitLab tracker (writes need the `pr` grant) |
| `workit ci wait\|rerun\|logs` | Wait for CI on the PR head; rerun failed jobs once per head; print the failing jobs' log tails |
| `workit stack plan\|status\|sync\|restack\|land` | Base-branch PR stacks: plan, restack after a parent merged, land root first |
| `workit fanout plan\|brief\|check\|status\|worktree` | Register parallel slices (complete briefs, disjoint scopes); render each worker's brief with the standing orders; watch them (STUCK, PR, CI, verdict, landed); create and release slice worktrees; gate fan-in on scope, merge conflicts and landing order |
| `workit verify-delivery push\|pr\|merge\|release` | Confirm on the remote that it landed (bare, it infers which; exit 1 when not) |
| `workit release start\|finish\|publish\|notes\|package\|tag\|retag` | git-flow releases without the git-flow binary: cut, finish (merge, tag, merge back, forge release with user-facing notes) and publish per release track; `notes draft\|show\|approve` drafts the release notes, and under `releaseNotes: review` only the user approves them ([release notes](delivery.md#release-notes)); `package <name> <version>` tags, pushes and releases a monorepo package (`pkg-a@0.1.0`) on the same release commit, not Latest ([release packages](configuration.md#release-packages)); `tag v<version>` releases a tag-driven repository (GoReleaser and similar): it tags the green remote trunk and pushes the tag, and `notes edit <tag> --from-changelog` backfills a published release's notes ([tag-driven releases](release.md)); `retag <tag> <sha>\|--head` moves a published release tag that went out on the wrong commit, only on your yes at your terminal, and re-points its GitHub release ([retag](release.md#workit-release-retag-tag-sha--head)) |
| `workit youtrack note\|time\|meeting\|update\|show\|create` | Read and create YouTrack issues; comments, attachments, work time and state, one yes per write unless `writes: auto` covers the host ([YouTrack guide](youtrack.md)) |
| `workit feedback "<title>" --body-file <f\|->` | Draft a redacted report of Workit friction for the Workit tracker, with version, host, verb and exit text; suggests a duplicate, saves the draft under `workit dir retros`, and posts only with `--post` after your yes ([reporting friction](feedback.md)) |
| `workit changelog apply\|roll\|release\|merge\|driver` | Add entries under the changelog's Unreleased section; `roll` moves released ones into their version, `release <x.y.z>` cuts a version and writes its notes (local only, for release pipelines); `driver install` registers the merge driver (`merge`) that keeps both sides' entries |
| `workit <family> <action>` | Low-level task families: `task`, `finding`, `decision`, `worker` |

`workit setup` and `workit upgrade` also install tab completion for the shell in
`$SHELL` (verbs, subcommands, flags, check names, slice ids, workspaces); see
[shell completion](install.md#shell-completion).
