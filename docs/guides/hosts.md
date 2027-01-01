# Hosts: OpenCode, Codex and Antigravity

All hosts share one core and the same skills. Each adapter maps the
contract onto what the host can actually observe; where a host cannot attest
something, Workit labels it `agent_guided` instead of pretending. Claude Code
has [its own guide](claude-code.md). Cursor and Pi are no longer supported
(Workit 3): `workit upgrade` removes an existing install of either, and
`workit uninstall --hosts=cursor|pi` still works on a leftover ([migration](migration.md)).

Every `workit_<family>` tool (MCP, OpenCode) takes one flat object:
`action` plus primitive or string-list fields (for example `workit_task`
`{action:"start", objective:"…", paths:["src"]}`). Omit `taskId` and
revisions; nested payloads from older versions still work.

**Guarded files.** On every host the hook denies an agent's write to your grants
(`workspaces.json` and its seal), your approvals, the sessions Workit issued and
the ledger, by an edit or by a shell command it can read.

**Raw git and forge commands.** Workit's delivery rules (merge grant and
verdict gate, protected branches, the session trailer) live in its own verbs,
so every host's shell hook steers raw commands toward them. Inside a Workit
workspace (a repository with a Workit store, or one `workspaces.json` matches):

- `gh pr merge`, `glab mr merge`, and `git push` onto a protected branch or
  the default target (`git push origin HEAD:main`, `--force` or not, a bare
  `git push` while on `main`, `--delete main`) are denied with the command to
  run instead: `workit pr merge`, `workit git push [--force-with-lease]`.
- `git commit`, a feature-branch `git push`, `gh pr create|edit|ready` and
  `glab mr create|update` run, with a one-line nudge naming the workit verb
  (none on Antigravity, which shows the model nothing beside a call).
  Each kind of nudge (commit, amend, push, force push, PR create, PR edit)
  shows once per session; a command that also runs a workit verb (`gh pr view
  4 && workit pr merge --pr 4`) gets none. Denies are not throttled.
  Read-only git (`status`, `log`, `diff`, `fetch`) gets nothing.
- A raw `git commit` (or `--amend`) is recorded as the session's
  `commit.recorded` ledger row, so that session's own verdict is never
  accepted as independent. The pre-tool hook notes HEAD; only a commit that
  moved HEAD, was made after the note and is not claimed by another session
  (a ledger row or `Workit-Session` trailer) is recorded, so a failed commit
  never records someone else's HEAD.
- A new branch name off the policy, and a chain with heavy work, run with a
  line of advice, once per session for the same line.
- A commit on a protected branch and one that skips the repository's git hooks
  are denied only in a real checkout, not in a throwaway repository under a temp
  directory or Workit's state folder. A push that skips the hooks and a write of
  the hooks path (`core.hooksPath`) are denied in a throwaway repository too. A
  command that names another repository or
  configuration for git (`GIT_DIR`, `git config --file`) is judged as in a real one.
- `--help`, `git push --dry-run` and a push to a remote other than the one
  workit pushes to (a fork) are never denied.
- A Workit verb whose exit code is its answer (`workit ci wait`, `check`,
  `pr merge`, `release …`, `verify-delivery`) may be piped into `tail` or
  `head`: when it fails or is refused, its last line, on stderr, names the
  verb and the exit code (`workit: error: check did not pass (failed, exit
  1)`), so the filter on stdout cannot hide it. No hook denies the pipe.

Commands are parsed as text (chains, `cd x &&`, `( … )` subshells,
`pushd`/`popd`, `git -C`, env prefixes, `bash -c '…'`, and PowerShell quoting
for Claude Code's PowerShell tool); a directory that cannot be known (`cd -`,
`cd $X`) gets no decision. A command nobody can read is denied only when its
words name something no other check holds, such as a push or a merge. Git is spawned only to read a new commit and, before
a deny, the push remote. The hooks fail open
and never grant permission: host allow/deny rules stay authoritative. The one
exception is OpenCode's `ask` for Workit's own delivery verbs (below).

## Host permissions (`workit setup`)

