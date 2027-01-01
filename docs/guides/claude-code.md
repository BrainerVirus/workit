# Claude Code

Workit ships as a native Claude Code plugin: hooks, the skills
(`/workit:<name>`), [agents](#agents), and `workit` on the Bash tool's `PATH`.

`/mcp` lists one server, `plugin:workit:workit`. It draws the
[catch-up card in T3 Code](hosts.md#t3-code) and nothing else. In every other app it has
no tools and adds nothing to what Claude reads; it waits as a small idle process until
the session ends. You can turn it off in `/mcp`; then the catch-up comes as a
notice with your next message. Workit's other tools are not registered: Claude has a shell, and tool schemas
cost context. To opt in anyway, add `workit-mcp` to your own Claude settings.

## Install

**Published.** The repository root is a Claude Code marketplace
(`.claude-plugin/marketplace.json`) whose entry installs the
`@workit-dev/claude-code` npm package. Node.js 24+ is required, or on Linux and macOS Workit's
[compiled program](install.md#the-compiled-program). If the `node` on `PATH` is older (a repo pinned by
fnm, nvm or volta), the hooks and the `workit` shim look for a Node 24+
([which Node runs Workit](install.md#which-node-runs-workit)). With neither found the hooks are off
(SessionStart says so once; on Linux and macOS, where Workit itself is installed, a tool call is refused instead) and verdicts fail with `no_session`; `workit doctor`
row `hook_node` names the cause. Fix it by installing Node 24 or running
`workit setup` from a Node 24 shell.

```bash
claude plugin marketplace add BrainerVirus/workit
claude plugin install workit@workit
```

`workit init` can do this for you. Update with `workit upgrade` (native
fallback: `claude plugin marketplace update workit && claude plugin update
workit@workit`), then restart Claude Code ([updates](hosts.md#claude-code)).
`workit doctor` warns (`claude_plugin`) when a newer version is published. `workit uninstall` runs the native
`claude plugin uninstall` for each install that applies where you run it.

**Permissions.** A plugin cannot ship permission rules, and in auto mode the
classifier cannot see Workit's grants or verdicts, so it may deny `workit pr
merge` as "Merge Without Review". Run `workit setup --hosts=claude-code` in
your own terminal (from a Claude Code session, `--yes` asks you
[in a window](grants.md#when-a-window-asks-you)): after
showing the diff it adds enumerated `Bash(workit <verb> *)` allows, `ask`
rules for `--unverified` and `--overwrite-unintegrated` (the Workit hook also
asks for them however they are quoted), for `workit release notes
approve` and `install`, and for `workit feedback`, `deny`
rules for the files only Workit or you may write (issued sessions, approvals,
`workspaces.json` and its seal), one `autoMode.environment` and one
`autoMode.allow` line describing Workit's
gates, and `env.CLAUDE_CODE_SHELL` (bash) when your shell is zsh. See
[the hosts guide](hosts.md#host-permissions-workit-setup).

**Local pin to a checkout.** Hooks and `bin/workit` run the TypeScript sources
with Bun, so edits apply without rebuilding. Only the skills are generated:

```bash
bun install
bun packages/workit-claude-code/scripts/build.ts --skills-only
claude --plugin-dir "$PWD/packages/workit-claude-code"          # one session
export CLAUDE_CODE_PLUGIN_DIRS="$HOME/path/to/workit/packages/workit-claude-code"   # every session
```

Disable the marketplace copy while pinned (`claude plugin disable
workit@workit`) so both do not load. `WORKIT_CLAUDE_RUNTIME=source|dist`
forces one runtime; `WORKIT_SHIM_TRACE=1 workit …` prints which entry ran.

## What it registers

| Event | Behavior |
| --- | --- |
| `SessionStart` (startup, resume, clear, compact, fork) | Injects the Workit contract and the branch's task context; exports `WORKIT_HOST` and `WORKIT_SESSION_ID` to the session shell |
| `UserPromptSubmit` | Re-injects task context only when it changed; at your first message after an absence, shows the [catch-up](#the-catch-up-above-the-prompt) |
| `PreToolUse` on `Bash`/`PowerShell` and `Edit`/`Write`/`MultiEdit`/`NotebookEdit` | Advises on branch names off the policy; denies a write to Workit's own guarded files ([hosts](hosts.md)), and in a Workit workspace raw gate bypasses (`gh pr merge`, `glab mr merge`, a push onto a protected branch), with `permissionDecision: "deny"` and the unblock. Routine raw `git commit`/`git push`/`gh pr create\|edit\|ready` get an `additionalContext` nudge toward the workit verb ([hosts](hosts.md)). Notes which subagent made each `workit …` call, so the CLI records that subagent's id on its check runs and a verifier's verdict is held to its own runs, never the lead's (the command runs unchanged). Only a run the hook noted counts toward a verdict: a `workit check` inside `bash -c`, a script or a package script is bound to no agent, and the CLI says so and names the plain `workit check <name>` to rerun. Rewrites a raw heavy command (a test suite, a build) to `workit check --heavy -- <cmd>` and a raw dev server to `workit run --bg -- <cmd>` ([verification](verification.md#heavy-commands-and-the-lease)). Never answers `allow`, so your permission prompts stay in charge. Plain shell commands, and edits in a checkout without Workit tasks, are answered before the runtime loads; so is a PostToolUse whose command has no `commit` |
| `PostToolUse` on `Bash`/`PowerShell` | Records a raw `git commit` that moved HEAD (noted by PreToolUse) as the session's `commit.recorded` ledger row, so its own verdict is not independent |
| `PreToolUse` on `Agent`/`Task` | The spawn gate: a `workit:implementer` prompt must name a Workit-made worktree (its path, a `WORKTREE:` line, or a brief file holding one), else it is denied in two lines ending in `Retry as: workit fanout worktree create <slice>`. Strips `isolation` from every spawn (under auto mode, denies it with the same arguments minus `isolation`). Fills a role's configured model or effort on a spawn that names none |
| `PreToolUse` on `Skill` | Records each loaded skill as a `skill.loaded` ledger row |
| `PreToolUse`, `PostToolUse` on `AskUserQuestion` | Keeps what the agent asks you, so that the [catch-up](concepts.md#what-waits-for-you) has it until you answer; while you are [away](concepts.md#i-am-away) the question is parked instead of asked |
| `PreCompact`, `PostCompact` | Asks the summary for the few lines worth keeping and saves the new ones ([concepts](concepts.md#what-a-compaction-keeps)); `SessionStart` with `source: "compact"` then restores the context and adds the recap |
| `Stop` | Continues the main agent once when the ledger or git proves a delivery obligation unmet ([stop control](hosts.md)) |
| `SessionEnd` | When the session really ends (not `clear` or `resume`), stops the processes and automation browsers it started, detached so Claude Code is not delayed; `SessionStart` also stops leftovers whose session is gone, at most once every 10 minutes ([processes](processes.md)) |
| `SubagentStop` | Scans the finished subagent for a usage-limit stop |
| `StopFailure` | When an API error ends a subagent: marks a usage limit, else keeps its title and the reason, so that the catch-up shows it until it is started again |
| `SubagentStart` | Opens with the worker orders every Workit worker shares (the same block that opens `workit fanout brief`) for the `implementer`, `verifier` and `reviewer`; tells the `implementer` it works only in the worktree its lead made with `workit fanout worktree create`, through `workit <verb> --cwd <worktree> …`; tells other subagents they are read-only |

Under auto mode, which refuses a call whose input a hook changed, Workit
rewrites nothing: `cd <dir> && workit …`, a heavy command, a raw dev server
and `npx @workit-dev/cli …` are denied with the exact call to send instead
(`Retry as: workit <verb> --cwd <dir> …`, `workit check --heavy -- <cmd>`,
`workit run --bg -- <cmd>`, `workit …`). Outside auto mode they are
rewritten as before.

Hooks fail open: if the runtime cannot start (no Bun for a pin, missing
`dist/`), the hook answers nothing, prints one
`[workit] Claude Code hook unavailable: …` line, and Claude runs as if Workit
were not installed.

Hooks also answer before Claude Code's timeout. Prompt, tool and subagent hooks
get 15 seconds, and `SessionStart` and `Stop` get 20. Normally a hook takes
well under a second. On an overloaded machine it can take several seconds, and
Claude Code discards the output of a hook it times out. So each hook has its own
deadline, counted from the start of its process: 8 seconds, or 16 for
`SessionStart` and `Stop`. A hook past that
deadline answers `workit context skipped: host under load` instead of its usual
context, and that turn gets no gates or nudges. A tool call is still judged
until a 12 second hard limit. Past it, a call only the hook gates (a raw
`gh pr merge`, `glab mr merge` or `git push`, a `gh api` or `glab api` write,
`ytrack`, a write naming a Workit registry, or a confined subagent's write) is
denied with `workit: host under load, this call was not judged. Retry once…`;
retry it once, and if it repeats, run the workit verb (`workit pr merge`).
Every other call goes through. `workit doctor` counts these skips and denies
over the last day in its `hook_deadline` row. To change the deadline and the
hard limit together, set `WORKIT_HOOK_DEADLINE_MS`.

## The catch-up above the prompt

When the [catch-up](concepts.md#catch-up) comes by itself, after four hours, on a new day or after you said
that you leave, it stands above the message box: what needs you first, then what goes on and what is new. It needs Claude Code
2.1.326 or newer; an older one, and a band you collapsed, show all of it in the conversation instead.

```text
You were away 1 h 40 min. The agent worked the whole time.  [ Make small ]
Needs you 2
  ○ Which color should the button have? · blue, as in the header
  ○ Publish 2.4.0 tonight? · yes
What’s new 1
  ✓ The last day counts
```

- **Small.** Click "Make small", or just write your next message: one row with the counts stays. "Open" makes it
  big again. Without a mouse: Ctrl+X, Tab, then Enter.
- **All of it.** "Show all" or `/wk-catch-up` opens a pane with everything as of now, with links to the pull
  requests and releases that Workit recorded. It costs no model turn; Escape closes it.
- **It keeps up.** After each turn what was answered goes and what is new comes.
- **Get rid of it.** The row goes by itself when nothing is left, and with `/clear`. `workit catch-up --set off` turns
  the catch-up off: a row that is there goes at the end of the next turn, and none comes back until `--set auto`;
  `/wk-catch-up` still works. `[-]` or Ctrl+X Ctrl+A is Claude Code's own switch: it hides what every plugin shows there.
- **From your phone.** A message through Remote Control gets the whole text in the conversation.

It is built for the Desktop app and VS Code too, and tested there only with Claude Code's test kit; in VS Code the
buttons have no keys.

## Sessions pane

The plugin also ships a mod (`hooks/register.tsx`, listed under `modules` in
`hooks/hooks.json`). It adds the `/wk-sessions` command (up to 5.0.1 `/workit-sessions`, which still works, as `/workit-catch-up` does), which opens a
**Workit sessions** pane beside the chat: one line per session from
`workit sessions list --json` (host, id, branch, model, last activity, tool
calls), newest first, subagents indented. The pane runs the plugin's own
`bin/workit` when you open it and when you press **Refresh**; it never polls.
If the CLI fails, the pane shows its error. Checked on Claude Code 2.1.340
(`claude plugin validate`, `claude plugin test`).

## Agents

| Agent | Role |
| --- | --- |
| `verifier` | Read-only, `sonnet`. Runs the brief's checks through `workit check` and records a `workit ledger verdict` under its own session |
| `reviewer` | Read-only, `opus`. Reviews intent fidelity, standards, test quality and blast radius; records a review verdict |
| `implementer` | `sonnet`. No `isolation` (Claude Code's refused every wrapped git). Edits and commits only in the worktree the lead made with `workit fanout worktree create <slice>`, running `workit git\|check --cwd <worktree> …` one verb per call; the `PreToolUse` hook denies its edits and mutating git commands outside that worktree |
| `decider` | Read-only, `fable` with effort `high`. Settles a stuck call (a failed fix round and recheck) with options, a pick by reversibility and the exact change list |
| `babysitter` | `haiku`. Drives one pushed PR to its endpoint in the worktree its prompt names (workit-ship's babysit loop) |

The SubagentStart hook gives each verifier/reviewer its own session id, so the
ledger never accepts the author's verdict on its own work.

Each agent file carries its role's model and effort, so spawn it by name with
no `model`; a model you name on the spawn wins. A role you configured to
another model in `models.roles` is filled on a spawn that names none (under
auto mode the spawn runs as written and the lead gets a note). No spawn is
denied over model or effort.
`workit models show` prints how each host applies each role
([configuration](configuration.md)).
