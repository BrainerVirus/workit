# Troubleshooting

Run `workit doctor` (or `--json`) first: each row names its check id and its repair. The table
maps common symptoms to those ids.

| Symptom | Doctor check | Fix |
| --- | --- | --- |
| Something is off after install or upgrade | `versions`, `stale_install`, `stale_pin` | `workit upgrade`; each finding names its repair |
| On Windows `workit upgrade` of 4.1.0 or older says "CLI registry version unavailable" | none | It cannot start npm there. Once: `npx -y @workit-dev/cli@latest upgrade --yes`; see [Windows, from 4.1.0 or older](install.md#on-windows-from-410-or-older) |
| Doctor says that the current directory does not match any configured workspace | `workspace_mismatch` | In a git repository: add a glob for it to `workspaces.json`, or run `workit init` in your own terminal. In a folder outside git, such as your home folder, it is only an `info` line, which still names two globs that tie |
| Hook says "workit migration pending" | none | Run `workit task status` once in that checkout; hooks never migrate |
| A command returns `busy` (exit 4) | `workspace_lock` | Another workit process holds the store or stack lock; retry. A dead holder is reclaimed automatically; `workit doctor --fix-lock` clears a stale one. For the heavy-check lease, `workit lock status` names the holder |
| `blocked` (exit 3) on push/PR/merge | `grant_endpoint`, `grant_seal`, `github_identity`, `gitlab_identity` | Read `unblock` in the output: usually a missing grant (`workit grant show`), an unsealed change (`workit workspace seal` in your own terminal) or a `gh`/`glab` login that is not the workspace account |
| `workit ci logs`, `ci wait` or `pr status` says "no log" or "log unavailable" | none | The same line says why and what to run. Workit up to 5.0.1 cannot read a log through a new `gh` (seen with 2.108): `workit upgrade` |
| Agents get permission prompts for `workit` verbs | `claude_permissions`, `codex_permissions`, `*_grant_rules` | `workit setup` in your own terminal |
| Hook answers "workit context skipped: host under load" | `hook_deadline` | Rare under normal load; see the [Claude Code guide](claude-code.md) for `WORKIT_HOOK_DEADLINE_MS` |
| A tool call is denied with "workit: host under load, this call was not judged" | `hook_deadline` (denied unjudged) | Past the hook's hard limit, a raw merge, push, forge API write, `ytrack` call, registry write or confined subagent write is denied unjudged. Retry once; if it repeats, lower the load or run the workit verb (`workit pr merge`) |
| "git did not answer in time", from a command or on a refused push | `git_answers` | A local git call was stopped at its limit, so Workit knows nothing about the repository: the computer or the disk may be busy, or a `git` hangs. Run `git status`; once it answers, run the same thing again |
| A partly staged file shows only its staged hunks after a `workit git commit` was killed | `unstaged_backups` | The rest is kept under the git dir's `workit/unstaged-*`: `workit gc --unstaged` lists it, `--apply` puts back each file nobody edited since; an edited file is never overwritten, so copy it back from the folder by hand |
| `fanout worktree create` or `release` was killed, or failed part way | none | Run the same command again; see [A slice worktree was left half made or half removed](#a-slice-worktree-was-left-half-made-or-half-removed) |
| Store grows large | none | `workit gc --dry-run`, then `workit gc` |
| `recovery` copies from 2.x reported | none | `workit gc --prune-recovery --yes` |
| The CLI and the host plugins are on different versions | `version_mix` | `workit upgrade`; see [Parts on different versions](#parts-on-different-versions) |
| A hook prints `[workit] <host> hook unavailable` | `hook_node`, `hook_runs` | The hook failed open: see [Workit hooks are off](#workit-hooks-are-off) (a Node 24+ for the hooks, or `workit upgrade` and a host restart) |
| Claude Code plugin missing or not loaded | `claude_plugin`, `claude_session_plugin` | `workit upgrade` and restart Claude Code; a local pin needs Bun |
| Codex hooks do not run | `codex_hooks` | Trust them with `/hooks` in Codex |
| Codex verifier or reviewer agents missing | `codex_agents` | `workit upgrade`, then a new Codex session |
| A host row in `workit upgrade` reads `FAILED` | none | The row names the command, its exit code and its last output lines; see [A host step failed during upgrade](#a-host-step-failed-during-upgrade) |
| OpenCode fails `opencode_version` | `opencode_version` | Upgrade OpenCode to 2.0.18+ |
| An agent could edit a Workit-guarded file (`workspaces.json` and its seal, approvals, issued sessions) | `native_deny` | `workit setup` in your own terminal writes each host's own deny rules (Claude Code, OpenCode) |
| A heavy check waits with no holder named, or names "memory pressure" | `pressure_gate`, `heavy_scope` | The machine is over its pressure line; `workit lock status` shows the budget. A failing `heavy_scope` names the systemd `Delegate` fix. See [checks](checks.md) |
| `youtrack.writes: auto` posts to any YouTrack | `youtrack_writes` | Name the allowed hosts in `youtrack.autoHosts` ([YouTrack guide](youtrack.md)) |
| `npx @workit-dev/cli init` ends with `unknown option`, or installs an old version | none | npx takes a copy it finds before it looks for a newer one: `npx @workit-dev/cli@latest init` |
| OpenCode Desktop asks to enable the plugin "Workit" | none | It is the panel that shows what needs you; see [why it asks, and when again](#opencode-desktop-asks-to-enable-workit) |
| The panel or the band with the catch-up is not there | none | Often there is nothing to show; see [The panel or the band is not there](#the-panel-or-the-band-is-not-there) |
| `workit requests` stays empty | `requests` | The row says why: off, no small model for your provider, a limit, a bound, or a Claude Code that does not load the mod ([what you asked for](concepts.md#what-you-asked-for)) |
| A `.workit` folder appeared outside a repository | `stray_workit` | Any Workit command there moves it into the state dir once; see [A `.workit` folder outside a repository](#a-workit-folder-outside-a-repository) |
| Agents do not know ytrack's commands | `ytrack_skill` | The fix doctor names: `ytrack skill install`, `ytrack skill sync` or `ytrack upgrade` (ytrack 0.6.0+ keeps its own skill) |

## "Workit hooks are off"

Claude Code and Codex start Workit's hooks with the `node` the repo
resolves. When a hook cannot run (a Node below 24 with no Node 24+ to re-run
on, a bundle that throws on import, a missing runtime, a crash), it never
blocks the host: it answers as if Workit were not installed. It does not stay
quiet either:

| Host        | What you and the agent see                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------- |
| Claude Code | A `systemMessage` warning and agent context on `SessionStart`, every `UserPromptSubmit` and `SubagentStart`   |
| Codex       | The same `systemMessage` and `additionalContext` on `SessionStart`, `UserPromptSubmit` and `SubagentStart`    |

Every event also writes one `[workit] <host> hook unavailable: <cause>` line on
stderr and counts a failure row in `<state dir>/hook-runs/<host>__<event>__failed.json`.

While the hooks are off there is no branch policy, no task context and no
verifier or reviewer session: a verdict recorded by a subagent fails with
`no_session`. To fix it:

```bash
workit doctor   # run it in the repo the host works in
```

- `hook_node` runs each installed hook launcher once, with the `node` this
  directory resolves, and fails when one does not answer. Its detail names the
  launcher and the cause.
- `hook_runs` warns when a host's newest hook record is a failure.

For `needs Node >=24, found 22.x`, install Node 24 (`fnm install 24`,
`nvm install 24`) or run `workit setup` from a Node 24 shell so Workit records
it; `WORKIT_NODE=/path/to/node24` also works. For a bundle that cannot load,
run `workit upgrade` and restart the host. Then run `workit doctor` again and
spawn a fresh verifier or reviewer.

OpenCode loads Workit in-process as a plugin. A load error
there is the host's own plugin error; `workit doctor` checks it with
`opencode_version`.

## A host step failed during upgrade

A `FAILED` row in the `workit upgrade` result names the command that failed,
how it ended (`exit <code>` or `timed out`) and the last lines it printed on
stderr and stdout, with tokens and passwords redacted. The `fix:` line under
it is the one command to rerun that host, such as `workit upgrade --hosts=codex`.

`codex plugin marketplace upgrade workit` fetches the marketplace with git and
can fail for a moment. The upgrade retries it once after a two-second pause
before the row fails. When a host step still fails, the steps that need it
(`codex plugin add workit@workit` after the marketplace) are listed under the
row as skipped. The steps that do not need it still run: Workit installs the
Codex role agents from the newest cached plugin, and the row says whether that
worked or why it was skipped.

An install under Workit's earlier Codex marketplace name is moved in steps, and
the old plugin is removed last. If the move stops half way, Codex keeps running
the old plugin: run `workit upgrade --hosts=codex` again and it goes on.

## An uninstall stopped half way

`workit uninstall` replaces each host config file whole, so a stopped run leaves
the old file or the new one. Run it again to finish. A file that another program
changed at the same moment is left alone and its row says so.

For Codex and Claude Code, Workit runs the host's own commands first. When one
fails, the later steps of that host do not run and `workit uninstall` exits 1.
Codex's row says what is still there and the commands that remove it. If `codex`
is not on PATH, nothing of Codex changes: put it on PATH and run the uninstall
again.

The file as it was before each edit is in
`~/.local/state/workit/upgrades/<time>-uninstall/`; the row names the copy.
These copies can hold secrets. `workit gc` removes old ones past
[a limit](cleanup.md#config-backups-of-upgrade-and-uninstall) and always keeps
the newest; delete a folder by hand to have its copies gone sooner.

## Parts on different versions

`workit doctor` warns with `version_mix` and names each part when the CLI and the host plugins
are not on one version. Run `workit upgrade`: it takes every part to the newest version that
all of them have on npm. If it says that a version is still being published, nothing changes;
run it again some minutes later ([one version for all parts](install.md#one-version-for-all-parts)).

When the new CLI is installed and PATH still runs an older copy, the finding's fix is the
command that removes that copy: another upgrade would not change it. A plugin that is older
because its package has no newer version is no mix.

## OpenCode stays one Workit version behind

`workit doctor` reports `stale_install` when OpenCode's Workit plugin is older
than the version on npm. Run `workit upgrade`: it waits for OpenCode to load
its plugins, then updates the plugin.

A version can reach npm while an upgrade runs. The OpenCode row then says that it
appeared after the run chose its version, or read the registry. Run
`workit upgrade` again.

To update by hand, run `opencode plugin update @workit-dev/opencode` from your
home directory. OpenCode loads plugins separately for each directory, in the
background. In a directory it has not used before, the first call can answer
`Plugin is not configured`. Run the same command a second time.

## OpenCode Desktop asks to enable "Workit"

Workit brings a small part that draws in the app's window: the
[panel](hosts.md#the-catch-up-panel-in-opencode-desktop) above the message box. OpenCode
runs such a part only when you allow it, so it asks at its start. "Enable" shows the panel.
"Not now" leaves one line in the conversation, and the app asks again at its next start.

It asks once more after an update that changed the panel's files. The one capability in the
question, "Call server plugin RPC methods", lets the panel ask Workit's own part in OpenCode's
server what is open now, and save your click on "Still open", "Done" or "Later". To say no for good, switch it off in **Settings > Extensions >
Plugins**; the rest of Workit stays on.

## The panel or the band is not there

Ask for it first: `/workit-catch-up` in OpenCode Desktop and in Claude Code 2.1.326 or newer,
`workit catch-up` in any terminal. When that has something to show and nothing came by itself:

- **You were not away long enough.** It shows by itself at your first message after 30 minutes,
  and only when something happened ([when](concepts.md#catch-up)).
- **It is turned off.** `workit catch-up --set auto` turns it on again.
- **OpenCode Desktop:** the panel is not enabled, or it is an app older than the part needs.
  Look in **Settings > Extensions > Plugins**. After an update of Workit, start the app again.
  Without anything to show there is no bar, also no small one. In 4.2.0 the panel stood still
  while subagents ran: update Workit. After going back to 4.2.0 its panel stays empty, since it
  cannot read what the newer one kept in the app. Start the app again; in a session where you
  answered from the newer panel its buttons can still fail, so update Workit again.
- **"Workit could not save that"** in OpenCode Desktop: the item changed since the panel was drawn, so nothing
  was written. The panel shows the newest by then; press again if the button is still there.
- **OpenCode in a terminal, and Codex** have no panel: the text is in the conversation.
- **Claude Code** needs 2.1.326 or newer, and a restart after an update of Workit. `[-]` or
  Ctrl+X Ctrl+A is Claude Code's own switch, which hides what every plugin shows there.
  `/clear` takes the band away.

## A `.workit` folder outside a repository

Outside a git repository Workit keeps a folder's ledger, tasks, plans, retros,
handoffs and notes in its state dir, `<state>/folders/<folder>-<hash>`
(`workit dir notes` prints a path there), never in the folder. Older Workit
wrote them into `<folder>/.workit`, so a multi-repo parent, a home folder or a
synced folder could collect one.

The first Workit command in that folder moves it and prints one line:

```text
workit: moved /work/.workit to ~/.local/state/workit/folders/work-1a2b3c4d5e6f (outside a git repository Workit keeps its state there)
```

`checks.json` and `risk-paths` stay where they are. When the state dir already
holds an entry by the same name, Workit keeps both and leaves
`.workit/MOVED-TO-STATE.txt` with the `cp -Rn` command that merges the rest; delete
the old copies once merged.

`workit doctor` reports such a folder in the current directory or any parent
as `stray_workit`, with the command that moves it (`workit --cwd <folder> dir
notes`). The [file locations](../agents/file-locations.md#a-workit-outside-git)
reference has the details.

## A slice worktree was left half made or half removed

`workit fanout worktree create` and `release` can be killed at any step (a
shell's time limit during the dependency install is the usual one). Run either
command again:

- After a killed `create`, `create` finishes the same worktree and installs its
  dependencies from the start, and `release` removes it. When its files were
  deleted meanwhile, `create` makes it again.
- After a `release` that failed or was killed, `release` goes on where it
  stopped (with `--force` again, if it had that), and `create` finishes the
  release before it makes the worktree again. When the message names a file or
  directory that cannot be deleted, close what has it open or fix its
  permissions first.
- Until then `git worktree list --verbose` shows the worktree as locked, with
  the reason `workit-creating` or `workit-releasing`, so no cleanup takes it.
- `busy` (exit 4) with "another workit command is at work on slice" means the
  other command is still running: let it finish. The lock of a killed command
  is taken over at once, or after 30 seconds when it was killed while it took
  the lock.

Workit never deletes work it cannot tell from its own, so it refuses, changes
nothing and names the way out when:

| What it finds | Way out |
| --- | --- |
| Files someone wrote in the half-made worktree | Commit them, or `release --force` to drop them |
| Commits made there | `release` when they are on the slice's branch, which is kept; else `git -C <worktree> branch <name>` first |
| Something else at the path (a clone, another worktree, a directory) | Move it away, then run the command again |
| The worktree is gone, but git's record of it has staged changes or a commit no branch holds | `git worktree repair <where it is now>` when it was moved with `mv` |

A worktree left half made by a Workit version before this one has no record to
go on from: remove it with `git worktree remove <path>` once you know what it
holds.