Plugins cannot ship permission rules, so without help every host asks (or, in
Claude Code's auto mode, a classifier judges) each `workit pr merge` or
`workit git push` even though Workit's grants and non-author verdicts already
gate them. `workit setup` writes a Workit-owned block into each host's own
config after one consent:

```bash
workit setup --dry-run                 # show the diff, write nothing
workit setup --hosts=claude-code       # show the diff, ask, write
workit setup --hosts=codex,opencode --yes
```

It allows only the delivery and state verbs `git`, `pr`, `ci`, `stack`,
`release`, `task`, `ledger`, `finding`, `decision`, `worker`,
`verify-delivery`, `doctor`, `help`, `ps`, `stop`, `away` and
`workit --version`, plus `workit check test|lint|typecheck|build|format|docs`
and `workit lock status|wait`. Never any other `check` or `lock run` (they
run any command), `grant` (authority), `fanout`,
`test-audit`, `gc`, `init`, `upgrade`, `install` or `uninstall`. It refuses inside an
agent session (`CLAUDECODE`, `WORKIT_SESSION_ID`, `CODEX_THREAD_ID`,
`OPENCODE_SESSION_ID` or `ANTIGRAVITY_CONVERSATION_ID` set) and prints the
command to run yourself. `workit uninstall` removes the entries it added
(recorded in Workit's state dir, and only entries shaped like Workit's own:
`Bash(workit …)`, `Shell(workit …)`, its two `autoMode` lines, the
`CLAUDE_CODE_SHELL` bash path it set, the Codex rules file, the deny rules
below).
`workit upgrade` adds only the entries new in this Workit
version to a block it already wrote, never one you removed, and prints the
diff in the preview and again when it applies. `workit doctor` has a
`claude_permissions` and `codex_permissions` row, and
`claude_grant_rules` and `codex_grant_rules` warn when
the host rules do not cover the verbs the workspace's grants allow.

Claude Code's auto mode also gets one `autoMode.allow` line for its
classifier. It says the user's standing grants authorize `workit git push` (of
a branch the session created or the workspace allows; `--force-with-lease`
only on the session's own branch), `workit pr create`, `workit pr edit|ready`
on the session's own PR, `workit pr merge|reply|resolve`, `workit release`,
and `workit issue create|comment` with no `--repo` or a `--repo` under the
owner in the session repo's origin URL, so an unattended session is not
stopped for what you already granted. It names only workit calls, never raw
`git` or `gh`. The CLI still checks every grant itself, but the branch, own-PR
and owner scopes are guidance for the classifier, not CLI checks: an issue
`--repo` under another owner is named as an External System Write. It does not
cover `workit pr edit` or `workit pr ready` with `--pr` on another author's PR,
`workit release notes approve`, `workit grant set|raise`, `workit ledger void`,
`workit approve`, `workit setup`, `workit uninstall`, `workit install`,
`workit workspace seal`, `--unverified`, `--admin` or any bypass flag. Setup
and `workit upgrade` replace a line an older Workit wrote (the diff shows it);
if you edited Workit's line, setup leaves it as is and prints one note: delete
it and run `workit setup --hosts=claude-code` for the current text. The other
hosts have no auto-mode classifier, so their allow rules alone decide.

The same block carries deny rules for the files only Workit or you may write:
`<state dir>/issued*` and `<state dir>/approvals/` (the sessions Workit issued
and your approvals) and `workspaces.json` with its `workspaces.json.seal` in
your config dir (your grants). Workit's hooks already deny an agent's write
there; these host rules still hold when a hook fails to load. They name the
directories your setup resolved (each as written and, when a link leads
elsewhere, also the real path), so a moved state dir gets new rules on the
next `workit setup` or `workit upgrade`, which drops the old ones Workit wrote.
`workit uninstall` removes exactly them. When the state dir is reached through
a symbolic link, setup writes nothing (Workit never writes its record of these
entries through a link) and tells you to point `WORKIT_STATE_DIR` at the real
path. `workit doctor` reports them in its `native_deny` row per host (present,
missing, stale, or a file setup cannot merge into, with the edit to make by
hand) with the host's sandbox
setting: Claude Code's `sandbox.enabled` (with it on, the deny rules also stop
shell commands), Codex's `sandbox_mode` (Codex has no
path deny rule: the row warns when its sandbox is `danger-full-access` or a
`writable_roots` entry holds one of those files).

`workit uninstall --hosts=<h,…>` removes Workit from the named hosts only: the
plugin files and registrations, the MCP entry, the permission block above and
the ytrack skill Workit installed. `--preview` prints each file, config key
(`- mcpServers.workit`, `- permissions.allow[] "Shell(workit git)"`) and host
command (`claude plugin uninstall …`, `codex plugin remove …`) and changes
nothing; `--yes` applies it.
A JSON file of yours is rewritten with only Workit's keys removed, in its own
indent and line endings (an object written on one line inside it comes back one
entry per line), and its row says `edited`; `removed` means the file, plugin or
marketplace is gone. Every host's files are then as they were before the
install, apart from these:

- An `opencode.json` or `settings.json` that Workit's install made stays as
  `{}`, and an empty `plugins` list you had in `opencode.json` goes.
- Codex keeps its trust record of the Workit hooks you reviewed
  (`[hooks.state."workit@workit:…"]` in `config.toml`) and empty folders.
- Claude Code keeps empty `enabledPlugins` and `extraKnownMarketplaces` objects
  in its `settings.json` and its own cached copy of the plugin.

In Codex's `workit.rules` only Workit's rules go: a rule you added or changed
stays, in a file that then holds nothing else. A file with no rule as this
Workit version writes it is kept and named.
A host whose file cannot be read, or whose `claude` or `codex` command is needed
and not on PATH, is left untouched and the preview lists that row alone, as apply
reports it. For Codex the row says what is still there and the commands that
remove it.
In an agent session `--hosts=<h,…> --yes` asks you [in a window](grants.md#when-a-window-asks-you),
and the CLI refuses the picker. With no flags it opens the interactive picker.

`workit install --hosts=<h,…>` is its counterpart: it installs or repairs the
named hosts only, with each host's native mechanism (Claude Code's and Codex's
marketplace commands, OpenCode's `plugins` entry, Antigravity's plugin folder). `--preview`
prints each file, config key, host command and note and changes nothing;
`--yes` applies it. A healthy host plans nothing, a host whose CLI is not on
PATH shows a `blocked` row, and the Workit config is never written. Like
`uninstall`, it is yours to run in your own terminal.

| Host | What `workit setup` writes |
| --- | --- |
| Claude Code | In `$CLAUDE_CONFIG_DIR/settings.json` (else `~/.claude/settings.json`; managed settings are never written): `permissions.allow` `Bash(workit <verb> *)` per verb, `Bash(workit check <test|lint|typecheck|build|format|docs> *)`, `Bash(workit lock status *)`, `Bash(workit lock wait *)`, `Bash(workit --version)` and the calls that ask you [in a window](grants.md#when-a-window-asks-you): `Bash(workit <call> *)` for `grant set`, `grant unset`, `workspace seal`, `setup` and `uninstall`; `permissions.ask` `Bash(workit pr merge *--unverified*)`, `Bash(workit stack land *--unverified*)`, `Bash(workit git push *--overwrite-unintegrated*)` and `Bash(workit <call>*)` for `release notes approve`, `grant raise` and `install`, and `Bash(workit feedback*)` as a second layer: each is anchored at its verb, so a call that only mentions one in its text (a verdict's `--how`, a changelog entry) is not asked, and a refresh removes the older `Bash(workit * …)` rules Workit wrote, never yours (a text pattern: quoting can slip past it). The first layer is the Workit hook: it reads the words of each `workit` call and answers `ask`, never `allow`, when one carries a bypass flag before `--`, so `"--unverified"` or `--unverif''ied` still reaches you (a word with a `$VAR`, glob or `$(…)` is not read, so it never asks: the merge grant and `--reason` stay the gate). With the hooks off (Node below 24) only the anchored rules stand, and they miss a global option placed between the verb and its subcommand: `workit pr --cwd X merge --unverified` matches the `workit pr *` allow, so the merge grant and `--reason` are its only gate; one `autoMode.environment` and one `autoMode.allow` line next to `"$defaults"` and your own; `env.CLAUDE_CODE_SHELL` set to bash when your shell is zsh and nothing is set (`--no-shell` skips it); `permissions.deny` `Edit(//<state dir>/issued*)`, `Edit(//<state dir>/issued*/**)`, `Edit(//<state dir>/approvals)`, `Edit(//<state dir>/approvals/**)`, `Edit(//<config dir>/workspaces.json)` and `Edit(//<config dir>/workspaces.json.seal)` (an `Edit` rule also covers `Write` and `NotebookEdit`) |
| Codex | `~/.codex/rules/workit.rules` (or under `$CODEX_HOME`), a file Workit owns: one `prefix_rule(pattern=["workit", "<verb>"], decision="allow")` per verb and for `workit check <test|lint|typecheck|build|format|docs>` and `workit lock status|wait`, and for the calls that ask you [in a window](grants.md#when-a-window-asks-you) (`grant set`, `grant unset`, `workspace seal`, `approve`, `setup`, `uninstall`), which opens only outside Codex's sandbox, where an allowed call runs; `release notes approve`, `grant raise`, `install` and `["workit", "feedback"]` → `prompt`. `config.toml` and its sandbox settings are untouched (Codex has no path deny rule) |
| Antigravity | Nothing: its own permission prompts and rules stay as you set them |
| OpenCode | No allow rule: the Workit plugin's `permission.evaluate` turns an `ask` for a command made only of allowed Workit calls into `allow`. A config `deny` still wins, and `check`, `lock`, `grant`, `--session`, a bypass flag, an expansion (`$VAR`, glob), a redirect or a substitution stay `ask`. In the global `opencode.json` (`$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`): `permissions` rules `{"action": "edit", "resource": <path>, "effect": "deny"}` for `<state dir>/issued*`, `<state dir>/approvals`, `<state dir>/approvals/*`, `<config dir>/workspaces.json` and `<config dir>/workspaces.json.seal`, after your own rules (OpenCode's last matching rule wins; they stop the edit, write and patch tools, not the shell), and three shell ask rules for `workit feedback` (`ask shell workit feedback*`, with `--cwd *` and `--json` before it), so a report always asks. The deprecated `permission.edit` patterns an older Workit wrote move to `permissions`; your own `permission` entries stay. Setup leaves the file alone and says so when `permissions` is not a list or your config is an `opencode.jsonc` |

Write the verb first: `workit <verb> --cwd <dir> …`. A host rule cannot match
a variable directory before the verb, so `workit --cwd <dir> git push` would
still prompt; on Claude Code the Workit hook reorders `workit --cwd <dir>
<verb>` and `cd <dir> && workit <verb>` for you, and the same for a call that
asks you in a window (`workit grant set --cwd <dir> …`) (under auto mode, which
refuses a changed call, `cd <dir> && workit <verb>` is denied with
`Retry as: workit <verb> --cwd <dir> …` and `workit --cwd <dir> <verb>` runs
as written). Limit: Codex
rules match a prefix, so a bypass flag later in the command
(`workit pr merge --unverified`) is not asked for there (Workit's own grant
and `--reason` still apply).

An allowed verb can still run the repository's own code: `workit git commit`
and `workit git push` run git, so a checkout's git hooks (husky, lefthook,
`core.hooksPath`) and settings such as `core.sshCommand` or `core.fsmonitor`
run without a prompt. Allow Workit's verbs only on machines where you trust
the repositories you open with an agent.

| Host | Deny | Nudge | Raw commit recorded | Session id in the shell |
| --- | --- | --- | --- | --- |
| Claude Code | PreToolUse | PreToolUse `additionalContext` | PostToolUse | `WORKIT_SESSION_ID` from SessionStart |
| Codex | PreToolUse | PreToolUse `additionalContext` | PostToolUse | `CODEX_THREAD_ID` |
| OpenCode | permission `evaluate` | appended to the shell result | `tool` `execute.after` | `OPENCODE_SESSION_ID` |
| Antigravity | PreToolUse | none | PostToolUse | `ANTIGRAVITY_CONVERSATION_ID` |

**Skills.** The agent loads a skill when the task fits, or when you name it. A
load by Claude Code's Skill tool, OpenCode's skill tool, a `/wk-*` command or a
shell read of its `SKILL.md` (Codex) is a `skill.loaded` ledger row: `workit
ledger list --type skill.loaded` shows them, and the `retro` skill reads them.

**Session teardown.** When a session really ends (Claude Code `SessionEnd`,
OpenCode session deleted), Workit stops the
background processes and automation browsers it started, without delaying the
host; a session start also stops leftovers whose session is gone, at most
once every 10 minutes. Codex sends no subagent id on its session end and
Antigravity has no such event, so their processes are stopped by that start-time sweep
([background processes](processes.md)).

**Stop control.** When the main agent ends its turn with an obligation the
ledger or git can prove unmet, the host continues it once with a message
naming the obligation and the workit command that clears it:

- a commit of this session not on the push remote while the workspace's
  effective endpoint (`workit grant show`) is `pr`, `green` or `merged`:
  `workit git push`. Not raised while you hold the branch
  (`workit git hold --why "<why>"`);
- the branch's open PR with checks recorded failing or pending at its head
  while the endpoint is `green` or `merged`: `workit ci wait --pr <n>` (a
  `workit ci wait` already running on that PR and head turns this into a
  notice).
  `workit pr status` and each `workit ci wait` poll record the checks summary
  as a `pr.status` ledger row whenever it changes, so the hook never calls
  the forge;
- a PR this session opened (or a delivery it verified) whose head lacks the
  verdict the policy asks for, while the endpoint is `green` or `merged` (a
  PR opens without one, so `pr` never asks): under `verification:
  proportional` the head's review lane decides (none: nothing; self: your own
  `--self` verdict; focused or full: a verifier that did not author it); under
  `verification: self` or `independent` a merge needs a verifier that did not
  author it, and so does the hook, which asks the merge gate's own function. Not raised while a
  verifier or reviewer this session started is still running.
On OpenCode every obligation waits while any subagent of the session still
runs.

Each obligation blocks once per head and session, not once per turn.

The continuation's own stop is always allowed, so an agent that cannot finish
says so and stops. A stop is never blocked in a subagent, outside a Workit
workspace, on a protected branch, after a run the user interrupted or that
failed, once the branch landed (`workit pr merge` recorded it, or `workit pr
status`/`ci wait` saw the forge report it merged, even with its remote branch
deleted or merged `--unverified`; with no merge recorded, an upstream that is
gone after a prune counts as landed; a PR closed unmerged does not), or when the agent's last
message asks the user anything: a question mark (also `？`, `؟`, `¿`), an
offer such as "want me to" or "let me know", or a `[y/N]` prompt, in its last
paragraphs. Another session's commits never count. The check reads the
ledger and local git only, never the forge, and any failure allows the stop.

| Host | Event | Continue | One per turn |
| --- | --- | --- | --- |
| Claude Code | `Stop` | `{"decision":"block","reason"}` | `stop_hook_active` |
| Codex | `Stop` | `{"decision":"block","reason"}` | `stop_hook_active` |
| OpenCode | `session.execution.succeeded` event | `session.synthetic({resume: true})` | the plugin skips the continuation's own success |
| Antigravity | `Stop` | none of the above: the hook does not get the agent's last message, which may be a question. Only while you are [away](concepts.md#i-am-away): `{"decision":"continue","reason"}` | the bounds of away |

**Implementer worktrees.** The `workit:implementer` agent runs without Claude
Code's worktree isolation, which refuses any command it cannot verify and any
command that wraps git (`workit git …`, `workit check`) and cannot be turned
off. The lead makes the worktree first with `workit fanout worktree create
<slice>` (on every host), which also links the main checkout's
`node_modules` so the worktree's tests import its own workspace packages.
On Claude Code an implementer spawn whose prompt names no Workit-made
worktree (its path, a `WORKTREE:` line, or a brief file holding one) is
denied in two lines whose `Retry as:` is the `workit fanout worktree create`
call for that slice. The
implementer works there with `workit git|check --cwd <worktree> …`, one verb
per call. Workit's pre-tool hooks bind it to the first Workit worktree it
changes and deny its edits and mutating git commands outside that worktree,
naming it; before that, a change outside every Workit worktree is denied, so
it never edits the lead's checkout. Worktree, ref, config and fan-out plan
changes stay the lead's and are denied to the implementer. On Claude Code the spawn gate strips `isolation` from
every Agent spawn (under auto mode it denies the spawn with the same
arguments minus `isolation`), because Claude Code's worktree isolation
refuses any git wrapper. An agent already running in a `.claude/worktrees/`
checkout is told up front to run git as plain separate commands there (`git switch -c`,
`git commit --trailer "Workit-Session=<session>"`, `git push`) and workit for
the non-git verbs.

`workit` reads `WORKIT_SESSION_ID` first (set it, even empty, to override),
then the host's own variable from the table. A
`WORKIT_SESSION_ID` inherited from another host (its `WORKIT_HOST` names that
host, as when Codex runs inside Claude Code's Bash) yields to the inner host's
own id; to assign a verifier id there, set `WORKIT_HOST` to the inner host too.
The `prepare-commit-msg` hook that `workit doctor --fix` installs resolves the
session the same way, so plain `git commit`s on every host carry the trailer; see
[the session trailer hook](delivery.md#session-trailer-hook).

## Claude Code

The full guide is [claude-code.md](claude-code.md). One thing about updates:
Claude Code loads its plugins once, when the process starts. After
`workit upgrade` (or its native fallback `claude plugin update workit@workit`), a running session, `/resume` inside it
and the subagents it spawns keep running the old hook. Quit Claude Code and
start it again (`claude --resume <session id>` keeps the conversation). When
the hook sees a newer installed version it tells the agent once to ask you to
restart, and `workit doctor` (`claude_session_plugin`, Linux and macOS) warns
for each running `claude` process that started before the install.

## OpenCode

Requires OpenCode 2.0.18+ and Node.js 24+. OpenCode runs Workit in-process, so a repo-pinned `node` on `PATH` does not affect its hooks; Claude Code, Codex and Antigravity look for a Node 24+ themselves (see the [Claude Code guide](claude-code.md)).

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@workit-dev/opencode"]
}
```

A checkout pin uses `"file:///path/to/workit/packages/workit-opencode"` after
`bun packages/workit-opencode/scripts/build.ts`. Never pin into pnpm dlx or
`_npx` cache paths.

Update with `workit upgrade` (native fallback:
`opencode plugin update @workit-dev/opencode`). OpenCode 2.x loads
the new version live, with no restart. OpenCode v2 loads plugins in its
background service, so Workit runs its OpenCode plugin commands in your home
directory's location and waits (up to 20 s) until both `opencode api
plugin.list` and `opencode plugin list` there list the Workit plugin before it
reads the version or updates it. Uninstall with `workit uninstall`, or
remove the entry from `plugins`.

The plugin (V2 `setup()` API, self-contained bundle) registers the tools
`workit_task`, `workit_finding`, `workit_decision`,
`workit_worker` and read-only `workit_context`. It
adds the skills with `wk-*` commands (an existing user skill with the
same id wins), direct-child subagent delegation, and context injection on
session start and after compaction. It also registers the
`workit-implementer`, `workit-verifier`, `workit-reviewer`, `workit-decider`
and `workit-babysitter` agents, each on its `models.roles` model for the
project (none: the parent's), with edits denied for the judges and the
decider; a model a spawn names still wins. Every child session's system
context opens its `<workit-standing>` part with the worker orders that also
open `workit fanout brief`. Its shell hook denies the raw git/forge gate
bypasses above.

A `workit-implementer` launch whose prompt holds the `WORKTREE:` line that
`workit fanout worktree create` prints, or names a planned slice, assigns and
binds its own worker: no `workit_worker` `assign` comes first. A worktree
that a live implementer holds is refused (an `explore` or judge subagent only
reads there and holds nothing); a launch that OpenCode fails frees its
worktree at once, so repeat the call. A `WORKTREE:` line inside a code fence
or a `>` quote does not count. A finished implementer continues, for
example for a fix round, when the lead calls `subagent` again with its
`sessionID`, its own `agent`, a `description` and the new `prompt`; a refusal
that names such a call prints it whole.

Any agent Workit does not ship (`general`, `explore`, your own) just runs: it
needs no assignment, holds no worktree and is no Workit worker, unless its
prompt names a waiting worker (`WORKER: <id>` or a brief's `BINDING:` line).
Launch as many in one step as you like.

When a worker's subagent finishes, its row says `completed` with the subagent's
last message, unless the worker reported itself: you close nothing by hand.
`workit_worker` `cancel` is for work you give up.

Other launches bind the assigned worker their prompt names. Paste the
brief `workit fanout brief` renders: its `BINDING:` line names the slice, the
task and this repository, so briefs launched together each bind their own
worker. A brief from another repository or task, or one whose slice no
assigned worker names, is refused with the brief or assign call that fixes
it; launching a brief whose worker another call is still launching is
refused with the wait-or-cancel call. With both a `BINDING:` line and a
`WORKER:` line naming another worker, the `BINDING:` line wins. Without a
`BINDING:` line, a `WORKER: <id>` or `WORKIT WORKER ID: <id>` line (or the
fanout pointer's `WORKER: <slice>`) still binds; to launch several at once,
give each prompt its own worker's line. Either way the started worker gets a
binding kept on its record, so its Workit tools keep working after OpenCode
restarts the plugin, and its `workit_worker` `report` may leave out its
worker id. A `workit-verifier`, `workit-reviewer` or `workit-decider`
launched without an assignment can record findings and report its
verdict with `workit_worker` `report` on the lead's task; every other task
call from it is refused. A `workit-implementer` launch that names none, with several
workers assigned, is refused, and the refusal gives the line to add for up to
three of them and counts the rest. A `sessionID` only continues a
subagent this session launched: one that names no such child is refused with
the same call minus `sessionID`, which starts a new worker. A `workit_*` tool
call with a field of another action names the fields the sent action takes,
and its example is always for the action that was sent.

### Sessions in the TUI

The package also exports a TUI plugin (`@workit-dev/opencode/tui`, built to
`dist/tui.js`). OpenCode loads it from the same `plugins` entry in
`opencode.json` that registers Workit; no `cli.json` entry is needed (checked
live on 2026-12-15).

It adds "Workit: go on with the next model" (`/wk-next-model`) to the command palette, and `/wk-sessions` to slash completion and the palette
(OpenCode's own `/sessions` switches OpenCode sessions; the old name `/workit-sessions` still finds it). The command runs
`workit sessions list --json` when you invoke it, never at load, and opens a
picker of the newest 50 sessions grouped by host. Each row reads repo, branch,
age and the id's start (`shop-api  fix/login  2h  ses_d818`), fits the narrow
dialog, and filters on any of them; the description carries the date, the
whole branch, the model and the full id. Picking one shows its host's own command that resumes it
(`cd <folder> && codex resume <id>`), to run from a terminal. If the CLI fails, the dialog shows its error. Checked on
OpenCode 2.4.3. The OpenCode desktop app does not load TUI plugins (inferred from opencode 2.4.3's plugin-entry detection; not tested in the app); use
`workit sessions list` there.

Workit needs OpenCode 2.0.18+: `workit doctor` fails `opencode_version` on an
older CLI. Register Workit under `plugins`; `workit setup --hosts=opencode`
moves an entry from the deprecated `plugin` key, and doctor warns until it does.

### The catch-up in OpenCode

`/wk-catch-up` shows the [catch-up](concepts.md#catch-up) any time, with the first question on top and without a model
turn. When you are back after four hours or on a new day, or after you said that you leave, it comes by itself.

**In the Desktop app** (tried on 2.6.7) it is a card right above the message box. It is there, open, as soon as you
are back at the window: you do not have to write anything. A click on its head folds it to one line.

![The open card above the message box: "Needs you (3)", three questions with a recommendation and a quote button each, then what is done, what runs and how long you were away](catch-up-card.png)

- The quote button beside a question opens a box for your comment. Enter or the tick adds the question with your comment to your
  message, Escape closes the box. Without a comment, Enter adds the question alone.

![The box under the first question: the question, below it "yes, everywhere, also in the mail" and a tick](catch-up-answer.png)

- Answer as many as you like, one after the other, in your own words, then send your message. The agent reads it and closes the
  questions in its reply.

![Two answers in the message box, each with its question](catch-up-quote.png)

- You can select and copy its text, and follow its links. A long list scrolls.
- It goes with your next message, or with the cross. Escape folds it, and then sends it away. The command brings it back, as of now.
- With the keyboard: Tab goes through it, Enter or Space presses. It never takes the keyboard by itself.

The app asks once whether Workit may bring a part for its window: choose **Enable** there, or later under
**Settings > Extensions > Plugins**. It asks again after an update that changes the part. Without it the catch-up is one grey line in the
conversation, cut at its width: a click on that does nothing, and pointing at it shows all lines in small text.

**In the terminal** it is text in the conversation, all lines of it. While the agent works, it comes after its next tool
call or at the end of its run; the card in Desktop does not wait for that.

### A password for one command

When an agent needs a password, a token or a login code for a command, it asks for it with a hidden field in OpenCode, in place of
asking in the chat. In the terminal one line above the message box tells you. You can go on writing: every key still goes into your message,
until you press **Ctrl+Y**, which opens the field.

![The line in the terminal: "An agent asks for a secret. Ctrl+Y opens the field.", above a message box with a half-written message](password-line.png)

You read who asks, what for and why in the agent's words, and the whole command. Type the value and press **Enter** (Run it), or **Escape**
(Decline). In Desktop the field comes up when you have not written for 2 seconds; click it to type.

![The field in Desktop: "An agent asks for a secret · one more question came", who asks, what to type and why in the agent's words, the command npm publish --access public, nine dots for the typed code, and the buttons Decline and Run it](password-desktop.png)

The command gets the value once; the agent gets the output with the value masked, and none with a value under 6 characters.
Workit writes the value nowhere, and the ledger keeps what was asked and how it ended.
It is one plain command, and your permission rules hold for it as in the shell tool; what needs more goes into a script. After a no the agent
cannot ask for that command again until you write to it, and it can ask three times at most until then.

![The field in the terminal: "An agent asks for a secret", who asks, "npm login code" and why under "in the agent's words", the command npm publish --access public, nine dots for the typed code, and "Enter: Run it, Esc: Decline"](password-field.png)

- **Terminal:** nothing to enable. The arrow and page keys scroll a long command.
- **Desktop:** the app asks once whether Workit may bring a part for its window: enable it under **Settings > Extensions > Plugins**. That part also
  shows the [catch-up](#the-catch-up-in-opencode).
- It opens only when OpenCode's server is on your machine. After 5 minutes without an answer the command does not run; an open field says so and stays until you close it, so what you type late goes nowhere.
  A click beside it does not close it either.
- When a second question comes, the first one says so, and the second one follows when you close it. While you are
  [away](concepts.md#i-am-away) nothing is asked.
- `"secretField": "off"` in `config.json` turns it off.

Read the command before you type: a program that you approve can keep or send what it gets. The limits are in
[secret-field.md](../specs/secret-field.md#threats).

## Codex CLI / desktop

```bash
codex plugin marketplace add https://github.com/BrainerVirus/workit.git
codex plugin add workit@workit
```

Update with `workit upgrade`: it runs
`codex plugin marketplace upgrade workit` and
`codex plugin add workit@workit` (the native fallback) and refreshes
the agent files (it finds the plugin in any configured marketplace, without
fetching Codex's remote catalog). The Codex app-server daemon keeps running: Codex checks the
installed plugin version each time it resolves plugins, so a new thread (desktop,
IDE or CLI) loads the new version without a restart. Open interactive Codex
sessions are never killed; that host is skipped with its pid.

Uninstall with `workit uninstall`. It runs `codex plugin remove workit@workit`
and `codex plugin marketplace remove workit` (and the same for an install under
the earlier marketplace name), then deletes the agent files the plugin copied to
`~/.codex/agents/`. Your own plugins, marketplaces and agents stay, also
under the names Workit uses: a plugin goes when its files or its marketplace name
Workit's repository, and a marketplace when it is Workit's repository and no
other plugin comes from it. For one that stays, the row says why and which
command removes it. Claude Code's follow the same rule. `workit upgrade` also
leaves a marketplace of yours under the earlier name alone.

An install registered under the marketplace's earlier name is moved by
`workit upgrade` (and `workit setup`): it removes that marketplace, registers
`workit@workit`, and removes the old plugin last, so Codex keeps Workit if the
move stops half way. `workit doctor` (`plugin_files`) then names the command that
finishes it, `workit upgrade --hosts=codex`. Trust the
re-registered plugin's hooks in `/hooks` in the next Codex session.

A thread that was already open keeps the hooks and MCP servers it started with.
`workit doctor` (`codex_session_plugin`, Linux and macOS) warns for each
interactive `codex` process that started before the installed Workit plugin
version was written (the plugin cache directory's time); new Codex sessions load
the update. The app-server daemon is not listed, because its new threads already
load it. Where a host's processes cannot be listed (Windows has no `ps`), the row
is informational and the check does not run.

The plugin bundles documented lifecycle hooks and the shared MCP server.
Reads run over MCP; mutations run through the CLI. Every verb's `--json` document
carries the envelope fields `ok`, `code` and, on failure or when a fix exists,
`error` and `unblock`, beside the verb's own fields. Codex has no slash
aliases: use `$workit-<name>` or the `/skills` picker. Native Codex
permission and sandbox settings stay authoritative.

The hooks give Codex the session contract (`SessionStart`, also after
compaction), the task context on each prompt when it changed since the last
injection (`UserPromptSubmit`, which also shows the
[catch-up](concepts.md#catch-up) when you are back), the guard of Workit's files on
`apply_patch` and raw-git steering (`PreToolUse`), raw-commit recording
(`PostToolUse`), and subagent guidance (`SubagentStart`, which opens with the
worker orders that also open `workit fanout brief`). A custom agent named
`workit-verifier` or `workit-reviewer` is told its own Workit session id for
`workit ledger verdict --session`; one named `workit-implementer` is told to
work only in its own worktree (`workit fanout worktree create <slice>`) on a
policy-compliant branch, and Workit's `PreToolUse` hook denies its changes
outside that worktree when Codex names the agent on the tool call.

The plugin ships those three agents plus `workit-decider` and
`workit-babysitter`. Codex plugins cannot register agents, so the plugin's
MCP server copies `workit-verifier.toml`, `workit-reviewer.toml`,
`workit-implementer.toml`, `workit-decider.toml` and `workit-babysitter.toml`
into `~/.codex/agents/` (the Codex home that installed the plugin) each time
it starts, with `model` and `model_reasoning_effort` only for a role you
configured; Codex offers them from the next
session. Their instructions come from the same source as the Claude Code
agents. The verifier, reviewer and decider run in a read-only sandbox, so they ask you
to approve `workit check` and `workit ledger verdict`; the implementer never
records a verdict. A file of the same name that you wrote yourself is never
overwritten, nor is a symlink, nor a copy written by a newer plugin version
(each copy's first line names the plugin version that wrote it).

Codex runs plugin hooks only after you trust them: run `/hooks` in Codex, or
pick "Trust all and continue" when Codex asks you to review hooks at startup.
Trust them there, not by editing `config.toml` by hand: Codex's review shows
what each hook runs, and a hand-added trust entry that duplicates one Codex
already wrote breaks `config.toml`. `workit doctor` checks both:

- `codex_hooks` warns when a workit hook is untrusted, changed since you
  trusted it, or disabled, and names the hooks. Codex from October 2026 on asks
  again after every upgrade of the plugin, and runs no Workit check until you
  did; `workit upgrade` ends with that step. The fix is `/hooks` (or the
  startup "Trust all and continue").
- `codex_agents` warns when the agents are missing or outdated in
  `~/.codex/agents/`, or when one of them is a symlink. The fix is
  `workit upgrade` (it refreshes them), or by hand
  `node "<plugin root>/dist/launch-mcp.js" --install-agents`, then a new
  Codex session. A plugin too old to bundle agents gets
  `codex plugin remove workit@<marketplace> && codex plugin add workit@<marketplace>`.
- `hook_issued_sessions` (Codex and Claude Code) warns when the plugin hook
  is older than the CLI. Such a hook records no SubagentStart session ids, so
  `workit ledger verdict --session <lead>:<agent id>` is refused. The fix is
  to update the plugin, then relaunch the verifier.

## Antigravity & T3 Code

```bash
workit install --hosts=antigravity --yes
```

Installs the native `@workit-dev/antigravity` plugin bundle into
`~/.gemini/config/plugins/workit` (`plugin.json`, root `hooks.json`,
`mcp_config.json`, `rules/AGENTS.md`, and the bundled `workit-*` skills) and
symlinks it into every discovered T3 Code Antigravity provider directory under
`~/.t3/userdata/providers/antigravity/*/config/plugins/workit` (copy fallback
on Windows; `T3CODE_HOME` moves `~/.t3`). `workit doctor` checks both the canonical install and any missing
T3 Code provider links; `workit uninstall --hosts=antigravity --yes` removes
both.

`workit upgrade` refreshes the bundle and the links; new sessions load it.

It needs `agy` 1.5.30 or newer: an older one refuses the calls that Workit lets run, and
before 1.5.29 it loses what a hook says with a catch-up. `workit doctor` warns with `antigravity_plugin`; `agy update`
brings the new one.

| | On Antigravity |
| --- | --- |
| Refuses and asks | `PreToolUse` refuses what it refuses on the other hosts, such as a push onto a protected branch, and lets Antigravity ask you before `workit feedback`. What only you may run, such as `workit grant set`, asks you [in a window](grants.md#when-a-window-asks-you). A hook that cannot run lets the call go |
| Heavy commands | A raw test suite, build or dev server is rewritten to its Workit command, as on Claude Code |
| Catch-up | The agent begins its answer with it at your first message when you are back, since the terminal of `agy` 1.6.7 and T3 Code do not show what a hook says. If the agent leaves it out, it comes with your next message, three times at most; then one line says so. `agy -p` gets none. `workit catch-up` in a terminal shows all of it. The desktop app was not tried: there the text goes into the conversation |
| Questions | One from the question tool waits in the catch-up until you answer it, and your answer closes it; one that you skip stays. While you are [away](concepts.md#i-am-away) it is kept for you and the agent goes on. A **Needs you** list in a reply is not read: `workit catch-up --done <id>` closes a question |
| Skills | All of them, by name in your message; no slash commands |
| Agents | No agents of its own. Starting a helper as `workit-implementer`, by its role or in its prompt, is refused until its prompt names the worktree that `workit fanout worktree create` made; in a call that starts several, each is judged and the refusal names which. A helper that the call names as `workit-implementer`, `workit-verifier` or `workit-reviewer`, by its role or in its prompt, gets that role's orders and limits, so an implementer cannot write in your checkout. For the seconds in which helpers of different roles start at once, a write that one of those roles may not do is refused with "try again". A verdict of its own session (`ANTIGRAVITY_CONVERSATION_ID`) counts as another session's |
| Role models | The [configured ones](configuration.md#models-per-role) are named to the lead, which passes them on; nothing is filled in |
| MCP | The `workit` server: read-only tools and context (`workit://context/{kind}`). Changes go through the CLI |
| Node | On Linux and macOS the hooks and the MCP server run on Workit's [compiled program](install.md#the-compiled-program) and need no Node. Without it, and on Windows, they use the `node` on the PATH of the app. The desktop app can have none when it starts from a menu, and a version manager's `node` may not start: then they use the Node that `workit setup` recorded, the newest one of fnm, nvm, Volta, mise or asdf, or the one inside the app. Windows normally has no `sh`, so there the hooks try only `node` and the one inside the app, not the recorded one, and the MCP server needs `node` on the PATH. With none the hooks are off, and `workit doctor` says so; on Linux and macOS, where Workit itself is installed, a tool call is then refused instead |

**Not on Antigravity:** a nudge beside a command, a push back at the end of a
turn for work that is not delivered (stop control, above), notes and a recap at a
[compaction](concepts.md#what-a-compaction-keeps), the [password field](#a-password-for-one-command),
the next model at a [usage limit](configuration.md#usage-limit-fallback), the
[words of your sessions](configuration.md#the-words-of-your-sessions), its sessions in
`workit sessions list`, and a permission block from `workit setup`.

On macOS and Linux the MCP server reads the folder of the `agy` process that
started it; on Windows set `WORKIT_WORKSPACE_ROOT` when Antigravity starts it
outside the repository.

## T3 Code

T3 Code starts your own Claude Code, Codex and OpenCode, and the Workit plugins you
installed for them load there. Workit installs nothing into T3 Code itself, except
the links for its [Antigravity](#antigravity--t3-code) providers. `workit doctor`
(`t3_code`) says which of the agents that are turned on there have Workit, and how to add it to
the others.

What works in its threads:

- Workit refuses what it refuses in the host itself, such as a push onto a protected
  branch, and records the right host and session.
- The [catch-up](concepts.md#catch-up) is a card in Claude Code and Codex threads (tried on
  0.1.18): the agent draws it first when you write after an absence. Write a comment under any
  question; Enter or **Send** puts all of them into the chat as your message, after T3 Code
  asked you. The agent closes what you answered. When it did not draw the card, the same comes
  as a notice with your next message, from half a minute later on. In a **Supervised** thread
  of Claude Code, T3 Code asks you to approve the card first.
  What you wrote and did not send is still there when you open the thread again. T3 Code stops
  an agent that has nothing to do, after 2 minutes while you are in another thread and after 8
  with its thread open. From then on the card says that new text is **not saved**, and shows
  what was saved once the agent has run. Send still works and starts the agent.
  In OpenCode and Antigravity threads the agent begins its answer with it.
- `/wk-catch-up`, typed in a thread, brings all of it at any time: as the card in Claude
  Code and Codex threads, which starts the agent once, and from the agent in OpenCode threads.
- [Away](concepts.md#i-am-away) stays on when another agent, a scheduled task or a tool
  writes into a thread, also when a delegated task ends or a watched pull request changes.
  Some look like yours and still end it: "Continue where you left off.", which T3 Code
  also sends by itself after a usage limit, another agent's message that begins with a
  slash command or a `$skill`, and the first message after a thread changed its provider.
- An agent started with `delegate_task` is a thread and a session of its own.

What does not:

- **Codex** runs the hooks only after you trusted them in Codex itself
  ([Codex](#codex-cli--desktop)), and since October 2026 asks again after each update of
  the plugin. Until then they are skipped and T3 Code shows nothing, no catch-up either.
- **OpenCode** threads have no [password field](#a-password-for-one-command), so the
  command is not run: run it yourself in a terminal.
- **A terminal inside T3 Code** counts as an agent's shell, so what only you may run,
  such as `workit grant set`, asks you [in a window](grants.md#when-a-window-asks-you).

**Antigravity** threads get what is listed under [Antigravity](#antigravity--t3-code)
(tried on 0.1.18: a refused push, a question with its answer, the catch-up). The agent
begins its answer with the catch-up; there is no card. A message that you write while the
agent works ends [away](concepts.md#i-am-away) at the latest when that run ends. When such a thread hands work to
an agent of any provider, an implementer needs a worktree: one that Workit made, or
T3 Code's own (`isolation: "worktree"`). For this the hooks read T3 Code's local
database and never write to it.

T3 Code has no place for extensions yet. Workit as a host of its own there is
planned: [#1563](https://github.com/BrainerVirus/workit/issues/1563).

## Read-only context

Every host can read `git`, `pr`, `youtrack`, `github_issue`, `gitlab_issue`,
`changelog`, `release` and `affected` context without approval: OpenCode via
`workit_context`, the CLI via `context.read`, and Codex and Antigravity as MCP
resources `workit://context/{kind}`. Tracker reads use your authenticated
`gh`/`glab`.

## Sessions

`workit sessions list|show|search|continue-in` work from every
host's shell. They list the sessions of Claude Code, Codex and OpenCode; `continue-in`
also starts one in Antigravity. Codex and Antigravity also get two read-only MCP tools that return
the same rows as the CLI's `--json`: `sessions_list` (`limit`, `host`, `repo`,
`since`) and `sessions_show` (`id`, a full id or unique prefix).
`continue-in` starts a host process, so it stays a CLI verb.
