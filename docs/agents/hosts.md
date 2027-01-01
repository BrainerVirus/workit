# Core, hosts and adapters

Read before touching a host adapter (`packages/workit-<host>/`), hooks,
setup or upgrade, grants, agent-facing tool schemas, or YouTrack code. The
rules for that code (core vs adapters, never fabricate, lenient readers,
hooks fail open, migrations, grants) are in
[CODING_STANDARDS.md](../../CODING_STANDARDS.md).

How the pieces fit on a host:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/architecture-dark.svg">
  <img alt="Architecture: an agent on a host (tier 1 Claude Code and OpenCode, tier 2 Codex and Antigravity) reads skills, AGENTS.md and the worker orders; host hooks steer its tool calls and deny a short list; the workit CLI refuses at the point of effect; the forge holds branch protection and required checks; grants set the ceiling and the ledger records checks and verdicts" src="../assets/diagrams/architecture.svg">
</picture>

## Checks that enforce the rest

These rules are guarded by tests; the failure names what to fix.

- Agent-facing tool schemas stay flat (depth 1): add fields in
  `packages/workit-core/src/core/operation-input.ts`, not nested objects.
  Guard: `test/workit-mcp/server.test.ts`.
- The host registration shapes (MCP and hook launchers, pinned, never
  `@latest` for a hook) are defined in
  `packages/workit-cli/src/admin/registration.ts` and checked by the doctor,
  `test/artifacts/manifests.test.ts` and `test/artifacts/registration.test.ts`.
- YouTrack hosts, issue ids and timezones come from `youtrack.json`;
  `test/workit-core/youtrack-work-date.test.ts` scans shipped source for them.

## YouTrack client

Agents reach YouTrack only through `workit youtrack …`, never raw API calls.
That is a CLI verb, so every host gets it through its shell tool with no
adapter code. Workit never reads, writes, prompts for or stores a YouTrack
token: ytrack keeps it in the OS keyring. All YouTrack I/O goes through one
seam, `YouTrackBackend` in `packages/workit-core/src/core/youtrack-backend.ts`
(`showIssue`, `createIssue`, `addComment` with optional `--attach` files,
`addWorkItem`, `attachFiles`, `applyCommand`, `ownEntries` (the current
user's own comments or work items on an issue), `supports` (a `--help` probe for
`issue comment --attach`, `issue attach` and `auth paths`), and `texts` for the
marker read-back), and its only implementation, `ytrackBackend`, runs
`ytrack … --json` (`core/youtrack-ytrack.ts`). It sets `YTRACK_HOST` from
`youtrack.json`'s `baseUrl` and passes no token. Every ytrack it runs gets
`YTRACK_NO_UPDATE_NOTIFIER=1` and `YTRACK_NO_AUTO_UPGRADE=1` (`YTRACK_QUIET_ENV`), so
Workit never starts ytrack's release check, its background upgrade or the skill
refresh that upgrade brings.

- ytrack missing: `unavailable`, unblock `install ytrack (…youtrack-cli:
  install.sh, or install.ps1 on Windows), then ytrack auth login --host <host>`
  (`ytrackMissingUnblock`).
- Exit 4 (not logged in): `unavailable`, unblock `ytrack auth login --host
  <host>` (`ytrackLogin`; the flag is `--host`). Exit 2 and 4 on a write, and
  a missing ytrack, are `not_applied`; exit 1 is `unknown` (read back).

`youtrack-tools.ts` `defaultOperations` (PR backlinks, MCP tools) and
`fetchYouTrackIssueBody` (context reads) route through the same backend.
`ytrackStatus()` and `ytrackReadiness()` give the doctor and `workit init`
ytrack's version and per-host login. Init writes `youtrack.json` without a
token; a leftover `youtrack.token` is only checked for existence (doctor warns
it can be deleted, init leaves it untouched); `test/workit-core/youtrack-no-token.test.ts` scans shipped source
so no token read comes back. Every write asks the user first (#780, #864):
with `youtrack.writes` ask (the default) a plain `workit youtrack
note|time|meeting|update|create` call is asked on the call itself where the
host can (Claude Code `PreToolUse`, OpenCode's permission prompt; see the host-approval
limits below) and posts in that call; otherwise the verb and `ytrackWrite`
(`defaultOperations`, which PR backlinks use) consume a terminal
`youtrack-write` approval (`consumeApproval`), else record one request per
text and post nothing; `auto`, which the user sets, keeps the
`WORKIT_YT_WRITE=1` gate (`youTrackWriteGate`). A pending PR backlink posts
once on the next `workit pr create` or `workit pr edit` of that PR.

`workit youtrack update <ISSUE>` puts a comment (with `--attach` files), time
and commands (`--state`, `--command`) on one issue under one `youtrack-write`
approval and runs them in that order, stopping at the first failure. It is a
CLI verb, so every host gets it with no adapter code. `ytrack auth paths`
(youtrack-cli hosts.yml) maps each workspace glob to its YouTrack host so an
agent's own ytrack there reaches it: `core/youtrack-paths.ts`
(`reviewYtrackPaths`) feeds the doctor's `ytrack_paths` row and the setup
preview's `ytrackPaths`, whose `--add` calls Apply runs; neither touches
`workspaces.json`.

A raw `ytrack` write an agent runs itself asks first too (`hooks/ytrack-guard.ts`,
wired in `hooks/handle.ts`): `issue comment|create|edit|update|delete|command|attach`
(not `--dry-run`), `work-item` (alias `workitem`) `add|edit|update|delete`, and
`ytrack api` with `-X`/`--method` POST, PUT, PATCH or DELETE (`-XPOST`, `=`
forms) or a body (`-f`, `-F`, `--field`, `--input`) without a read method, past
global flags before the group (`--host`, `--debug`, `--no-color`). A call with `--help` or `-h` only prints help and passes when that word stands alone: no `--` before it, and the word before it is no option, a `--flag=value`, or a flag known to take no value (`--debug`, `--no-color`, `--paginate`, `--include`, `--dry-run`, `--silent`, `--yes`, `--meeting`); after any other option it may be that option's value, so the call is judged as the write it carries. `--dry-run` and `-X GET` clear a call under the same rule, and a write method anywhere makes `ytrack api` a write. An option Workit does not know is read both as taking the next word and as not; the stricter reading wins. It finds them through
`raw-git.ts` `commandLines` (chains, pipes, `cd`, env prefixes, wrappers,
`bash -c`, eval, heredoc-fed shells, substitutions, variables) plus
`workit check -- …`, `npx`/`bunx`/`pnpm dlx`, full-path spellings, an alias or
function defined in the same command and `$(which ytrack)`; the npx `workit`
form is normalised first (#816), so it gets the same answer. Scripts nested
deeper than four levels that name ytrack are denied as unanalysable. A write is
denied naming a `workit youtrack note|time|update|create` call only when that call
makes the same write (`issue comment --attach`, `issue attach`, `issue command
'<one quoted command>'` and an `api` POST to `/issues/<id>/comments` with one
`text` field or `/issues/<id>/attachments` with `-F <name>=@<file>` fields map
to `update` or `note`; plain ytrack writes chained right after the first one on
the same issue with `&&` or `;`, no `||`, pipe or other command between, become
one `update` call; a second comment, time or command, or another issue, keeps
the rule below): every option is one the mapping carries (`--body`/`-b`,
`--body-file`, `--duration` in whole minutes, `--text`, `--date`,
`--project`/`-p`, `--summary`/`-s`, `--description`, `--description-file`) and
every value is a literal with no `$` or backtick; a value starting with `-` is
written `--flag=value`. The call must also be a plain command: it must be the first command of the hook command, and of any script reached through `sh -c`, `eval`, `workit check --` or a package runner. Whatever precedes it, even a `cd` or a variable assignment, makes it a write no verb covers, because it can change the directory, the environment or the files the call reads. The call may sit behind only `command`, `exec`, `nohup`, `setsid`, `time`, `nice`, `ionice`, `stdbuf`, `chronic`, `unbuffer` or `timeout` (which change signals, session, priority, buffering, timing or output), with no assignment in front of it, no `env`, no `exec` option or `command -p`, no group, substitution, loop, function or `YTRACK_*` assignment, and no word the shell expands (`$`, a glob, a leading `~`). What follows it may only handle output or run other commands (`| jq …`, `> out 2>&1`, `&`, `; echo done`); a later ytrack write is never named. Any other write (`xargs`, `find -exec`, `parallel`, `watch`, `sudo`, a loop, an alias, a function, a variable, a shell fed on stdin) is judged as one no verb covers, so nothing can fill in or repeat a named call. Anything else (`--host`, `--tag`, `--meeting`, text on
stdin, a URL for the issue) is treated as a write no verb covers, naming the
part Workit cannot carry. Reads, `ytrack api` GET and `youtrack.writes: auto`
pass.

`youtrack.autoHosts` scopes `auto` (`autonomy.ts` `youTrackWritesPolicy`,
sealed in `grant-seal.ts` `sealProjection` next to `writes`; `lowersOnly`
reseals a non-terminal write only when the list shrinks or `writes` goes to
ask, and an absent key keeps an older seal's digest). Under it the gate lets a
write through only from a plain command whose `--host` words before a bare
`--` (`hostsOf`: every one counts, whatever precedes it, since after a flag
Workit does not know, `-i --host x`, it may be ytrack's own and ytrack takes
the last; at least one must stand alone, so `--body --host x` alone names no
host) are all literal and allowed, compared by `youTrackHostKey`
(youtrack-cli `hosts.Parse`: lower case, no scheme, default port, trailing `/`
or `/api`; credentials never match). A write that names no host, a non-literal
`--host`, or an allowed one in a command that is not plain (`xargs`, `find
-exec` and `parallel` append words the hook never sees) is denied on every
host with `Retry as: ytrack --host <first allowed> …`; a write to another host
gets the answer it gets under ask; an assignment before the call (one of `YTRACK_CONFIG_DIR`
moves hosts.yml, which maps a host key to the URL called) makes it not plain,
and an unanalysable command naming ytrack is denied. URLs and
`YTRACK_HOST` never name the target. The verbs ask unless `youTrackTarget`
(the workspace's `youtrack.baseUrl`, else youtrack.json's) is allowed, and
pass it as `YTRACK_HOST`; `ytrackWrite` and the PR backlink check
youtrack.json's host, the one `youTrackBackend()` reaches. Plain `auto`
without the key keeps any host; doctor's `youtrack_writes` row warns.

- **Claude Code:** N. The launcher sends a command to the runtime when its text, with quotes and backslashes removed (and again with backticks removed), has `ytrack` not followed by `[\w/-]` or by a `.` other than `.exe`/`.cmd`, in any position (`hooks/ytrack-word.ts`, the test the gate itself starts with): `cat docs/ytrack-notes.md` stays on the fast path, `grep -rn ytrack docs` loads the runtime and passes; a write no verb covers gets `permissionDecision: "ask"`.
- **Codex:** N. The hook entry uses the same test; a write
  no verb covers is denied, handing the command to the user's terminal (the
  hook cannot ask).
- **OpenCode:** N. `permission.evaluate` (`v2/permissions.ts`) denies a write
  a verb covers the same way, after `execute.before` rewrote an npx workit
  call; a write no verb covers is asked in OpenCode's own prompt (#1149,
  `hooks/ytrack-ask-text.ts`), never handed to a terminal, and only when the
  prompt can show all it posts: one plain `ytrack` call of its own (no chain,
  pipe, redirect, wrapper, env prefix, or word the shell expands but
  `$(workit dir <kind>)`, which is resolved), read with ytrack's option table
  (ytrack 0.8.0; each option its own word, `--flag value` or `--flag=value`;
  only `--host`, `--debug`, `--no-color` before the subcommand). It is
  `effect: "ask"` with the whole command, the text of each file it posts
  (`--body-file`, `--description-file`, their `-F` short form, `ytrack api`'s
  `--input` and `-F <key>=@<file>`) and each attachment by name and size
  (`--attach`, `issue attach`). Anything else is denied naming the plain call:
  an option outside the table (`--editor`, `-c`, a glued `-Ffile` or `-XPOST`,
  a cluster), stdin, a file that is missing or over 64 KB (a posted file is
  shown in full, every line), or a control character a terminal acts on (a
  lone CR, ESC, NUL, U+2028) in a posted file or the command. L: a new ytrack option is refused until the
  table has it; an attachment is shown by name and size only; the file is read
  when OpenCode asks, so a change before the call runs is not caught.
- **Under `youtrack.autoHosts`, every host:** N, one core gate. An allowed write
  passes with no answer (Claude Code, Codex, OpenCode alike); a
  write with no host (or a wrapped or non-literal one) is denied on all three,
  never asked, with the `--host` retry; a write to another host is asked on
  Claude Code, and on OpenCode when no verb covers it; denied on Codex, as
  under ask.
  (L) Claude Code: the inline ask on a `workit youtrack` call
  (`approvals/inline.ts`) passes no host, so it reads the workspace's own
  `youtrack.baseUrl`; with none it asks although the verb would post unasked
  to youtrack.json's allowed host. A bare
  `export YTRACK_CONFIG_DIR=…` with no ytrack call in it is not judged
  (#1514); one in the same command as the ytrack call is.
- (L) A ytrack name the text does not spell as a word (`$a$b`, `xargs -IEXT ytrackEXT`, `$'\x79track'`, a glob, cmd `^`), a variable only the nested shell sees (`YT=ytrack bash -c '$YT …'`), an alias or function from an earlier call, `ssh`, `docker` or `su -c` running it elsewhere, and an interpreter or script file that runs it are not seen. (P) A help or read call whose `--help` or `-X GET` directly follows an option Workit does not know is asked: put it first.

A launcher pre-filter is the gate's own first test, copied byte for byte and compared by a test, and it may skip the runtime only on a property the gate itself passes on; it never lists the positions, wrappers or commands where a tool name counts, because a list of places to look misses every place it does not name.

`findYtrack` ignores `PATH` when `WORKIT_NO_YTRACK=1`,
which the test preload sets, so a test never spawns a developer's real ytrack:
tests use a stub `ytrack` on a `PATH` in an env they build.

The ytrack agent skill (youtrack-cli #16) ships inside ytrack, and ytrack
0.6.0 and newer installs, remembers and refreshes every copy itself
(`ytrack skill install|list|sync|uninstall`; default dirs `~/.agents/skills`
and `~/.claude/skills`). Workit never installs or refreshes it, and never
upgrades ytrack. The doctor's `ytrack_skill` row reads
`ytrack skill list --json` (`listYtrackSkill` in `core/ytrack-skill.ts`;
`{dir, path, version, state, managed}`): no copy names `ytrack skill install`,
a stale or missing home copy `ytrack skill sync`, a stale repository copy
`ytrack skill install --dir <dir>`, and a ytrack without `skill list`
`ytrack upgrade` (to 0.6.0 or newer).

An older Workit installed the skill into each host's root (`hostSkillsRoot`
in the CLI's `upgrade/skill-roots.ts`) and recorded the directories it
created in `<state dir>/ytrack-skill.json`. When `~/.agents/skills/ytrack`
holds the skill, `workit upgrade` (`retireYtrackSkillCopies` in
`upgrade/ytrack-skill.ts`) removes the recorded Codex and OpenCode
copies (and, since Workit 3, any Cursor or Pi copy) through `removeYtrackSkill` and deletes the record; a failed removal
keeps it for the next run. A recorded copy whose real path is the shared
copy's, holds it or sits inside it (a symlink either way) is never removed,
and the shared copy is checked again before each removal. ytrack still lists
the removed copies as missing; while a current copy sits in `~/.agents/skills`
or `~/.claude/skills`, doctor passes with a note that `ytrack skill sync`
forgets them. `~/.claude/skills/ytrack` is one of ytrack's own
copies then, so upgrade forgets it and uninstall keeps it (`ytrackOwnsCopy`).
Uninstall removes any other recorded row only when its path is exactly that
host's `<root>/ytrack` and no component from the home down is a symlink
(`ytrackSkillPathRefusal`, checked when planning and again before deleting);
any other recorded path is reported and left untouched.

## Raw git/forge steering and session ids

`packages/workit-core/src/hooks/raw-git.ts` classifies shell commands by text
(no git spawn except reading a new commit) and is shared by every host: Claude
Code and Codex through `handleHook`, OpenCode through
`v2/permissions.ts` and `v2/shell.ts`. `rawInvocations` reads the
literal command: chains and groups, a literal `cd` or `git -C`, env prefixes,
wrappers (`sudo`, `timeout 30`), `workit check -- …` and one `sh -c '…'`
script; a command it cannot read is refused only when its words name what no
other gate holds, or a commit, a merge, a push, a release or a skipped hook (`unreadable`, #1514); a name a plain assignment in the same command set (`R=o/r; …`) reads as
its value. `commandLines` is the wider reader of the heavy gate and the ytrack guard. The git guard denies
gate bypasses only inside a Workit workspace, refuses a raw commit,
cherry-pick, revert, am or merge on a protected branch (#1176) and one that skips
the repository's git hooks, both only in a real checkout: one whose git dir and
top are both under a temp directory or Workit's state folder is a throwaway
(`thrownAway`, #1514), and only when the command is plainly about that repository. A push that skips the
hooks and a write of the hooks path are refused in a throwaway repository too (`LOCAL_ONLY`). It nudges routine raw mutations
(commit, push, PR create; never a read-only `gh pr view` or `git status`), and
records raw commits for the session (post-tool event). A raw
`gh pr merge` or `glab mr merge` on the checkout's own repository is denied with
the `workit pr merge` call that does the same as `Retry as:` (`mergeRetry`: only
a faithful mapping; a flag workit lacks or another `-R` repository is denied with
no retry). A chain or loop around it names the call to run on its own and
gives no `Retry as:`. A raw `gh pr ready|edit` or `glab mr update` runs with a
nudge (#1514), unless the workspace lacks the `pr` grant. A `workit pr` or `git push` call it prints holds the value
the command set, or a placeholder (`--pr <number>`) for one it does not know, and
then no `Retry as:`. The heavy gate's and the ytrack guard's printed words keep a
`$NAME`/`${NAME}` expandable only
when the agent wrote it unquoted or double-quoted (`wordsOf`); anything else,
`$(…)` included, prints single-quoted, so a retry never runs what the original
did not. A
`gh api`/`glab api` call that writes a ref (`repos/O/R/` or `repositories/<id>/`
`git/refs` and `contents`, GraphQL `createRef` or GitLab `createBranch`,
`commitCreate`, `tagCreate`, `repository/branches|tags|files`, a commit,
cherry-pick or revert onto a branch) is denied like a raw push of it, naming
`workit git push` or `workit release tag`, and needs the push or release grant
elsewhere: both, unless the path, one literal `ref=` field or `createRef`'s own
`name:` string names the ref. `deleteRef`/`updateRef(s)` take a ref id, so no
text names what they write: they always need both (a `refs/…` in a comment,
another field or another alias never narrows a call). Branch protection, tag
protection, rulesets, deployment branch policies, GitLab push rules and
default-branch writes (REST, also as a `?default_branch=` query parameter, and
GraphQL) are denied too and need the push grant elsewhere;
`pulls/<n>/update-branch` runs. The route is read without its `?query` or
`#fragment`, whose parameters count as fields. A body on stdin (`--input -`
from a here-string, heredoc or literal pipe) is parsed as JSON, escapes
decoded; one that does not parse is unread. Host limit, every host: the
hook cannot read a body from a file (`--input q.json`, `-F query=@q`), from
stdin it does not see, or a GraphQL `query` the shell expands (`"$Q"`,
`"$(cat q)"`; a stdin body's quoting is unknown, so a `$` there counts). Such a
REST ref write needs both grants; such a GraphQL call may hold any mutation,
so it is denied in a workspace (write the document inline or ask the user)
and needs the push, release and merge grants elsewhere, unless the document
provably reads (it opens with an anonymous `{` or `query (`/`query {`, so
nothing expanded can add a second operation). These decisions read the command as written: a guard
against a careless raw call, not a sandbox. (L) every host, a command built to mislead the reader gets
no decision: stdin the hook read that a later `< file`, fd or group redirect replaces (`echo '{…}' | gh api
graphql -F query=@- < m.graphql`); a `printf` format with conversions (`merge%sPullRequest`); an
outer-shell expansion inside a nested script's single quotes (`bash -c "gh api graphql -f query='$Q'"`); a
whole field or argument from an expansion (`-f "$X"`, `$FLAGS`, `"$@"`) beside a readable document; and a
tool the shell names indirectly or another client (`$(echo gh) api …`, a script file, `curl` with `gh auth
token`). Raw `git push` has the same limit. Judging the argv and stdin that run is #1035. Every host run these
decisions (`test/workit-core/raw-gh.test.ts`). Keep the
classification string-only: hook latency is guarded by the bundle size test
and the Codex entry-size test in `test/workit-core/hooks/bundle.test.ts`.
`src/hooks/steering.ts` (`agentSteering`/`roleSteering`) is the one source
for how a role runs git: the SubagentStart text and the nudge set both read
it, so a Workit implementer or judge, already told at start, gets no git
nudge. Every `workit …` a hook text suggests must exist in the CLI registry
(`test/workit-core/hooks/steering-reachability.test.ts`).

`src/hooks/skill-load.ts` (same hosts, same fail-open rule) records `skill.loaded`
rows for `workit-retro`; per-session marker state stays in `src/hooks/session-marker.ts`
(also the once-per-kind raw-git nudge throttle), with nothing written outside a Workit
workspace. `ytrack-guard` (`src/hooks/ytrack-loader.ts`) is lazy-loaded as its own chunk
only on YouTrack-configured workspaces when a command mentions `ytrack`.

`src/hooks/stop.ts` is the one stop policy: ledger and local git facts only
(no forge call), at most one continue per turn, never in a subagent or when
the last message asks the user a question. The CI obligation reads the newest
`pr.status` row (`pr`, `branch`, `head`, `checks`), which `workit pr status`
and every `workit ci wait` poll append when the PR's checks summary changed
(`recordPrStatus` in `forge/report.ts`).

The acting session comes from `src/host-session.ts`: `WORKIT_SESSION_ID`, else
the host's shell variable (`CODEX_THREAD_ID`, `OPENCODE_SESSION_ID`).

`realHostSession` classifies the shell's session: `derived` (the host's own
variable), `declared` (`WORKIT_SESSION_ID` under a `WORKIT_HOST`, Claude
Code) or `none` (CI, a plain terminal). Before an independent verdict
is recorded, `sessionClaimRefusal` checks the claimed session (env,
`--session`, or the base of `--as`):

- First, whatever the host (`none` and `cli` included): an id the issued
  registry holds with a token hash needs that token (`unbound_session`). The
  registry decides, not the environment, so clearing the host variables
  proves nothing (#975).
- `none`: otherwise accepted; `--session X` and `WORKIT_SESSION_ID=X` are one rule.
- The shell's own session. Under any declared `WORKIT_HOST`, a
  `<lead>:<x>` is accepted only if it was issued.
- `<lead>:<real>` where the host sets the variable.
- `<real>:<agent id>` only if issued.
- An issued id whose record holds a token hash only with that token
  (`--token`/`WORKIT_SESSION_TOKEN`, `unbound_session` otherwise).
- With `flag` (`--session`) on a host, only an issued id. A `--session` naming
  the shell's own derived session (OpenCode, Codex: alone or as
  `<lead>:<it>`) is a no-op, accepted and read as the shell's session (#427);
  a declared session (Claude Code) is still refused as `session_flag`.

The global `workit --session <id>` runs the same check before any verb, with
the verb's `--token` or `WORKIT_SESSION_TOKEN`; a read verb is not exempt (it
needs no `--session`). A `WORKIT_SESSION_ID` a ledger write acts as meets the
`--session` grammar (ASCII `[A-Za-z0-9_.:@/+-]`, 1-128), so a lookalike id is refused.

`workit git commit` runs the same check on its acting session and refuses an
issued id (`judge_session`). The gate (`ledger.ts` `sessionTrust`) re-checks
recorded rows: `unissued_session`, and `unbound_session` for a token-backed id
whose row lacks `sessionBound: true`, whatever host recorded it (`cli` rows too).

"Issued" means the SubagentStart handler (`handle.ts`, Claude Code and Codex
judges) recorded the id it gave with `recordIssuedSession`, which also mints
a random token: the handler puts it in that subagent's context only, and its
sha256 goes to `<state>/issued-tokens/<lead hash>/<id hash>`, written
exclusively (`wx`: an id is issued once, a replayed SubagentStart gets no
token). The record file carries `workit-issued-sessions/3`. A lead with any
token hash needs one for every id (sticky: an old hook that rewrites a record
in `issued/` cannot unbind it), and a migrated in-repo record never replaces a
per-user one (`COPYFILE_EXCL`). Each id is one
file under `<state>/issued/<lead hash>/` (the per-user state dir, so it holds
across every repository the lead delegates to), at most 64 per lead, and the
write fails open. Ids that 8.10-8.12 hooks wrote into a repository's
`<store>/hooks/issued/` move there the first time workit reads that store. `childSessionId` builds the `<lead>:<child>` shape.

The registry is read from the state dir a host's hooks pinned for the checkout,
never from the env of the `workit` call (#980): SessionStart and SubagentStart,
whose env is the host's, write that dir to
`<git common dir>/workit/ledger/issued-registry` (the ledger dir, guarded like
the ledger), and `issuedBinding` and `issuedTokenMatches`, so the record-time
check and the gate, read `issued/` and `issued-tokens/` under it. A call run
with another `WORKIT_STATE_DIR`, `XDG_STATE_HOME` or `HOME` therefore reads the
same registry, and a registry an agent built under another dir counts for
nothing. Under the test run marker, a hook pins only a checkout inside the OS
temp dir (compared after `realpath.native`, so Windows 8.3 names match).

L (known residual): a checkout no hook has touched has no pin and reads the
env's state dir.
That is a folder outside git, and a repository a lead in another one reviews
only through `--cwd` (#294: its SubagentStart ran in the lead's checkout, so
it pinned that one, not the reviewed one) until a session starts there.

The OpenCode plugin sets that shape in a child's shell:

- OpenCode: `v2/shell-session.ts` correlates `shell.hook("create.before")`,
  which has no session id, with the shell tool's `execute.before` by command
  text. It runs before OpenCode's tool callback sets `OPENCODE_SESSION_ID`
  (opencode v2.0.28 binary: `env.OPENCODE_SESSION_ID=B.sessionID` after
  `trigger("shell","create.before")`).

An OpenCode child without a Workit worker may record evidence and findings
under its derived id (`v2/child-identity.ts`). Everything else still needs a
validated worker.

## Host parity

Hosts are tiered by real use (2026-12-07 direction review). Claude Code and
OpenCode get every workit feature through their native mechanism, TUI and
desktop. Codex and Antigravity get skills, the CLI and AGENTS.md; a feature
that needs more records its limit in this table, or for Antigravity in
[its own](#antigravity-and-t3-code). Cursor and Pi were removed in
Workit 3: `workit upgrade` removes an existing install of either, and
`workit uninstall --hosts=cursor|pi` still works on a leftover. A host moves up at about 10
real sessions a month. What a hook may deny is set by the
[threat model](../specs/threat-model.md). Check host capabilities against the installed host package or its
docs, never against workit's own descriptors.

A descriptor's `events` say what workit **registers** on that host. An event
marked `native` or `partial` must be registered in the host's hooks config
(Claude Code, Codex, Antigravity) or plugin source (OpenCode), and a hook-process
host registers nothing its descriptor does not map. Guard:
`test/workit-core/hooks/descriptor-drift.test.ts`. A hook the host offers but
workit does not register yet is marked `none` there and listed below as
missing.

Node floor (#424): the Claude Code and Codex hooks are separate processes. Where
Node runs them (after Rust and the compiled program, see
[compiled.md](compiled.md#hooks-and-mcp-servers-without-node)) it is the one on `PATH`, and a repo pinned to Node 16/18/22 by a version
manager puts an old Node there. Each launcher reads the minimum from its own
package's `engines.node` (an unreadable minimum never blocks). Only below it
does anything extra run, so a current Node costs nothing. The launcher then
looks for a Node that meets the floor (`core/node-resolve.mjs`: carried as a
byte-equal copy in `claude-code/bin/` and `codex/bin/` (the
MCP launcher), imported into the Codex hook bundle; a test holds the copies equal) in this order: (1) `WORKIT_NODE`;
(2) the absolute `process.execPath` that `workit setup` or `workit upgrade`
recorded in `<state dir>/node.json` (the state dir from `core/workit-paths.mjs`,
whose byte-equal copy sits beside each launcher, so `WORKIT_STATE_DIR` and XDG
apply; see [file locations](file-locations.md)), when it exists and was >= the floor;
(3) a directory-listing scan (no spawning, at most 200 entries per root) of
fnm (`$FNM_DIR`, `~/.local/share/fnm`, `%APPDATA%/fnm`), nvm (`$NVM_DIR`,
`~/.nvm`, nvm-windows `%NVM_HOME%`), volta, mise and asdf installs, highest
version wins. A hit re-runs the same launcher on that Node with stdin, stdout,
stderr and the exit code passed through; `--again` as its last argument
stops a second hop. With no hit the hook fails open (`{}`, exit 0) with
`[workit] <Host> hook unavailable: needs Node >=24, found <v>` on stderr, and
a `SessionStart` answers once with context that the hooks are off (Claude Code
and Codex `hookSpecificOutput.additionalContext`);
other events stay quiet. The launcher code stays on Node 16 syntax and
`node:` builtins (a test runs it under the oldest installed Node when there is
one, else checks the source for newer syntax). The Claude plugin's `bin/workit`
shim does the same in POSIX sh when the PATH node is below 24. `workit doctor`
row `hook_node` reports which Node the hooks run on (pass: PATH node; info: a
recorded or scanned one; warn: none, hooks off), and the `no_session` unblock
hint names it as a likely cause. `WORKIT_HOOK_NODE_VERSION` overrides the
found version (tests, only in a checkout). OpenCode hooks run in-process in the host's own
runtime, so the `PATH` Node does not apply to them. The Codex MCP entry
(`.mcp.json`) starts `bin/launch-mcp`, and that without the compiled program `bin/launch-mcp.mjs`, which does the same re-run for
`dist/launch-mcp.js` with stdio inherited (stdout stays pure JSON-RPC); with no
Node 24 it writes one stderr line and exits 1.

Owned CLI (#648): host launchers run bundled code and spawn `workit` only for
session teardown (`hooks/teardown.ts`, the CLI located the same way), but the
agent's shell runs whichever `workit` is first on `PATH`, and a stale global
copy can sit ahead of the owned launcher. `core/cli-locate.ts`
picks the CLI in one order: the owned launcher `<install root>/bin/workit`
(only when it carries the launcher marker), else the owned `current` entry run
by node, else a bundled CLI the caller names, else plain `workit` from `PATH`
(setups older than the owned install; `workit doctor` row `cli_installs` names
the fix). `useOwnedWorkitCli()` applies it to a process's env: the launcher's
`bin` first on `PATH` (moved there, never duplicated; `Path` and `;` on
Windows) and `WORKIT_CLI` naming it; with no owned install the env is left as
is. Its install root is the one copy: `workit-cli/src/install/paths.ts`, the
writer, re-exports it. Per host: the "Owned CLI on the agent's PATH" row.

N = native, P = partial, X = missing (the host has a mechanism workit does not
use yet), L = host limit (the host has no mechanism for it).

| Feature | Claude Code | OpenCode | Codex |
| --- | --- | --- | --- |
| Session-start contract | N `SessionStart` | N per-call `session.hook("context")` (no start event); a `claude-agent` model gets it as the next row says | N `SessionStart` |
| Context on OpenCode's `claude-agent` provider (`createClaudeDelivery`, `v2/injection.ts`) | n/a | N, measured live on opencode 2.6.6 and 2.6.7 for a lead and a child: that provider's own context hook copies the system parts into `event.options.claudeCodeInstructions` before a plugin's hook runs, so a later `event.system` push is dropped. The plugin appends one copy of the contract, task context, worker context, worker and standing orders and verdict line to that option, frozen per session, because a changed text restarts the Claude process. A later change goes once as a synthetic message (`metadata.source: "workit"`, `delivery: "steer"`, `resume: false`): with a prompt that steers an idle session (OpenCode promotes both together, so no extra model call), or after a tool call for everything but the task context. It waits for the next of those when the prompt is queued, arrives during a run or follows a staged undo, because the message could then run as its own turn or be deleted. An undo that removes such a message freezes a fresh copy. A send is waited on for at most 2 s; a rejected one is sent again with its notes. The history offer, spawn, usage-limit and stale-source notes and the skill nudge go the same way; the offer, the switch after a usage limit and the model set on a spawn are not sent while the history has the same words (`metadata.notes`). Compaction, a model switch or a plugin reload also freezes a fresh copy (no `<workit-model-switch>` block). A request without that option (every other provider) takes the `event.system` path. L: the option is internal to OpenCode, not a documented API; the skill nudge and notes of a first prompt wait when the session names no model yet; a queued prompt whose turn calls no tool runs without the change | n/a |
| Per-turn task context | N `UserPromptSubmit`, resent on change (core) | N every agent-loop call; on `claude-agent`, resent on change at the next prompt | N `UserPromptSubmit`, resent on change (core) |
| Skill-load recording | N | N | N (`SKILL.md` reads) |
| Branch policy / raw git deny + nudge | N `PreToolUse` | P: deny via permission effect; L: the nudge rides the result | N `PreToolUse` |
| Raw delivery grant deny (#589: raw `git push`, tag push, `gh\|glab` PR/MR create/edit, release, merge, and `gh\|glab api` ref writes (#1027) against the target's grant; `hooks/raw-git.ts` `grantRefusal`) | N `PreToolUse` | N permission `evaluate` | N `PreToolUse` |
| Live-session guard (#274): a note beside the write, once per session and checkout, never a refusal (#1514) | N `PreToolUse` (edits and shell); owner pid = the hook's parent process | N permission `evaluate` (edits and shell); owner pid = the server process, which runs every child session | N `PreToolUse` (`apply_patch` and shell); X: a per-command `workdir`, if the payload carries one, is not read |
| Issued-registry guard (#292): agent writes under `<state>/issued*` and `<state>/approvals/` (host-approval requests and grants) | N `PreToolUse` on edit tools and shell writes (also under `workit check -- bash -c`) | N permission `evaluate` (edits and shell) | N `PreToolUse` on `apply_patch` and shell; L: `write_stdin` and specialized shell paths are not interceptable |
| Hook-denial count ([events spec](../specs/events-db.md#hook-denials)): each deny writes one numeric line (`<epoch ms> <host id> <rule id>`) into a per-burst file `<state>/hook-denials/<ts>-<pid>-<rand>.jsonl` (`hooks/deny-spool.ts`, no store import); the next CLI run imports it into `<state>/workit.db` with `INSERT OR IGNORE` (legacy `<state>/hook-denials.spool*` is still drained). The ledger guard denies an agent's write to `workit.db*`, `threads.db*`, `index.db*` and the spool | N `dispatchHook` | N permission `evaluate` and `execute.before` (`v2/permissions.ts`); a subagent launch only when Workit refuses it, never an internal exception | N `dispatchHook` |
| Heavy-command gate (#325, ruling mvid5onk) | N `PreToolUse` after every Workit gate: one simple heavy command (output shaping is not a chain: any redirects and one trailing `\| grep …` filter stay outside the wrapped command; a trailing `[2>&1] \| tail\|head …` is dropped, since piped the exit code would be the filter's (#912): `bun test 2>&1 \| tail -50` becomes `workit check --heavy -- bun test`) gets `updatedInput` `workit check --heavy -- <cmd>` (it waits `--wait`, else `resources.wait`, 30 min by default) with no `permissionDecision` (claude 2.1.306 applies it, then its own permission flow), except under auto mode, where it is denied with `Retry as: workit check --heavy -- <cmd>` (#908); a real chain (`&&`, `;`, several heavy parts) runs with a note that names each heavy part's lease command (#1514), and one with a dev server is denied; a command a deny/ask rule names, or one only a `workit` allow would cover (not under `bypassPermissions`), runs as typed, with no note (#429). Rules read: managed-settings.json, `$CLAUDE_CONFIG_DIR`/`~/.claude/settings.json`, project `.claude/settings.json` and `settings.local.json`. L: `--settings`, `--allowedTools`/`--disallowedTools`, SDK `canUseTool` and server-managed policy are unreadable | N `execute.before` runs the permission hook's gates on the original, then rewrites one simple heavy command to `workit check --heavy -- <cmd>` (before the shell-session correlation notes it); `permission.evaluate` keeps the note for an allowed chain with heavy parts, shown on the tool's result (`showNotes`), and denies one with a dev server (ask and deny stand). Rules read: global, project and `.opencode/` `opencode.json(c)` up to the git top, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`: the V2 `permissions` rules whose `action` pattern matches `shell` and every `agents.*.permissions` (#869), and the deprecated V1 `permission.bash`/`shell` and every `agent.*.permission` | X: `PreToolUse` supports `updatedInput` rewrites (learn.chatgpt.com/docs/hooks), unused here; it denies one heavy command (shaped as above) with the exact `workit check --heavy -- <cmd>`; a chain runs with the note, one with a dev server is denied. Rules read: `~/.codex/rules/*.rules` and project `.codex/rules/*.rules` (`prefix_rule`); a rule it cannot parse means pass through. `workit setup` allows `workit check <test|lint|typecheck|build|format|docs>` and `workit lock status|wait` here and in Claude Code (never `check --`) |
| Exit-code verbs survive a pipe (#912, #1048, `workit-cli/src/main.ts` `exitAnswer`): a Workit verb whose exit code is its answer (`ci wait`, `check`, `pr merge`, `release …`, `verify-delivery`) ends a non-zero exit with one stderr line, `workit: error: <what it did not do> (<reason>, exit N)`, `--json` included (stdout stays one JSON document), so `\| tail` or `\| head` on stdout cannot hide it; no hook denies the pipe | N: the CLI prints it | N | N |
| Dev-server routing and RSS notice (#328; `core/heavy.ts` `serverCommand`, `hooks/heavy-gate.ts`, `hooks/server-gate.ts`): a raw dev server (`ng serve`, `vite`, `next dev`, `npm start`/`run dev`, `docker compose up` without `-d`; through `npx`, `pnpm exec`, `yarn workspace`, `make`, `nx`, `bundle exec`) is routed to `workit run --bg -- <cmd>` like a heavy command (it wins over the lease: `docker compose up --build`); a chain is denied with the split; a deny/ask rule naming it, or an allow covering `workit` but not the command, leaves it as typed (#429). `workit run --bg` is never an allowed verb (decider ruling A); `workit ps` and `workit stop` are. The gates (raw git, branch policy, the before-write gate) judge `workit run --bg -- <cmd>` as if `<cmd>` ran raw. A process past the memory ceiling leaves `<state>/procs/notices/<session>.json`; the owner session's next hook takes it (renamed, then read: said once) | N `PreToolUse` `updatedInput` with no `permissionDecision`, as for heavy commands (under auto mode a deny with `Retry as: workit run --bg -- <cmd>`, #908); the notice rides `additionalContext` on the next tool call (the launcher fast path loads the runtime while a notice file exists) | N `execute.before` rewrites the command; `permission.evaluate` denies an allowed chain; P: the notice rides the session's next shell result (X: the session context hook would carry it); L: a child session's processes are owned by `<lead>:<child>`, whose notice its shell result does not take | X: `PreToolUse` supports `updatedInput`, unused here: denies with the exact `workit run --bg -- <cmd>` (as for heavy) and a chain with the split; the notice rides `additionalContext` (the quiet path loads the runtime while a notice file exists) |
| Background process registry (#328): `workit run --bg`, `ps`, `stop` and `gc --procs` are CLI verbs, so every host gets them through its shell. The owner proof is the host pid from the CLI's process ancestry plus its start time. On Windows a stop goes through the supervisor that holds the child: `workit stop` leaves a stop request it polls for, and it ends the child's tree with `taskkill /T`, then `/T /F` after 10 s. L (Windows, every host): there is no host pid or start time, so rows are listed and never auto-stopped, and with the supervisor gone the stop only reports (no taskkill). RSS notices are written for every host; each host's hook surfaces them (the dev-server routing row). L (every host): a server an MCP tool starts never passes a shell hook, so it is never routed or registered | N: the shell | N: the shell; the owner pid is the OpenCode server process, so its rows outlive a session until the server exits | N: the shell |
| Idle servers and stacks (#1248; `core/procs-activity.ts`, `core/procs-idle.ts`, `procs.ts` `stopIdle`): the host stamps what each session and subagent does (`<state>/procs/idle/sessions/<lead>/<agent>`: `busy` or `idle`, the host pid with its start time, a time; on Windows the pid alone, which only the catch-up reads, never as proof that a process is the same), a per-user `sh`/`awk` watcher counts 30 s looks, and `workit stop --idle` reports or stops (`idleServers` in config.json: `report` by default, `on`, `off`). A row whose session left no stamp is never due. L: Linux only; elsewhere `workit ps` says that it cannot tell and an orphaned server is listed | N: `UserPromptSubmit`, tool hooks and `SubagentStart` stamp busy, `Stop`, `SubagentStop`, `SessionStart` (not after a compaction) and `SessionEnd` idle; a call the launcher answers on its fast path stamps nothing, since the prompt already did. L: an interrupted turn sends no `Stop`, so its session counts as busy until its next one ends or its host exits; the notice rides `additionalContext` | N: `session.execution.*`, `session.step.started` and `execute.before`, a child under its lead; the pid is the server's, so a run a restart cut off does not count; the notice rides the session's next shell result | P: as Claude Code, through its own hooks; L: a subagent's shell is its own thread, so a server it starts has no lead to ask and is never due |
| Automation browsers (#328): `workit stop --session\|--within\|--orphans` and `gc --procs` scan the process table in the CLI, so every host gets it. Owner proof: the browser's own environment (`WORKIT_SESSION_ID` or the host's session variable; Linux only) or a live session's host pid and start time among its ancestors. A browser with no proof is listed as `pid:<pid>`, never stopped. L: Windows lists automation browsers and never stops them. L: macOS cannot read the environment, so a browser whose launcher detached is listed, not stopped | N: the CLI | N: the CLI | N: the CLI |
| Session teardown (#328, `hooks/teardown.ts`): when a host session really ends, its registered processes (its workers' too) stop through a detached `workit stop --session <id> --reason session-end`; at a session start, orphans of dead sessions are reaped through a detached `workit stop --orphans --reason session-start`, at most once per 10 minutes per user (`<state>/procs/reap-at-start.stamp`; an exclusive `.claim` file lets one of two simultaneous starts reap). Only a reason on the host's allowlist ends a session (Claude Code `logout`, `prompt_input_exit`, `other`; OpenCode a deleted session), so a reason a host adds later stops nothing. Both run the owned CLI (`core/cli-locate.ts`), never `workit gc` (decider ruling 8), open no SQLite in the hook, and fail open: a CLI that cannot start leaves no stamp. The detached CLI runs in `<state>/procs`, never the session's checkout, so on Windows it does not keep the checkout busy (#904). The CLI leaves rows held by a keep decision, workspace `cleanup: keep` or a terminal start running and says why in `<state>/procs/teardown.log`. L: on Windows the teardown log records each stop it starts, not the CLI's output. A worker's end (a `<lead>:<child>` id, a subagent) stops nothing: `--session` on a worker id would select its lead's rows, so the lead's end or the reap stops them | N `SessionEnd` (cannot block; registered with `timeout: 10`, above the 8 s hook deadline; claude 2.1.327 gives a SessionEnd hook max(1.5 s, its timeout)): reasons `logout`, `prompt_input_exit` and `other` stop; on `clear` and `resume` the session goes on and its rows stay with the live host pid; the reap on `SessionStart` | P: no exit or start event: `event("session.deleted")` stops a deleted session's processes, and the reap runs on the first lifecycle event the plugin sees after OpenCode starts; the owner pid is the OpenCode server, so a session that ends without deletion leaves its processes until the server exits and the next reap (any host's start) | L: Codex sends no worker id on SessionEnd; its processes are stopped by the next session-start reap after the host exits (codex-cli 0.169.0-alpha.11.1 runs `SessionEnd` hooks, but the payload has no agent id and subagents carry the lead's `session_id` in hook payloads, so Workit does not register it); the reap on `SessionStart` |
| Heavy-check pressure gate (#326): enforced in the CLI lease, so every host gets it through `workit check`. P: Linux reads PSI (`/proc/pressure/{memory,cpu}` some avg10) and falls back to 1-minute load sampling without PSI; macOS samples the load average and Windows samples CPU busy time, so neither has a memory-pressure source. It fails open everywhere a source is unreadable; `workit doctor` names the source on `pressure_gate`, and `resources.pressure: false` turns it off | N: `workit check` | N: `workit check` | N: `workit check` |
| Claude Code host-isolated worktrees (`.claude/worktrees/agent-*`) | N: the host owns the directory. Workit never removes it in merge cleanup or `gc --worktrees`; it is kept as 'a host-owned worktree (.claude/worktrees); the host removes it'. `workit gc --branches` deletes its `worktree-agent-*` branch only once nothing has it checked out and its work is proven on the trunk. The same for the worktrees of T3 Code's threads, whichever host runs in them: `<base>/worktrees/<project>/<branch>`, the repositories of a project that has several below that, and the folders of its setting (`t3WorktreesDirs`); an old `<repo>-wt/<x>` of Workit beside its project is Workit's there too | N: no host-owned worktree dirs; the sweep is CLI-side | N: no host-owned worktree dirs; the sweep is CLI-side |
| Hook deadline under load (#309); each host's deadline sits below its own timeout (`HOST_DEADLINES`; `WORKIT_HOOK_DEADLINE_MS` overrides all in a checkout, for tests) | N: `hooks.json` timeouts 15 s (prompt, tool, subagent) and 20 s (`SessionStart`, `Stop`); deadline 8 s, 16 s for `SessionStart` and `Stop`; past it the hook answers `additionalContext` naming the skip, except a `PreToolUse` that starts before the 12 s hard limit (`HOST_HARD_LIMITS`): it is still judged, bounded by 12 s, and recorded `late`; past 12 s a call only the hook gates is denied unjudged (`hooks/deadline-class.ts`), in the launcher before the runtime loads | L: in-process plugin, no host timeout to beat (the server awaits the hook); no deadline applied | N: `Stop` `timeout: 20`, deadline 16 s; unset hooks keep Codex's default timeout (600 s per the Codex hooks docs, not read from the binary), deadline 45 s |
| `cd <dir> && workit …` normalised to `workit <verb> --cwd <dir> …` (#388, #297, `hooks/cwd-normalize.ts`) | N `PreToolUse` `updatedInput`, no `permissionDecision`, so `Bash(workit <verb> *)` matches; under auto mode the `cd` compound is denied with `Retry as: <the --cwd call>` and the verb-first reorder is skipped (the call runs as typed, #908); the verb goes first for an allowed verb and the whole call for one in `WINDOW_PREFIXES` but `approve` (`workit grant set --cwd <dir> …`; else `workit --cwd <dir> …`), and a plain `workit [--json] --cwd <literal dir> <allowed verb> …` is reordered the same way (`--session` before the verb is left alone); only `cd <literal dir> && workit … [2>&1] [\| tail\|head\|grep …]`, anything else (`cd $VAR`, `cd -`, `;`, `\|\|`, another segment) runs as typed; a heavy-gate rewrite wins (a workit command is never heavy itself) | N: the shell hook already strips the `cd` | X: `PreToolUse` supports `updatedInput` (learn.chatgpt.com/docs/hooks), unused here: nothing is rewritten, the contract text (`workit <verb> --cwd <dir>`) carries it; only a call that asks in a window is denied, naming the form its rule matches |
| `npx -y @workit-dev/cli …` run as `workit …` when `workit` is on PATH (#816, `npxWorkit` in `hooks/cwd-normalize.ts`) | N `PreToolUse` `updatedInput`: rewritten to the `workit …` call (then verb-first and `--cwd`; under auto mode denied with `Retry as: <that call>`, #908), judged by every gate as that call; a `workit approve` through npx is denied naming the plain call, the one the host records | N: the shell hook rewrites the command | L: the hook cannot rewrite here: denied naming the exact `workit …` call |
| No Bash rewrite under auto mode (#908, `hooks/handle.ts` shell.pre): Claude Code's auto mode refuses a call whose input a `PreToolUse` hook changed after its classifier reviewed it, so each rewrite (the `cd` compound, the heavy lease, the dev-server route, `npx @workit-dev/cli`) is a two-line deny there: `workit <gate>: <what>.` then `Retry as: <the rewritten call>` | N: `permission_mode: "auto"` in the payload turns each rewrite into that deny; any other mode rewrites as before | N: the plugin rewrites in process before OpenCode's permission check; no classifier reviews the original, nothing to refuse | N: the hook never rewrites (it already denies with the exact call) |
| Host permission setup (#297, `admin/host-permissions.ts`; verbs in `hooks/delivery-verbs.ts`). L on every host: an allowed `workit git …` runs the repo's git hooks and config (husky, `core.hooksPath`, `core.sshCommand`) unprompted | N: `workit setup` merges `Bash(workit <verb> *)` allows, `ask` rules for bypass flags (second layer), `autoMode.environment`/`allow` lines and `env.CLAUDE_CODE_SHELL` into the user `settings.json` (never managed settings); the user-only calls (`WORKIT_USER_ONLY`: `release notes approve`, `grant set\|raise`, #615; `ledger void`, #759; `approve`; `setup`, `uninstall`, `install` and `workspace seal` as whole verbs, `--preview` and `--dry-run` included) ask the user in a window themselves (`WINDOW_CALLS`, `person-window.ts`) and refuse without one, so a refresh drops the `ask` rules Workit wrote for them and setup allows them (`WINDOW_PREFIXES`; not `approve`, which the hook asks on; not `workspace add\|set\|rm`, which write some settings unasked); the others get `ask` rules anchored at the verb (ask beats allow, also in auto mode; a `Bash(workit * …)` glob reads quoted text too, so it asked on a call that only mentioned the words, and a refresh drops the ones Workit wrote, #759) and the auto-mode text names them as not covered; an upgrade replaces the old text; the `PreToolUse` hook also answers `ask` for a user-only call with global options before the verb or behind a wrapper (`env -u CLAUDECODE`, `AI_AGENT=1`, `command`, `cd x &&`; `userOnlyWorkitCall`), which the launcher sends to the runtime by the gate's own first test (`mayRunUserOnly`: the word `workit` and a user-only first word anywhere, backslash-newlines joined and quotes and backslashes removed, or `workit` with a `$'…'`/`$"…"` spelling), and answers `permissionDecision: "ask"` for a workit call whose parsed words carry a literal bypass flag before `--` (`workitBypassFlag`; a word with an expansion is not read, L: `${F:---unverified}` is not asked, the merge grant and `--reason` gate it), and puts the verb before `--cwd`/`--json` so the rules match. L: plugins cannot ship permissions; a hook `allow` is still classified in auto mode. Auto mode (W2.12): the `Bash(workit <verb> *)` allows in `permissions.allow` cover the verbs in `WORKIT_ALLOWED_VERBS` (`git`, `pr`, `ci`, `stack`, `release`, `task`, `ledger`, `finding`, `decision`, `worker`, `verify-delivery`, `doctor`, `help`, `ps`, `stop`, `away`) plus `workit check <name>` and `workit lock status\|wait`, and the one `autoMode.allow` line (V8: C17's V4 with the #882 scopes, `issue close` included; since #1013 also on another checkout by `--cwd <dir>`, whose covering workspace's grants the CLI reads (`requireGrant` on that checkout), and the author's `--self` and a hook-issued verifier's or reviewer's `workit ledger verdict`, with `ledger void` still not covered) names the grant-gated delivery verbs (`workit git push` of a branch the session created or the workspace allows, `--force-with-lease` only on the session's own branch; `workit pr create`; `workit pr edit\|ready` on the session's own PR; `workit pr merge\|reply\|resolve`; `workit release`; `workit issue create\|comment\|close` with no `--repo` or a `--repo` under the workspace's own forge owners or listed in its `externalRepos`) as authorized by the user's grants, naming only workit calls (never raw `git` or `gh`; the CLI enforces each grant and, since #882, the own-PR and issue-owner scopes: `pr edit\|ready` refuses another author's PR without `--others-pr --reason`, and `issueTarget` refuses a write to a `--repo` outside the workspace's owners that `externalRepos` does not list; L: the branch scope is guidance for the classifier, not a CLI check; the text names `--others-pr` and `workit workspace set` of remotes or externalRepos as not covered), and the `autoMode.environment` line names `workit` as the user's delivery CLI; neither covers the user-only calls or a bypass flag. Setup and upgrade replace an earlier exact Workit line (`PRIOR_ENTRIES`) in the consent diff; a line that starts `Workit-gated delivery:` but matches no shipped text is the user's edit: kept, the current line not added, one setup note. An upgrade refresh does not add the current line when the user deleted the earlier one Workit offered (`removedAutoAllow`); `workit setup` does. L: `workit issue` is not in `WORKIT_ALLOWED_VERBS`, so outside auto mode it still prompts. L on OpenCode and Codex: no auto-mode classifier to brief, so their allow rules alone decide the granted verbs. A hook that rewrites a call (`updatedInput`) is classified again, and auto mode refuses it ("a hook changed this call's input"), so under auto mode no Workit hook rewrites a Bash or Agent call: it denies with the exact call to send (#908) | N: no allow rule is written (the native deny patterns are the next row); `permission.evaluate` turns an `ask` into `allow` when every resource is only allowed Workit calls (never a user-only call, #615) with no expansion before `--` (the one place a Workit hook answers allow; config `deny` wins first), and turns a config `allow` of a user-only call (`userOnlyWorkitCall`, any wrapper or global option) into an `ask` naming it (U: unverified that a live OpenCode honors a plugin's allow-to-ask downgrade) | N: Workit-owned `rules/workit.rules`, flat `prefix_rule` per verb, plus a `prompt` rule for each user-only call (#615) that is not in `WINDOW_CALLS`; those are allowed, since Codex's Linux sandbox denies `connect` to the screen's socket (measured with codex-cli 0.180.0-alpha.5.1: zenity ends with "Failed to open display") and a call with an `allow` rule runs outside it, where the window opens. the `PreToolUse` hook denies a user-only call (not the plain form of a `WINDOW_CALLS` one where a window can open) whatever global options or wrappers precede the verb (`userOnlyWorkitCall`), and the hook entry loads the runtime for any text the gate's first test passes (`mayRunUserOnly`). L: a prefix rule cannot see a later bypass flag or a `--cwd` before the verb; it matches argv words from the start, so a user-only call named only in an argument's text never prompts |
| Native deny rules for the guarded paths (#820, `admin/host-permissions.ts` `nativeDenyEntries`; doctor `native_deny`): `<state>/issued*`, `<state>/approvals/`, the account config's `workspaces.json` and `workspaces.json.seal`, from the setup's env (each dir as written and through its links); they hold when the hook runtime fails to load. `workit setup`/`upgrade` write them in the permission block after the same consent, a refresh drops the ones the ownership record says Workit wrote for a path that moved, `workit uninstall` removes exactly them | N: `permissions.deny` `Edit(//<abs>/issued*)`, `…/issued*/**`, `…/approvals`, `…/approvals/**`, `…/workspaces.json`, `…/workspaces.json.seal` in the user `settings.json` (claude 2.1.323: `//` starts an absolute path, the rule content is gitignore-style; `Write`, `Edit` and `NotebookEdit` share one `edit` permission check, so an `Edit` rule covers all three; with `sandbox.enabled` the `Edit(...)` deny paths join `sandbox.filesystem.denyWrite`, so sandboxed `Bash` and the interpreters it runs are denied too); doctor reports `sandbox on\|off` from the user settings. A dir's `*`, `?`, `[`, `]` are backslash-escaped and each parenthesis is written `[(]`/`[)]`, the spelling claude 2.1.323's rule check suggests ("Ambiguous `\(` or `\)` beside an unescaped parenthesis"). U: the `//C:/…` form on Windows | N: V2 `permissions` rules `{"action": "edit", "resource": <abs>, "effect": "deny"}` appended to the global `opencode.json` (`$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`; opencode 2.2.7 matches an `edit` resource outside the project as its absolute `/` path, `*` crosses `/`; opencode 2.3.0, measured with `opencode debug agents` on a scratch home (#869), resolves each agent's rules as one ordered list: the built-in defaults, then a deprecated V1 `permission` block translated (`bash` → `shell`), then the global `permissions`, then `agents.<id>.permissions`, and the last match wins, so Workit's rules go after the user's and beat a V1 `permission.edit` allow). The `permission.edit` patterns a Workit before #869 wrote (the ownership record names them) move to `permissions` on setup or upgrade, in one reported line; a user's V1 entry stays, an empty V1 container Workit created goes, and uninstall still removes the V1 ones. Doctor counts rules in either shape; ones only in `permission.edit` are info with the setup command. Setup leaves the file untouched (and says so) when `permissions` is not a list or only an `opencode.jsonc` exists, and doctor names the hand edit in `permissions` instead of the setup command. Paths are written as is: OpenCode escapes every regex character but `*` and `?` (`i2`), so `(`, `)`, `[`, `]` stay literal. L: a `*` or `?` in a dir name cannot be escaped, so it widens the rule (it still covers the path); no OS sandbox; the `bash` tool is not covered; a project config's later `edit` rule can override (last match wins) | L: no path deny that holds across the user's permission choice (codex-cli 0.167.0-alpha.4.1; two attempts). Rules files have only `prefix_rule`, `network_rule` and `host_executable`: argv-prefix matches, no path rule, and a matching `allow` runs the command outside the sandbox. `requirements.toml` is read only from `/etc/codex`, MDM or the enterprise layer (one in `CODEX_HOME` is ignored) and its only filesystem field is `permissions.filesystem.deny_read`. `sandbox_workspace_write.writable_roots` is an allowlist. A `[permissions.<name>]` profile can mark a path `read` under a writable root, but only as the profile `default_permissions` selects: an added profile nobody selects does nothing, and with neither `default_permissions` nor `sandbox_mode` set it stops Codex loading (``config defines `[permissions]` profiles but does not set `default_permissions` ``); a profile cannot extend `:danger-full-access`, a glob (`issued*`) takes `deny` only, and a sandbox refusal can still be approved by the user or bypassed by an allow rule. Workit writes no profile and does not switch the user's; the `PreToolUse` hook stays the guard. Doctor reports `sandbox_mode` and warns when it is `danger-full-access` or a writable root holds a guarded path. U: bwrap enforcement of a `read` entry was not exercised (the test host blocks unprivileged user namespaces).|
| `workit feedback` upstream report (#777, `verbs/feedback.ts`; contract line `FEEDBACK_LINE` in `core/methods.ts`; `feedback` in workspaces.json; spellings in `askedWorkitCall`, `hooks/delivery-verbs.ts`) | N: contract line via `SessionStart`, hidden under `feedback: "off"`; `Bash(workit feedback*)` ask, and `PreToolUse` asks on every spelling (an env prefix, a global option such as `--session=<id>` before the verb, `npx`/`bunx @workit-dev/cli`, a shell's `-c` script behind `env`/`sudo`/`timeout`/`nohup`/`command` or not, `eval`, or a substitution) | N: line in the system context for the session's directory, hidden under `off`; V2 `permissions` shell ask rules (`workit feedback*`, `workit --cwd * feedback*`, `workit --json feedback*`) after the user's rules; not an allowed verb, so the plugin never allows it | N: line via `SessionStart`, hidden under `off`; `prompt` rule `["workit", "feedback"]`; `PreToolUse` denies a spelling the rule cannot see and names the plain one |
| Session id without an env prefix | N: none needed | N: shell env set by the host | N: `CODEX_THREAD_ID` |
| Raw commit recording | N `PostToolUse` | N `execute.after` | N `PostToolUse` |
| Branch-scoped worker assignment gate (#316) | L: no launch gate; a subagent is not tied to a worker assignment | N: an agent Workit does not ship (`general`, `explore`, a user's own) runs without an assignment, row or worktree hold, with or without a `WORKTREE:` line, and continues by `sessionID`; it binds a waiting worker only when its prompt names it outside quotes: a `BINDING:` line of a waiting one, a `WORKER: <id>` line, or, for exactly one free worker, a `WORKER: <slice>` line or its whole objective as a line. L: such a child is no worker to Workit's tools, but `workit git commit` checks no worker row on OpenCode. For the `workit-*` agents `execute.before` binds a launch to the current branch's task; one unlaunched worker left on another task is rebound to it (assigned there, cancelled with a reason naming both tasks, and only once nothing refuses the launch); anything ambiguous is denied with a branch-scoped hint; an implementer launch that names a Workit worktree (its `WORKTREE:` line, or a planned slice whose worktree is made) needs no assign call: with no assignment evidently for it, Workit assigns the worker from the plan's slice or the launch's description and binds it; any other launch with no worker names the exact `workit_worker` assign call, filled from the launch, the `workit fanout worktree create` call for an implementer, and the running workers it could continue. A `workit-implementer` launch in the main checkout that names no worktree stays refused: assigned from its own description it would write beside the lead with no worktree to hold. A worker whose stop is not known (`cancelling`, `unknown`) refuses launches of Workit's agents, not of others. A `workit-verifier`, `workit-reviewer` or `workit-decider` launch needs no assignment (#1150, #1244, as on Claude Code): it binds only a reviewer assignment (a decider only one its prompt names), never an implementer's, else runs as a judge and continues as a native child; so does one whose prompt names an implementer that is being launched, or that comes while every reviewer assignment is being launched | L: no launch gate |
| Launch-to-assignment binding and concurrent launches (#640) | L: no launch gate; a subagent is not tied to a worker assignment | N: several `subagent` calls in one turn run concurrently (OpenCode 2.2.5 runs them in parallel; `test/opencode-v2` "concurrent subagent calls complete in one turn"). `execute.before` reserves, per call id, the free assigned worker the prompt is for (`v2/launch-match.ts`): a brief's `BINDING:` line (#1205, `core/lineage.ts`) checked against this store's repository and the current branch's task and matched by worker id or slice name only and winning over a conflicting `WORKER:` line (ruling in the PR; a worker another call is launching: refused with the wait-or-cancel call; no worker named: refused with the assign call; a judge launch then runs as a judge), else a worker id in the prompt (`WORKER: <id>`), else the assignment whose objective, stopping condition or a scope path holds the prompt's `WORKER: <slice>` name (the line `workit fanout worktree create` prints; also `fanout brief <slice>`, and a race attempt's `<slice>+try<n>` as `<slice>`) as a whole word (`w5-a` never matches `w5-ab`), else the assignment whose objective or scope paths the prompt carries (the same brief assigned twice: the newer one), else the one its role (`ROLE:` line or agent type) picks; a launch that names a Workit worktree binds only an assignment evidently for it (its id, recorded worktree, slice name, objective or scope paths), else an implementer gets its own; an implementer's worktree is kept as a `WORKTREE:` line in the row's scope description, and an implementer launch or continuation on a worktree a live implementer holds is refused, naming that worker (every other role only reads there and never holds it); a `WORKTREE:` or `WORKER:` line inside a code fence or a `>` quote is not the launch's own, and a worker named by id that is recorded on another worktree is refused with both paths; an open launch is also written on its worker's row (a `LAUNCHING:` line in the scope description, removed at the start), so a reloaded plugin still holds the worktree and binds the call's child, for at most 10 minutes; a worker Workit assigns gets that line in the same write, and a start that could write only half of the row still holds the worktree by it; a launch that OpenCode fails before a child was seen lets go at once (a worker Workit assigned for it is stopped, one the lead assigned is assigned again), and its child, if it still appears, binds only while nothing took its place (L: otherwise it stays without a worker, which Workit's tools refuse, but its session is not ended; two OpenCode server processes that launch on one worktree at the same instant can both pass); a refusal has under 600 characters (with worktree paths of common length), at most 40 of an objective, and names at most three workers, by id, then a count; a launch that fits several equally is refused before anything is recorded, naming the exact `WORKER: <id>` line to add for each (and the prompt's own `WORKER:` name when it matched none), and a prompt naming a worker another call is launching is refused. The child binds by its call's result, which names it; before that, at `session.created` only when exactly one launch that can still be open fits its title (OpenCode titles the child with the call's `description`; a title Workit made unique also counts as the lead wrote it, since another plugin can put it back) and agent, counting every launch of that lead: with a worker, without one, and failed ones for 10 minutes. While a launch from before the plugin started has its `LAUNCHING:` line on a row and no result, however old, `session.created` binds nothing for that lead until the lead's own run ends. For the first 10 minutes after a plugin start `session.created` binds nothing, since nobody knows which launches were open before. L: OpenCode 2.0.18 and 2.0.21 run a `subagent` call in the foreground unless it sets `background: true`, so its result comes when the child ends, and in those cases the child works without a worker until then: Workit's tools refuse its report, and the result then binds it and records its output as the report; 2.3.2 and 2.6.7 always return the result at once (read from the four binaries, 2026-12-23) | L: no launch gate |
| Verifier/reviewer own session | N `SubagentStart` (`workit:verifier`, `workit:reviewer`) | N: child shell gets `WORKIT_SESSION_ID=<lead>:<child>` (`shell.hook("create.before")`), and a child without a worker records findings under it; a judge launched without an assignment gets a reviewer binding stored as a stopped reviewer row on the lead's task, so as `<lead>:<child>` it also reports (`workit_worker` `report`, its worker id implied) and survives a plugin restart (#1205); every started worker (bound by a `BINDING:` or a `WORKER:` line) gets a binding persisted on its row, so its `report` may omit its worker id, and the tools resolve the child from it (`tools/workit.ts` `toolCallerFor`), the in-memory direct-child map only for the live parent check; L: Claude Code and Codex set no binding (judges keep SubagentStart ids); native parent binding; X: `agent.transform` definitions | N `SubagentStart` (`workit-verifier`, `workit-reviewer` agent types); P: shipped read-only (`sandbox_mode`) agents the MCP launcher copies into `$CODEX_HOME/agents/` (L: codex-cli 0.160.1 plugins cannot register agents) |
| Real session for verdicts (`forged_session` refusal) | P: subagent `<lead>:<agent id>` accepted only when SubagentStart issued it, with the token it handed that subagent (each id issued once; binding sticky per lead); L: the token sits in the subagent transcript on disk; L: anyone who can run the hook bundle can mint a new id and token; L: the lead's own id is the declared `WORKIT_SESSION_ID` (no host-set id in the shell; `CLAUDE_CODE_SESSION_ID` unused), so an inline colon-less id such as `<lead>-v<n>` is still declared; L: the issued-id record is per-user state files a deliberate write can forge | N `OPENCODE_SESSION_ID` (set by the shell tool); children `<lead>:<child>`; `WORKIT_HOST=opencode` without it is refused; L: removing both reads as a plain terminal | P `CODEX_THREAD_ID` for the thread; a subagent's shell carries its own thread id (measured, codex-cli 0.171), so it acts as that session and nothing is issued; `<lead>:<agent id>` is refused (`forged_session`); `WORKIT_HOST=codex_*` without it is refused; L: the issued-id record is forgeable by a deliberate write |
| Exact verdict line at judge start (#271 S2a, `verdictCommand`) | N `SubagentStart` for `workit:verifier`/`workit:reviewer` (L: Claude Code subagents share the lead's environment, so no per-agent env var or file can carry the token; it stays on the line, #427): `workit ledger verdict <verified\|failed\|blocked> --kind <live\|unit> --branch <b> --head <commit you read> --session <lead>:<agent id> --token=<t> --how "…"` (`--kind review` for a reviewer); an id SubagentStart already issued gets no command, only "spawn a fresh verifier"; `--branch` is the checkout's branch, or `<branch>` on a protected branch or detached HEAD (ruling mvij5l86); a sentence after it says to add `--cwd <candidate worktree>` when the shell is elsewhere (the verifier and reviewer agents and the brief's verifier SPAWN line carry it inline); implementers get none | N `<workit-verdict-line>` in the child's `session.hook("context")` system parts, for any child but an implementer worker (no Workit agent types name a judge, ruling mvij5le6); no `--session`/`--token`: the child shell already acts as `<lead>:<child>` | N `SubagentStart` for `workit-verifier`/`workit-reviewer`: the same line with no `--session` and no `--token` (the child's `CODEX_THREAD_ID` is its own id (measured, codex-cli 0.171); nothing is issued, #427), and the same `--cwd` sentence |
| Bounded task brief for children (`task inspect`, #342) | N: CLI `task inspect` prints the brief (no native task tool; subagents call the CLI) | N: a child with no worker may call `workit_task` `inspect` (`v2/child-identity.ts`) and gets the brief; its other task actions stay denied | N: MCP `workit_task` `inspect` returns the brief to an unattested caller |
| Decider call (#335: one fix round and one recheck, then a decider; `ledger decision --by decider`; D1: a `decider` agent on every host) | N: the `workit:decider` plugin agent (`model: fable`, `effort: high`, no Write/Edit); second decider on another model via `model` on the Agent call | N: the plugin registers `workit-decider` (edit denied) on its `models.roles.decider` model; a second decider names another `model` on the `subagent` call | P: the `workit-decider` agent TOML (read-only sandbox, `model` when configured); L: one decider, a model in the file beats the spawn's |
| Review lanes and `verification: proportional` (#333: lane from the diff in core, read by `pr merge`, `stack land` and the Stop hook; `ledger risk high` raises it) | N: core gates and the Stop hook; a focused-lane verifier on the cheap tier via `model: sonnet` on the Agent call | N: core gates and the Stop hook; the registered `workit-verifier` agent runs on the `verifier` role model, and a focused-lane verifier names a cheaper `model` on the `subagent` call (a named model wins) | N: core gates and the Stop hook; L: the host picks no per-spawn model, so focused and full verifiers share one |
| Implementer spawn gate (#432, `hooks/spawn-gate.ts`) | N `PreToolUse` on Agent/Task: `isolation` is dropped through `updatedInput` on every agent type (#654), except under auto mode, which refuses a rewritten spawn: there the spawn is denied once with the same args without it (retro 2026-11-07 R1), and a `workit:implementer` prompt must name a Workit-made worktree: a made `WORKTREE:` line (a brief or the pointer `fanout worktree create` prints), the worktree's path (its git admin dir holds the fanout token), or a brief file holding a `WORKTREE:` line. Otherwise the deny is two lines: what is missing, then `Retry as: workit fanout worktree create <slice>` (the slice word from the prompt's `WORKER:`, `brief` or `create`, else the description) and "spawn again with the WORKTREE line it prints as the prompt's first line". The implementer is still bound to the first worktree it writes in. The launcher fast path answers a briefed implementer or another type that names `model` only when `workspaces.json` configures no role models, and loads the runtime for any spawn with `isolation` and an implementer spawn with no `WORKTREE:` line | L: no hook runs before a child session starts; the lead's brief is the only gate | L: no pre-spawn hook and no host worktree isolation to strip; the copied `workit-implementer` agent and the brief carry the rule |
| Standing-order deltas and the stop line to running workers (#320, `hooks/standing.ts`; memory/CPU pressure holds new heavy checks in the CLI lease (#326) instead of stopping workers) | N `PreToolUse` `additionalContext`, once per revision; the subagent is `agent_id` under the lead's `session_id` with a Workit `agent_type` (`workit:implementer`, `workit:verifier`, `workit:reviewer`; another type, such as an Explore or inventory agent, gets orders only on a slice branch, W2.27), its baseline taken at `SubagentStart`; X: only the matchers workit registers (Bash, PowerShell, edits, Skill), so a worker that only reads sees it on its next one; the launcher fast path loads the runtime only when `standing/rev` differs from the agent's seen file | N `<workit-standing>` in the child's `session.hook("context")` system parts on every model call while the change stands (the system context is rebuilt per call, so it never stacks); the child is its `parentID`, its baseline its first call; L: the context hook names no agent type, so every child of the lead counts as a worker (W2.27) | P `PreToolUse` `additionalContext` (matcher `Bash\|unified-exec\|apply_patch\|Edit\|Write`), baseline at `SubagentStart`; L: unverified that a subagent's `PreToolUse` carries the lead's `session_id` with its `agent_id`; a thread on a slice branch is matched by branch |
| Warning for a worker that stops with background commands still running (W2.35) | none, L: claude 2.1.318 `SubagentStop` `background_tasks` lists the in-flight work of the whole session with no owning agent, so a worker's own tasks cannot be told from the lead's; the agent prompts carry the rule instead | none | none |
| Implementer worktree guidance (#310) | N `SubagentStart`: the lead's `workit fanout worktree create` worktree, `workit --cwd <worktree> git\|check …` one verb per call; the agent has no `isolation` (Claude Code's refused every unverifiable command and every wrapped git, and cannot be turned off). An implementer still spawned with `isolation: "worktree"` (cwd `.claude/worktrees/agent-<id>`) gets the plain-git text instead | X: the `worktree` domain is unused | P `SubagentStart` text and the shipped `workit-implementer` agent; L: no native worktree isolation, the lead makes one |
| Worker orders first (#1049, `WORKER_ORDERS` in `worker-orders.ts`: worktree, one verb per call, `workit check`, commit and no push, no self-verdict, rulings, REPORT) | N: the first block of `workit fanout brief`, and the opening lines of `SubagentStart` for `workit:implementer`, `workit:verifier`, `workit:reviewer` | N: the first block of the brief, and the start of every child's `<workit-standing>` part (the context hook names no agent type, so every child of the lead gets them) | N: the brief, and `SubagentStart` for `workit-implementer`, `workit-verifier`, `workit-reviewer` |
| Upgrade with a live session (#423, #1052; `LIVE_HOSTS` in `upgrade/shared.ts`) | N: `workit upgrade` updates the plugin under a running session; new sessions load it; the hook tells a running session to quit and start `claude --resume <id>` to load it (`stale-plugin.ts`). L: the hook (`hooks.json` runs files of the versioned plugin dir), skills and agents load at session start, so a running session keeps the old ones until it restarts; the weekly release train (#1054) bounds this to one restart a week, and loading the newest plugin from a running hook waits for step 8's hook timing (decision mxf8rek0) | N: OpenCode V2 loads the updated plugin live | L: tier 2: the upgrade leaves running Codex app-servers alone; new Codex threads load it |
| Plugin repair (#423) | L: `doctor --fix` repairs config, not the plugin, and doctor names no reinstall command; `workit install --hosts=claude-code` reinstalls it | L: `doctor --fix` repairs config, not the plugin, and doctor names no reinstall command; `workit install --hosts=opencode` reinstalls it | L: `doctor --fix` repairs config, not the plugin; doctor names `workit install --hosts=codex`, which reinstalls it |
| Implementer worktree confinement (#310, `hooks/worktree-confine.ts`) | N `PreToolUse` (edits, shell writes, mutating raw git, `workit --cwd <dir> git commit\|branch`) for `agent_type` `workit:implementer`. Binding: the first change inside a worktree whose admin dir holds the fanout token binds the agent (`<state dir>/worktree-bind/`, keyed by session and agent; a `worktree.bound` row). After that, a write to a literal path outside that worktree is denied naming it; before it, one in a checkout outside every Workit worktree. Always denied: the lead's git and fan-out changes (`git worktree` other than `list`, `update-ref`, `symbolic-ref` writes, `branch -d/-D/-f/-m/-M/-c/-C`, `tag -d/-f`, delete, `--mirror` or `--prune` pushes, a push refspec with `:` or a leading `+` or forced, `replace`, `notes`, `filter-branch`, `gc`, `prune`, `repack`, `reflog`, `submodule`, `sparse-checkout`, `config` and `remote` writes, `stash drop\|clear`, `workit fanout plan\|worktree`). Shell commands are judged by the literal paths they write (#1048, #1204: redirects, `tee`, `cp`/`mv`/`rm`, `sed -i`, `chmod`, `curl -o`, `git clone <dir>`…, past wrappers and in one `sh -c '…'` script); git run in a literal directory counts as a write to that checkout. Files outside any repository are host policy; an agent in a real linked worktree at `<repo>/.claude/worktrees/agent-<its id>` is left to the host. A denial is two lines: what was refused, then `Why:`. Threat model: the agent makes mistakes, it is not an adversary ([threat-model.md](../specs/threat-model.md)) | L: the permission `evaluate` hook gets the child session but no agent type, so a child is never bound to a worktree (a worker assignment could carry one: follow-up) | P `PreToolUse` for `agent_type` `workit-implementer`, same rules (the launcher loads the runtime for every implementer tool call); L: unverified that a subagent's `PreToolUse` carries `agent_id` and `agent_type` (`agentIdOnTool: partial`) |
| Verifier/reviewer scratch confinement (#790, `hooks/worktree-confine.ts`) | N `PreToolUse` (edits, shell writes, mutating raw git) for `agent_type` `workit:verifier` and `workit:reviewer`: a write to a literal path outside `.workit-scratch/` at the root of a checkout of the hook cwd's repository (or of any repository's Workit worktree) and outside the hook session's own temp dir (`<tmp>/claude-<uid>/<project>/<session id>/`) is denied naming the scratch dir; git writes, pushes and lead-owned git changes count in their repository, so only a scratch repository's own pass. Also denied: an unquoted heredoc whose body holds `$(…)` or a backtick (incident mwbalrwk; `$((…))` arithmetic is not one), with the delimiter quoted as the retry. As for implementers, shell commands are judged by the literal paths they write (#1048, #1204), and workit verbs are not confined. A redirect or `tee` outside scratch is retried moved into it ([threat-model.md](../specs/threat-model.md)) | L: the permission `evaluate` hook gets no agent type; judge workers are read-only by assignment only | P `PreToolUse` for `workit-verifier`, `workit-reviewer`, same rules (the launcher loads the runtime for every judge tool call; the agents also run in a read-only sandbox); L: `agentIdOnTool: partial`, as for implementers |
| Worktree dependencies (#310, #934, `worktree-deps.ts`) | N: `workit fanout worktree create` runs the worktree's own frozen install (`bun install --frozen-lockfile`, `pnpm install --frozen-lockfile`, `yarn install --immutable`/`--frozen-lockfile`, `npm ci`; its whole process tree killed after `--install-timeout`, default 5m; the workspace keys `fanout.deps` and `fanout.installTimeout` set both, the flags override them). A missing package manager, a failed install or a timeout, and `--deps link`, mirror the main checkout's git-ignored `node_modules` (and `*/node_modules`, `*/*/node_modules`) one level deep instead: relative links (workspace packages, `.bin`) resolve inside the worktree, installed packages link to the main checkout's (866 entries in 18 ms on this repository, against 342 ms for a warm-cache bun install), and the create output, `--json` `deps`, the brief's `DEPS: LINKED` line and the verifier SPAWN line say so; skipped with a note when git does not ignore `node_modules`. Every host reads the same create output and brief text | N: same CLI | N: same CLI |
| Role models (#395, #654, D1: `models.roles`; a role's model lives in the host's own agent definition, a model named on a spawn wins, and no spawn is denied over model or effort; `workit models show` says per host and role `agent file`, `spawn fill` or `advisory`; verdict rows, and the rows of helpers that start in a worktree, hold role, tier, model and effort as the host keeps them, #1515: OpenCode's session and last answer, the Claude Code transcript, for verdicts the Codex thread; L: `models.lead` is advisory, Workit starts no session on it; at a usage limit see the row "A session goes on with the next model") | N: plugin agents carry `model:`/`effort:` frontmatter (honored for plugin agents on 2.1.327; `permissionMode`, `hooks`, `mcpServers` are not): `workit:implementer` and `workit:verifier` sonnet, `workit:reviewer` opus, `workit:decider` fable/high, `workit:babysitter` haiku; `Explore` keeps its own. A role configured to another value, `Explore` with `models.roles.explore` and a `general-purpose` spawn (`models.roles.default`, or an old prompt's `ROLE: <role>` line) are filled on a spawn that names no model: outside auto mode through `updatedInput` with a note naming what to pass (W2.21); under auto mode (`permission_mode: "auto"`, which refuses a rewritten Agent call) the spawn runs as written and the lead gets one context line naming the model that ran and the configured one. A named `model` or `effort` is never changed. The SessionStart contract says to spawn roles by name with no model and lists only roles configured to differ from their agent file; the fanout brief's `SPAWN:` lines keep the exact args. L: a user `~/.claude/agents/<name>.md` cannot override a namespaced plugin agent, so a per-workspace value rides the spawn | N: the plugin registers `workit-implementer`, `-verifier`, `-reviewer`, `-decider`, `-babysitter` through `ctx.agent.transform` (`AgentEditor.update` creates a missing id on 2.3.0), `mode: subagent`, `system` from the canonical agent body, `model` from `models.roles` for the project root (implementer only when its tiers agree; none: the parent's), edit denied for judges and the decider, and `ctx.agent.reload()` when `workspaces.json` changes; `execute.before` fills only a spawn that names no model (implementer tiers, `general`/explore roles, a role agent's usage-limit fallback); a named model is kept; an effort is the model's `#variant`, and one that `ctx.model.list()` does not give the model is left out with one line; a continuation keeps its child's model | N: `model` and `model_reasoning_effort` written into the copied `workit-*` agent TOMLs (implementer, verifier, reviewer, decider, babysitter) only for a configured role (the implementer only when its tiers agree); L: a value in the file overrides spawn values; `explore` and `default` are advisory |
| Usage-limit fallback (#655, `core/model-fallback.ts`; behaviour per host in [usage-limit fallback](../guides/configuration.md#usage-limit-fallback)) | N: the Agent `PreToolUse` hook scans recent transcripts and `SubagentStop` (W2.19) the stopped worker's last message; L: Anthropic models only, so a fallback stays within Claude families. A mark ends (`liftExhausted`) by a later answer in a transcript, read at `Stop` and at an Agent spawn: the request time is that of the entry it replies to | N: the `session.execution.failed` of a lead or a child (or a failed `subagent` call) marks the limit by the error's type, body and `retryAfterMs` (`hostLimit`, the types of opencode 2.6.7), the next `execute.before` sets the next model. A mark ends by `session.step.started` (model, send time) and its `session.step.ended` with tokens written (`v2/model-limit.ts`) | P: agent TOMLs are written at launch, so a fallback applies from the next session; L: nothing marks a limit, and no hook says when a turn began, so no answer ends a mark: its reset, another host or `workit models clear` does |
| Contract re-sent once after a mid-session model switch (#435, `hooks/model-switch.ts`) | L: no hook reports a `/model` switch (`SessionStart` sources: startup, resume, clear, compact) | N `<workit-model-switch>` system part (bootstrap or worker context plus task context) on the first `session.hook("context")` call whose `model` differs from the session's last | N: every hook input carries `model`; `UserPromptSubmit` adds the contract when it differs from the session's last (kept in the session marker) |
| Same failing Workit call twice in a row (#435, `hooks/repeat-failure.ts`): the error ends `Same call failed twice: <corrected call>` | X: `PostToolUse` could escalate a repeated `workit …` failure, unused | N: tool errors (the `Example:` payload, else `details.guidance`) and `workit …` shell output (the `unblock`) | N: MCP tool errors (per server process); X: `PostToolUse` shell output |
| Compaction restore | N `SessionStart` source=compact | N `session.hook("compaction")`: the request repeats what the session's last one had in `system` (on `claude-agent` the frozen copy), so the provider's prompt cache holds | N `SessionStart` source=compact |
| A compaction saves and gives back (`hooks/compaction.ts`, `hooks/record-lines.ts`; rows `record.kept` and `record.dropped`, read by `catch-up-notes.ts`): the request (at most 600 tokens) asks for `## For the record` with a random word of that compaction, only a last section with it is read, the lines are saved as notes that nobody confirmed, the agent gets the recap; never for a subagent or a headless session | N live on 2.1.357 with a scripted provider: `PreCompact` stdout goes into the request as it is (an empty JSON object too, so with nothing to ask the hook prints nothing), `PostCompact` `compact_summary`. Claude Code prints that stdout at `/compact`, and no output field hides it (`suppressOutput` has no effect, `systemMessage` is dropped). So the plugin's mod puts the request into `instructions` of its `session.compact` event, which is not printed, and `PreCompact` is silent when its `custom_instructions` have it (tried on 2.1.358). L: without the mod it is printed, so it has a shorter wording and at most 1,200 characters; the host's own line that each hook ran stays. `SessionStart` source=compact runs before `PostCompact`, so its recap cannot leave out what the summary says. L: no hook says how full the window is. L: a launcher that cannot start its runtime still prints `{}` | N live on 2.6.7 with a scripted provider: a user message of its own behind the last one, before the host's own request, and `session.compaction.ended` `text`; nothing is asked with fewer than 6,000 tokens left (`model.list` limits less at most 8,000 of the output reserve, the last answer's tokens); the recap is a message of its own behind the checkpoint in each `context` request, the same bytes until the next compaction (`<marker>.recap` keeps them over a restart) and in that compaction's request; what runs comes from `session.list` with `parentID`, the `shell.*` events and `experimental.idle`. Live on `claude-agent` too, through a scripted API. L: a command from before a plugin reload is missing until the next run ends. U: where a provider keeps its own window (`native`), the recap stands behind the last message; not tried live | L: `PreCompact` output is ignored and `PostCompact` has no summary (documentation): only the recap, at `SessionStart` source=compact |
| Session trailer on raw commits | N: prepare-commit-msg hook installed by `workit doctor --fix` (via git) | N: prepare-commit-msg hook (via git) | N: prepare-commit-msg hook (via git) |
| Workspace `trailers: false` (no Workit-Session trailer, ledger authorship) | N: `workit git commit`, the hook helper (asks `workit git trailers`), `SubagentStart` text for isolated implementers | N: same CLI and hook (via git) | N: same CLI and hook (via git) |
| Extra trailers in the same commit (`workit git commit --trailer`) | N: the contract names it; isolated implementers use `git commit --trailer` | N: contract (bootstrap) | N: contract (`SessionStart`) |
| Stop control | N `Stop` (`decision:block`, `stop_hook_active`); a subagent's stop is never blocked | P `session.execution.succeeded` event, continued with `session.synthetic({resume: true})` only after `outcome: succeeded` and only while no later run is in progress, asked again right before it (L: no stop hook or loop guard; resume semantics inferred from @opencode/client 2.0.18) | N `Stop` (`decision:block`, `stop_hook_active`) |
| What waits for the person: the newest **Needs you** list of a session replaces its older one ([say-once.md](../specs/say-once.md#the-rule); the rules are in `needs-rules.ts`) (`hooks/needs-you.ts`, `hooks/needs-reader.ts`; rows `needs.asked` and `needs.settled`, read by `needs-you.ts`): a lead's answers and question tool, never a subagent's or a headless session's; the typed message gives the agent the open items (`openAsksNote`), the first one of a session also what other sessions left out | N `Stop` `last_assistant_message`; `PreToolUse` and `PostToolUse` on `AskUserQuestion` (`tool_response.answers`, by question); the note is `UserPromptSubmit` `additionalContext` | N every answer of the run at `session.execution.succeeded` (its messages since `time.busy`; the last one when the host does not say); `execute.before` and `execute.after` of `question` (`metadata.answers`, by order). The note is a synthetic message before the prompt, never `system`, which would cost the prompt cache; L: none for a prompt that waits behind a run; the next one gets it. An undo opens what the undone answers closed (`session.revert` at the next prompt, the time of its message from `ctx.session.context`, live on 2.6.7). L: an answer is not read when the next run has begun by then | N `Stop` `last_assistant_message`; L: no hook sees `request_user_input`, so a question counts only when the answer lists it; the note is `UserPromptSubmit` `additionalContext` |
| A session goes on with the next model of `models.lead` at a usage limit and comes back after the reset (`core/src/next-model.ts`; [next-model.md](../specs/next-model.md)): `models.whenUsedUp` `ask`, `auto` or `off`; never a model that the person did not name, and their own change ends it. `off` holds on every host: no switch notice, and the notes, `models show` and doctor say a limit in Workit's own words, without the host's sentence | L: only Anthropic models; the switch notice stays | N live on 2.6.7 with scripted providers, `claude-agent` too (`v2/model-next.ts`): the `retry` hook of a refused request calls `ctx.session.switchModel` and has it sent again, so the run does not fail; never for a compaction, which the host asks again on the old model. `/wk-next-model` is a command of the server (`ctx.command.transform`), its palette entry one of the terminal plugin. How much is used (`v2/model-usage.ts`): `native.rateLimit` of `session.step.ended` for `claude-agent`, the frame `codex.rate_limits` or the `x-codex-*` headers for `openai`. L: OpenCode's own plans say it only at the limit. L: a repository without a Workit store is left alone | L: no hook sets the model; the switch notice stays |
| The catch-up shows by itself (`hooks/catch-up-show.ts`; `recordPersonSeen` says who was away): once per absence of 4 h, or of 30 min over midnight, on this machine, with 20 min of work, a merge, a release or a question, in at most 8 lines, at a typed message; every other session that asks something shows its own questions once, at the first message there since that return; never for a subagent, a relayed message or a headless session; no model turn, one line for the model; past 1 s it comes at the next message, at most three tries, then one line that it could not be shown | N `UserPromptSubmit` `systemMessage`, live on 2.1.357 with a scripted provider; from 2.1.326 on one line there and the tabs in the band above the prompt, which the mod draws (`hooks/catch-up-flow.ts`, `core/src/catch-up-band.ts`, [catch-up.md](../specs/catch-up.md#the-band-in-claude-code); live on 2.1.326 and 2.1.358, in the test kit for Desktop and VS Code; L: not seen in those apps; L: a hook cannot ask whether a band shows, so the mod says it at each message, and without that word all of the text shows); a prompt whose `source` is `loop_wakeup` or `schedule_wakeup` is not the person's (named in the 2.1.357 binary, not tried live); L: an older Claude Code names no `source`, so a plain-text prompt of `/loop` there counts as typed and uses the showing up; a typed slash command does not count, since a program sends the same event; pasted text comes in `<pasted_content id="…">` blocks (2.1.358): the message counts, and what reads its words (leaving, a skill's trigger) reads only what stands outside them | N one synthetic message (`delivery: "steer"`, `resume: false`) before a prompt that starts a run, together with the open items; else after the next tool, so it costs no model call (live on 2.6.7, `steer` and `queue`). TUI: all lines. Desktop 2.6.7: a card above the message box from the window part `gui-workit/catch-up.js` (`./gui-experimental`; server side `v2/catch-up-part.ts`, RPC `workit-catch-up`; live in the app with a scripted provider: opened by itself at the start, by the focus, when shown again and by the first key, answered in its comment box, gone, without the permission), which a window has to take within 400 ms, or 30 s when no message waits (the person came back to the window, RPC `back`; `close` takes it away); else one grey line there, whose rest shows by pointing at it, and "2 Notices" when OpenCode's own notice stands beside it. `/wk-catch-up` shows the whole text the same way (`v2/catch-up-asked.ts`; live in the terminal of the container harness and in the app, no request to the provider), the text in a run only after the next tool or at its end, the card at once. L: a run without another tool call shows it at the next message; L: the prompt of `opencode run` counts as typed | N `UserPromptSubmit` `systemMessage`: a hook's line seen in the terminal on 0.180.0-alpha.5.1 with a scripted model (`↳ Hook · …`); U: Codex Desktop and editors, not tried; a turn of `codex exec` is not the person's: the transcript's last `task_started` says so (0.180.0-alpha.5.1); L: not with `--ephemeral`, which has none |
| A helper whose run failed shows in the catch-up until it is taken up or its branch landed (`hooks/helper-failed.ts`, rows `helper.failed` and `helper.taken_up`, read by `catch-up-helpers.ts`; [catch-up.md](../specs/catch-up.md#a-helper-that-died)); never a stop on purpose or a usage limit; the lead hears of it from its host alone | N live on 2.1.358 with a scripted API (`hooks/helper-agents.ts`): a subagent that an API error ends sends `StopFailure` with its `agent_id`, and no `SubagentStop`; its title is the `description` in `agent-<id>.meta.json` beside its transcript, and an agent without that file is the host's own. `SubagentStart` comes again with the same id when the lead sends it a message; a new agent has no title or prompt there yet, so the Agent call that Workit lets run counts as its start (L: also when the person then refuses that call) | N live on 2.6.7 with a scripted provider (`v2/failed-helpers.ts`): `session.execution.failed` of a child; its next `session.execution.started`, or the first `session.step.started` of a child made later. A stop is `session.execution.interrupted` (`user`, `shutdown`, `superseded`). L: its reason `inactivity` is in the schema and nothing was seen to send it, so it makes no row. L: a run that a crash of the server cut off sends no event | L: `SubagentStop` has the last message and no word on an error, so no row |
| A helper that was stopped or has finished no longer shows as running (`hooks/helper-runs.ts`, rows `helper.started` and `helper.stopped`, read by `catch-up-helpers.ts`; [catch-up.md](../specs/catch-up.md#a-helper-that-was-stopped)) | P live on 2.1.358 with a scripted API (`hooks/helper-agents.ts`): a stopped subagent sends no hook at all, neither `SubagentStop` nor `StopFailure`. The lead's `TaskStop` is read from its `PostToolUse` (`task_type: local_agent`); after a stop by the person the lead's next `Stop` no longer lists the agent in `background_tasks`, while its stamp still says busy for that very host process, so a second terminal on the session ends nothing (L: Linux only, since elsewhere the host's pid is not known: there it shows for 30 min, and so does one that is at work in a longer command). L: after an interrupt no `Stop` comes, so it shows until the next turn ends; L: a killed host is seen by the stamp only for an agent that had a step of its own, or when the session is resumed, and one without a step shows for 30 min, also in a longer command. `SessionEnd` in a terminal, with a background subagent (live): `/clear` sends `clear`, `/resume` sends `resume`, and the subagent goes on, its hooks and the next `Stop` under the new session's id; `/exit` sends `prompt_input_exit`, both when it stops the subagent and when it moves it to the background, where `SessionStart` (`fork`) and `SubagentStart` follow under a new id. So `clear` and `resume` end no helper, the next `Stop` in that process does (Linux), and the other reasons do at once. L: after a stop by the person and `/clear`, with no turn since, it shows for up to 12 h. L: one inside a single command for more than 12 h after its last sign of life leaves Now. One that finished leaves at its `SubagentStop`; where a new agent works is recorded at its first Bash, edit, Agent or Skill call (live: `SubagentStart` comes before the host has a file of it), and until then all finished pieces of the session show as before; L: so they do while an agent without a `WORKTREE:` line works; L: from the Agent call to `SubagentStart`, under a second, nobody shows in the place of a finished one; L: the `background_tasks` there name no owner, so while any command of the session runs, also a server of the lead, it shows for 30 min after its last step, or until the lead's turn ends with none | N live on 2.6.7 with a scripted provider (`v2/failed-helpers.ts`): a stop, and a removed session just before its `session.deleted`, is `session.execution.interrupted` (`user`); it goes on with `session.execution.started`. `session.step.started` comes only with the model's first words. Stop on an idle lead leaves its background helpers at work and sends nothing. A server that ends, by SIGTERM or SIGKILL, sends no event and leaves `time.busy` without `idle`; `opencode serve --service` then resumes those runs with a new `time.busy` before a plugin is loaded, so the plugin looks once at its start; a plain `serve` resumes none. A resumed run that ends, also on a usage limit or a refused request, leaves as any other; with its provider gone the host goes on trying and calls it busy, so it shows. One that finished leaves with `session.execution.succeeded`; its commands (`shell.created`, `shell.exited`) and its own helpers, by `parentID`, keep it until they end. L: an end that comes while the event stream is broken is not heard: it shows for up to 12 h, or until its next run ends. The stamp of a killed server names a pid that is gone; L: Windows has no start time and macOS is not asked for one, so while another process has that pid the helper shows for up to 12 h after its last sign, or until the machine starts again. L: on every system, one inside a single command for more than 12 h leaves Now | none: a stopped or finished helper shows for 30 min after its last step |
| The user is away (`hooks/away.ts`, state `catch-up-away.ts`; only the verb sets it): one line per session and helper, one when they are back; the question tool refused and its question parked; a stop goes on once per parked item while a slice of the lead's plan or a recorded step is free, only after a step since the last time and at most 5 times per absence and session, in all repositories together; the person sees one line that it is on and how to end it; the first typed message later than 30 min after the start ends it, and the catch-up shows. No gate, grant or approval reads it (`test/workit-core/hooks/away-allows-nothing.test.ts`) | N live on 2.1.357 with a scripted provider: `PreToolUse` deny on `AskUserQuestion`, `Stop` block, also with `stop_hook_active` for another parked item. The line comes at a session or subagent start, a prompt, and a tool call for which the launcher loads the runtime; L: a session at work with other calls only hears it at its next question or stop. The person's line is the `systemMessage` of `Stop` or `UserPromptSubmit` (live). L: `claude -p` keeps no parked item, is not refused, and shows no line | N live on 2.6.7 with a scripted provider: `execute.before` throws for `question`, and the model reads the reason as the tool's error; the line is a synthetic message (`steer`, `resume: false`) before a prompt or after a tool, never in the system prompt, helpers included, and its `description` is the person's line; the stop is `session.execution.succeeded` with a queued synthetic message | L: no question tool that a hook sees: the line and the `Stop` continuation only, and the person's line as `systemMessage` (documented); not tried live |
| A password for one command is typed into a hidden field (`core/src/core/secret/`, row `secret.asked`; [secret-field.md](../specs/secret-field.md)): the agent never gets the value or a reference to it, one plain command runs, a declined one is not asked again until the person writes, and `workit away` asks nothing; `secretField` `on` (default) or `off` | X: not built. Its shell has no `/dev/tty`, and an MCP form with `format: "password"` is refused (live on 2.1.358) | N the tool `workit_secret` (`v2/secret.ts`). Terminal: a dialog of the plugin's terminal part, live on 2.7.0 with a scripted provider; the app answers `@opentui/core` only to an import with that literal name, which `scripts/build.ts` writes; a question first claims one line in the slot `session.composer.top` (`home.footer` without a session), which draws after setup too and takes no focus, and only Ctrl+Y opens the dialog: a listener prepended to `renderer.keyInput` gets it before the message box, and 2.7.0 binds nothing to it (Ctrl+G is `session.first`). The host's shell tool splits a chain into resources, which `permission.assert` does not: so only a plain command is asserted, with its folder in `metadata`. Desktop: one dialog of the window part `gui-workit/` (export `./gui-experimental`), which the person enables once and again after a change of its files (a test pins its hash); it waits on `Composer.TextChanged` and focuses nothing; tried in the app on Linux, L: not on macOS and Windows. L: a server plugin that loads later can register the same RPC id and gets the calls; a mark sent to itself shows that before a question (live on 2.7.0); L: the first client that takes a question may answer it with a value of its own | X: not built. No `/dev/tty`, and its MCP form shows what is typed (live on 0.180.0-alpha.5.1) |
| `/wk-*` aliases | X: plugin commands are namespaced (`/workit:<name>`) | P `command.transform` (prose, not `prompt.skills`) | L: no plugin slash commands (`$workit-<name>`) |
| Heartbeat / doctor | P plugin check; N `claude_session_plugin` (running `claude` processes older than the installed plugin, via `ps`; L: not on Windows) and a once-per-session restart line from the hook | P version check | N version, hook-trust (`codex_hooks`) and agents (`codex_agents`) checks |
| PR issue links (`pr create --issue`, #324) | N: CLI flag (no native PR tool: delivery is the CLI's `pr` verbs under grants) | N: CLI flag; the plugin's tools are the task families only | N: CLI flag; MCP advertises the task families only |
| ytrack agent skill (youtrack-cli #16): ytrack 0.6.0+ installs and refreshes it (`ytrack skill install|sync`); doctor `ytrack_skill` reads `ytrack skill list --json`; `workit upgrade` removes the per-host copies an older Workit recorded once `~/.agents/skills/ytrack` exists | N ytrack's own `~/.claude/skills/ytrack` ([Claude Code skills](https://code.claude.com/docs/en/skills)); Workit keeps it | N reads `~/.agents/skills` ([OpenCode skills](https://opencode.ai/docs/skills/)); Workit's old `~/.config/opencode/skills/ytrack` removed | N reads `~/.agents/skills` ([Codex skills](https://developers.openai.com/codex/skills)); Workit's old `~/.codex/skills/ytrack` removed |
| YouTrack update under one yes (`workit youtrack update`, `create --attach/--command`) and the raw-ytrack routing to it (`hooks/ytrack-guard.ts`); `ytrack auth paths` folder map (doctor `ytrack_paths`, setup) | N CLI verb; guard asks or denies as for other raw ytrack writes | N CLI verb; guard denies via `permission.evaluate` | N CLI verb; guard denies via the hook |
| Nested delegation: a worker spawning its own workers (#1056, #1141) | N: native; Workit's `implementer` agent names no `tools`, so it inherits `Agent`, and Workit adds no depth cap (inferred from the agent file) | N: enabled by default (`delegation.maxDepth` unset or `2` in `config.json`; opt out with `1`). A worker may spawn a helper inside its own worktree and scope (worker orders on line 1, no new worktree/worker identity); one that may write, or one more level down, runs with a note (#1514). A judge a worker asks for, and below a judge any helper that may write, are refused; the helper's shell carries `<lead>:<worker>:<helper>`, and the entire lineage counts as the author for verdicts. With `delegation.maxDepth: 1`, a worker's `subagent` call is refused (`delegation_lineage_denied`, `packages/workit-opencode/src/v2/lifecycle.ts`), naming what to do instead (its own read, grep and glob tools, or a report that asks the coordinator for another worker, #1150) | U: not measured (tier 2) |
| Continuing a reported worker (#313) | L: no continuation gate; a subagent turn is resumed natively, so the lead follows `fanout brief --mode resume` by convention | N: `subagent` with the `sessionID` of the lead's own finished implementer or investigator reopens the same worker on the same worktree, so it commits and reports again; its last report is cleared, and put back if the call fails before the child runs. The row names that call (a `CONTINUING CALL: <id>` line in the scope description) until the child is seen to run, so after a plugin reload its failure still stops the worker (L: without the last report), unless the child runs. A failure that no plugin heard stops the worker at the next event of a run, when the host shows the child idle (L: not on a host that does not say). A `workit-implementer` child launched before the branch had a task is assigned a worker on the worktree its launch or this prompt's `WORKTREE:` line names, only when the child's agent is known to be that one (from `session.get`, else from the launch the plugin saw); a judge, known by its `<lead>:<child>` row also after its report or on a closed task, continues as a judge and never becomes an implementer, also when the call asks for another agent. A `subagent` call that a refusal prints has the child's own `agent` and a `description`: OpenCode 2.6.7 requires both on a continuation too (`agent: Missing key`) and switches the child to the `agent` it names (read from its binary, 2026-12-22). A launch that starts after its 10-minute hold ran out binds only while no other worker holds the worktree (L: else its child has no worker, but its session goes on). What a follow-up to a running worker holds and when the row changes is in [who holds a worktree](#what-opencode-says-about-a-session). An end that cannot be written (a locked store or a host that does not answer) is written at that session's next event or the next start or end of any run, from what the host shows then; a worktree is free without it. The child's system context shows none of these lines. The session's `outcome` ends no run but the first, since it keeps the last run's value while the child runs again (seen in opencode 2's session table, 2026-12-22). Refused (`delegation_lineage_denied` or `recovery_required`), each with the next call for that role: another lead's child, a worktree that was removed or whose path is no Workit worktree of this repository any more, one a live worker holds, and a finished assigned reviewer with no uncommitted changes (launch a new judge) | L: no continuation gate |
| Owned CLI on the agent's PATH (#648, `core/cli-locate.ts`) | N: the plugin's bundled `bin/workit`, unchanged | N: `shell.create.before` adds `opencodeShellEnv()` to every agent shell's env (`src/cli-path.ts`); a V2 build with no shell domain applies it to the plugin process, whose shells inherit it | P: the hook entry (`hooks/launcher.ts`) and the MCP server (`scripts/launch-mcp.ts`) apply it to their own process, so what they run or probe is the owned CLI. L: no hook or MCP answer changes the agent's shell env |
| `base_red` cause on `pr merge` (#750, `forge/merge-gate-base-red.ts`): the previous base run decides likely flaky (unblock `workit ci rerun --ref <base> --check "<job>" --reason flake`), `<base>` is broken (no rerun) or unknown | N: CLI | N: CLI | N: CLI |
| Publish a tested draft forge release (`release publish --draft <tag>`, #1011, `core/release-tag.ts` `findDraftRelease`): refused unless the release is a draft and its tag is on the remote trunk; one `release.draft_published` row; `--wait` watches the runs on the `release` event | N: CLI | N: CLI | N: CLI |
| Configured checks at judge start (#751: `ledger verdict verified\|tests-verified` refuses `check_missing` without a fresh passing local run or green PR CI on the head; the refusal is the CLI's on every host) | N `SubagentStart` for `workit:verifier`/`workit:reviewer` lists each configured check as `workit check <name>`, "or cite green CI on the head" | X: the child's context hook could carry the list, unused; the CLI refusal names the checks | N `SubagentStart` for `workit-verifier`/`workit-reviewer`, same list |
| Recorded proof on a live verdict (#1051: an independent `ledger verdict verified --kind live` refuses `capture_missing` without a `--capture <file>` or an `--evidence` naming a passing check run on the head; the refusal is the CLI's on every host) | N `SubagentStart` for `workit:verifier` names `--capture <file>` (or `--evidence`) beside `--kind live`; the verifier agent and verify-app skill show it | N the child's `<workit-verdict-line>` text names `--capture <file>` (or `--evidence`) beside `--kind live` | N `SubagentStart` for `workit-verifier`, same text; the rendered verifier agent shows it |
| Deslop fresh-eyes no-comments pass (#754, `focused` lane and up; [review.md](../guides/review.md)) | N: the `workit:reviewer` agent gets the diff and the keep list | N: a child session | N: the `workit-reviewer` agent |
| Local weak-model bench (#749, `scripts/eval/run.ts`, [eval.md](eval.md)) | N: each case runs as a headless `claude -p` with `--plugin-dir` on the checkout, graded from the transcript's tool calls | N: `--host opencode` runs each case through `opencode run` ([eval.md](eval.md)) | X: no runner yet (follow-up) |
| Session index (`workit sessions list`, `<state>/index.db`, #1047 step 0; [spec](../specs/index-db.md)): numbers only, read on demand from the host's own store | N: `~/.claude/projects` transcripts and subagent files, parsed from a byte-offset watermark per file (tokens per message id, tool calls, Workit calls, hook denials, refusal codes) | N: `session_v2` in `opencode.db`, read-only (`PRAGMA query_only`) from a `time_updated` watermark: tokens, cost, model, lead | N: the newest `state_<N>.sqlite` `threads` table, read-only: `tokens_used`, model, cwd, branch; no lead link, no rollouts |
| Session surface (#1057 step 10: a native view of `workit sessions list --json`, a thin client of the CLI) | N: the plugin's mod (`hooks/register.tsx`, `modules` in `hooks/hooks.json`) registers `/wk-sessions`, which opens a pane drawn by a `ui.render` `Pane` hook and refreshed through `$.process.run` of the plugin's `bin/workit` on open and on its Refresh button (contract checked on 2.1.340 with `claude plugin validate` and `claude plugin test`; the command ran in a headless `claude -p`). The same pane is drawn on every surface Claude Code's engine serves (terminal, desktop app, VS Code, mobile); the kit test mounts it on terminal and desktop, a live desktop-app check is U. Claude desktop: no separate API found; its Claude Code sessions run the same engine and draw this pane on the `desktop` surface, and its chat has no pane or session-list hook (X there; the CLI) | TUI: N, the package's `./tui` export (`src/tui/index.ts`, built to `dist/tui.js`, loaded from the `opencode.json` `plugins` entry alone; no `cli.json` entry, checked live 2026-12-15) claims the `app` slot and registers `/wk-sessions` (slash and palette) in a `global` keymap layer, as OpenCode's own `/btw` does; a layer made at `setup()` top level is disposed at once. Running it lazy-imports `src/tui/sessions.ts`, runs the located `workit sessions list --json --limit 50` and opens `ui.dialog.select` with rows of repo, branch, age and id start within 50 columns (#1213); a pick shows the command of the session's own host that resumes it. Checked on opencode 2.4.3 in a scratch XDG home, `--standalone`, driven through a pty: setup ran, the command listed, and the picker showed the CLI's sessions. L: `/sessions` is OpenCode's own alias for its session switcher, so the name is `/wk-sessions`; L: no route page, because `ui.router.register` takes a Solid JSX element and a TUI plugin gets only the host's `effect` and `@opencode/plugin` modules (a second bundled Solid cannot join the host's renderer), so the picker is a dialog. Desktop: X (inferred from opencode 2.4.3's plugin-entry detection; not tested in the app), the desktop app loads only server and `gui-experimental` entries, not `./tui`; L: the CLI | P: the shared MCP server's read-only `sessions_list` and `sessions_show` tools (`packages/workit-mcp/src/sessions.ts`; the rows of `workit sessions list|show --json`, advertised to unattested callers too); L: no TUI panel API, so no picker: the agent calls the tool and prints a table, and `continue-in` stays a CLI verb (it starts a host process) |
| Hook older than the CLI (`hook_issued_sessions`) | N: the installed hook bundle is read for `ISSUED_SESSIONS_MARKER` | L: issues no subagent ids (children derive theirs) | N: every hook chunk in the plugin cache is read for the marker |
| Verdict held to its checks' head (`head_moved`, `ledger.ts` `sessionOwnsRun`): an independent `verified`/`tests-verified` verdict is refused when its session's latest run of a check ran on an older head and a code change landed since; a `<lead>:<agent>` verifier is held to its own runs, a lead's plain session not to its subagents' (#883). Each check row records where its agent id came from (`agentFrom`: `stamp` a claimed stamp, `none` a host and no stamp, `env` no host's `WORKIT_AGENT_ID`); a verdict whose session a hook issued or whose host is Claude Code or Codex is held only to `stamp` rows (#972), other hosts keep the rules below | N: no Claude Code shell carries a subagent id, and a hook cannot add one (a `WORKIT_AGENT_ID=` prefix through `updatedInput` loses the call's `Bash(workit <verb> *)` allow rule, and auto mode refuses a changed call), so `PreToolUse` stamps each plain `workit …` call with the calling `agent_id` (`src/agent-stamp.ts`, `<state>/agent-stamps/`; the lead's calls too; a guarded registry like `verdicts`, so an agent's shell or edit tool cannot plant one; `PostToolUse` drops a finished call's unclaimed stamps, a background call's stay) and the CLI claims the stamp its session and argv name as `WORKIT_AGENT_ID`. A subagent `S:a` is held to, and cleared by, only its `stamp` rows of session S and agent a, the lead S only its `stamp` rows with no agent id; a `none`, `env` or older row, and one under the whole `S:a`, are nobody's. The launcher sends a subagent's `workit` call to the runtime, and a lead's too while a subagent's stamp waits unclaimed (so one argv from both is ambiguous and neither claims). Under any host the CLI ignores an exported `WORKIT_AGENT_ID`: only a claimed stamp names the agent. A host is read from `WORKIT_HOST` or from a variable the host itself sets (`HOST_SHELL_VARS` in `core/host-shell-vars.ts`, the one list a new host is added to, plus `CLAUDE_CODE_ENTRYPOINT`), so clearing `WORKIT_HOST` alone still reads as a host. `hooks/identity-env.ts`, a guard against careless changes, not a sandbox, denies for the lead and every subagent a command that sets, unsets or empties `WORKIT_AGENT_ID`, `WORKIT_HOST`, `WORKIT_SESSION_ID` or `WORKIT_SESSION_TOKEN` (an `export`, `unset` or bare assignment anywhere; a prefix or `env` assignment only when its own command may run `workit`, so `WORKIT_HOST=x other-tool; workit check lint` runs; in PowerShell only an assignment, never a read), and, in a command that runs `workit`, a change to a host's own variable (`OPENCODE_SESSION_ID`, `PI_SESSION_ID`, `CODEX_THREAD_ID`, `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, #981; `grep CODEX_THREAD_ID`, `env -u CLAUDECODE claude -p` and `OPENCODE_SESSION_ID=x opencode run hi; workit check lint` still run) or to a state or config dir variable (`WORKIT_STATE_DIR`, `WORKIT_CONFIG`, `WORKIT_CONFIG_DIR`, `XDG_STATE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`; on every host, #980) — for both, a prefix or `env` assignment, `NAME+=` included, counts only for its own command, so `HOME=/tmp/h npm test && workit …` runs; `export`, `unset` or a bare `HOME=/x;` counts for the whole line; the CLI counts as `workit`, `workit-cli`, `npx`/`bunx @workit-dev/cli`, its dist entry under `node`, a command that runs it later in its words such as `xargs workit`, and a path or PATH entry whose links lead to it, and a command word the shell builds (`"$(command -v workit)"`, `$W`) fails closed beside such a change; `cmd /c "set NAME=…"` counts; in PowerShell only an assignment counts, never a read such as `cd $env:USERPROFILE\proj`, and a computed `SetEnvironmentVariable` or env item, a dot-sourced script (`. $PROFILE`) or `iex` beside a workit run fails closed; `env -i`/`env -` (clearing every variable, the host's own included; `env -i ls` still runs) or env/unset arguments it cannot read (an unknown `env` option, a shell-expanded argument to `env` or a declare builtin). The launcher sends such a command to the runtime. Codex gets the same deny; OpenCode does not stamp and leave the identity and host variables alone, but deny the state and config dir changes. L: the guard reads a prefix assignment, `env` or `env.exe` (its options by arity: `-u`, `-C`, `-S` lines, `-a`, BSD `-P`, clusters and `=` forms, and the assignments after `--`), the wrappers in write-gate.ts's table before it (`sudo`, `timeout`, `nice`, `setsid`, `ionice`, `stdbuf`, `chrt`, `taskset`, …), `busybox env` and `toybox env`, the declare builtins (`export`, `unset`, `declare`, `typeset`, `local`, `readonly`), `bash -c`, `su -c`, `runuser -c` and `script -c` scripts, and PowerShell `$env:NAME`/`Remove-Item env:NAME`. In a command that runs `workit` it fails closed: a `$` or backtick in an `-S` or `--split-string` line, any shell-expanded `env` argument (so `env FOO=$(date) workit …` is denied too), and any env change inside a wrapper it does not follow (`watch`, `strace`, `chroot`, `flock`, `ssh`, `su`, …) or after a command it does not know whose words hold an `env` (`unshare`, `pkexec`, `nsenter`, `run0`, `docker run x env …`); `docker run x env FOO=1 ls` still runs. It does not read `read`, `printf -v`, `${X:=}`, `for X in`, `source`, an interpreter, a script file, or control flow (`… && { export …; }`, a `while` body, a function), so a deliberate change there passes. A forged id binds nothing: no shell or edit tool can plant a stamp, and a run no stamp named holds and clears no verdict; issued sessions and tokens decide who may record one. On every host, host session variables that disagree vouch for nothing (#981, #986): two or more of `OPENCODE_SESSION_ID` and `CODEX_THREAD_ID` (each host sets only its own; an OpenCode child names its lead in `WORKIT_SESSION_ID`), or any two of the shell's host names that disagree (`WORKIT_HOST`, Claude Code's `CLAUDECODE`/`CLAUDE_CODE_ENTRYPOINT`, and each host session variable as its own host's name; a `WORKIT_HOST` set to match a forged variable does not outvote a mark), refuse a verdict (`--self` included) or commit as `foreign_host_session`. L: a real OpenCode or Codex session started from another host's shell reads the same, so it records from a shell no other host started; replacing the shell's own variable (`OPENCODE_SESSION_ID=x` in OpenCode) is caught only by the identity guard, which runs where hooks stamp. L: a `workit` call inside `bash -c`, a `$(…)` substitution, a script fed on a heredoc or a package script, a word the shell expands, or one argv run by two actors within 2 minutes claims no stamp: the run is bound to no agent (`none`; the CLI prints the plain `workit check <name>` to rerun), so it holds and clears no verdict, the lead's own included | N: a child derives its own session (`WORKIT_SESSION_ID=<lead>:<child>` in its shell) and runs its checks under it; `sessionOwnsRun` takes those rows as the child's | N (measured, codex-cli 0.171): a subagent's `PreToolUse` carries `agent_id` (its own thread id) and `agent_type`, with the lead's thread as `session_id`; the lead's carries no `agent_id`; a subagent's shell has its own thread in `CODEX_THREAD_ID` (= `agent_id`), and the hook process has none. So each thread is its own session: the hook files a call's stamp under the calling thread (`agent_id`, else `session_id`) with no agent id, the CLI claims it under `CODEX_THREAD_ID`, and the row is `stamp` with that thread as session (#994). A verdict is held to, and cleared by, only its own thread's `stamp` rows; a lead's and a subagent's never mix, and one argv from both is not ambiguous. The launcher sends every plain `workit` call, and a command that changes an identity or state variable, to the runtime; `PostToolUse` drops a finished call's unclaimed stamps in the launcher. L: a Codex whose subagent shell shares the lead's thread claims nothing (`none`); a Codex with no hooks holds no verdict |

### Antigravity and T3 Code

What the table above has no column for. Read in the code on
2026-12-31, unless a row says tried; **tried** is `agy` 1.6.7 on Linux on 2026-12-31 (`agy -p`, a throwaway
repository, the plugin built from the branch; [how](testing.md#real-host-tests)), and what it sent to each hook is in
`test/fixtures/antigravity/agy-1.6.7`; the descriptor is `hooks/hosts/antigravity-descriptor.ts`, the adapter
`hooks/hosts/antigravity.ts`, the registration `packages/workit-antigravity/hooks.json`.

| Feature | Antigravity (`antigravity_cli`, in T3 Code `antigravity_t3`) |
| --- | --- |
| Version | `agy` 1.5.30 or newer (`AGY_MINIMUM` in `admin/doctor.ts`, `antigravity_plugin`), by its changelog: before, a `PreToolUse` answer of `{}`, ours for each call that may run, refused the call; before 1.5.29 `user_markdown` failed |
| Hooks | N, tried: `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop` all came, a helper's too. L: no event for a session's end, a subagent's end or a compaction |
| Deny, ask, rewrite | N, a deny tried: a push onto `main` did not run and the model got the reason once. `PreToolUse` `decision` `deny` or `ask`, and `overwrite` (`render`); a user-only verb and `workit feedback` ask (`handle.ts`), a heavy command is rewritten (`heavy-gate.ts`). L: fails open (`shellPolicy.failClosed: false`) |
| Notes beside a call | L: `PreToolUse` has no field for the model, so a nudge is lost; standing orders and the live-session note come at `PreInvocation` (`canAttachDelta` in `handle.ts`) |
| Catch-up | P, tried in the terminal and with `agy acp`, the command of T3 Code: neither draws the `user_markdown` of `injectSteps`, though the vendor's page says it is shown inline. So [the agent says it](../specs/catch-up.md#antigravity), and it counts as told once the transcript has it (`hooks/catch-up-say.ts`). The desktop app was not tried and gets `user_markdown` as before; the Web UI of `agy` shares the terminal's folder, so there the agent says it too |
| What waits for the person | P: `ask_question` is kept, and parked while they are away (`parkQuestions`). L: no hook has the agent's last message (`lastMessage: null`), so no **Needs you** list and no closing line is read. Tried in the terminal with three questions in one call: each was kept while it waited and closed by its own answer. The answer is text in the `result` of `PostToolUse` (`question.post`): `Duration: 28s`, then a line `A1: Blue` for each question, several choices joined with a comma, `User Skipped` for one passed over, which stays open. An answer that is no option is not stored. Parking was tried only with the app's payloads |
| Stop control | L: `stopDecision` allows a stop whose last message is unknown, so no delivery obligation is raised; only `awayStop` continues |
| Agents | L: the plugin ships none. P: a helper's role, its worker orders and its confinement come from the lead's call (`hooks/antigravity-helpers.ts`). A helper's hook process has no `ANTIGRAVITY_ROOT_CONVERSATION_ID` (its shell does) and an empty `lastUserInput`; its payload has the lead in `rootConversationId`, and nothing has the role. So the lead's `PreToolUse` of `invoke_subagent` notes the role and its `PostToolUse`, whose `result` names the new conversation, settles whose it is. When calls with different roles are open as a helper starts, its orders come with a later `PreInvocation`, and until then its call must pass the confinement of each of those roles (`openTypes`, `confinedBy` in `handle.ts`), else it is refused with "try again"; a start that nothing confirmed ends after 10 minutes. Tried, two helpers in one step: each got its own role's orders at `SessionStart`; the implementer's `write_file` into the lead's checkout was refused and the one into its own worktree ran; the reviewer's verdict carried its own session. Tried, a helper that starts an implementer: the app names the top lead as `rootConversationId` for both, so the implementer was refused in the lead's checkout too. L: a `Subagents` list is matched by order, only when the counts agree (from the documentation, not seen in the app). The spawn gate (`spawn-gate.ts`) judges `invoke_subagent` in both forms: `TypeName`, `Role`, `Prompt` and `Model` at the top level, one helper a call (tried: an implementer without a worktree refused, with one started), and each entry of the `Subagents` list of the vendor's page (from the documentation, not seen in the app). One refused entry refuses the call |
| Verdict session | N: each conversation has its own `ANTIGRAVITY_CONVERSATION_ID` (`host-session.ts`), as on Codex; tried: a helper's shell and hooks have its own |
| Role models | L: advisory (`roleEnforcement`); `SessionStart` names the configured ones (`antigravitySpawnTable`) |
| Start without `node` | N, tried with `agy` on a PATH without one: each hook ran. `hooks.json` runs `bin/start.sh`, and so does the installed `mcp_config.json` ([compiled.md](compiled.md#hooks-and-mcp-servers-without-node); a node that cannot start is passed over, one that ran the hook and failed ends it, with a `hook-runs` row), else `node`, else `agy-node`. With no Node: `injectSteps` says so, which the model read and the terminal did not draw, and a `hook-runs` row is written. The desktop app (2.43.1, Linux, a new profile) got as far as its sign-in, so no hook ran in it: its language server had no `node` on the PATH, and the app's own `agy-node` (Node 24.22) first. It takes the PATH of the login shell when that answers in time (read in its code). `antigravity_plugin` compares each installed command with Workit's own, warns when one differs, and else runs its own once with the system PATH. `mcp_config.json` starts `bin/launch-mcp`, which looks for a runtime the same way. Windows (`cmd.exe`, no `sh`: `node`, then `agy-node`) and macOS: read, not tried |
| Skills, MCP | N: skills copied by `scripts/build.ts`, no slash commands (tried: asked for the debugging one, the agent read its `SKILL.md`); the shared server, read-only (`scripts/launch-mcp.ts`) |
| Usage limit, next model, password field, compaction notes and recap | none |
| Session index and words | none (`READERS` in `index-db/sync.ts`, `collectWords`); `sessions continue-in --host antigravity` starts `agy -i` (`sessions/launch.ts`) |
| Setup's permission block, native deny rules | none (`SETUP_PERMISSION_HOSTS`) |
| T3 Code, Claude Code, Codex and OpenCode threads | Tried 2026-12-31 on a throwaway T3 Code server 0.1.18 with no window open (Claude Code 2.1.358, Codex 0.180 alpha, OpenCode 2.7.0): it starts the person's own hosts and their Workit plugins load. A push onto a protected branch is refused in all three; host and session are named right; a `delegate_task` child is a thread and a session of its own. The catch-up is [a card](../specs/catch-up.md#the-card-in-t3-code) in Claude Code and Codex threads (seen in the app's window; `hooks/catch-up-thread.ts`, `workit-mcp/src/card/`). In OpenCode threads the agent says it (`catch-up-said.ts`). `/wk-catch-up` gives the card in both (tried in the window, 2027-01-01). L: no password field there (the command is not run); Codex skips untrusted hooks and T3 Code shows nothing (`codex_hooks` warns); a labelled message from another agent, a scheduled task or a tool does not end `workit away`; an unlabelled one may. `workit doctor` has the row `t3_code` where T3 Code has run (`admin/t3-code-check.ts`): the agents that are on in its settings, each with its own config folder if it has one. No extension point yet: #1563 |
| T3 Code, Antigravity threads | Tried in the window of 0.1.18 with `agy` 1.6.7 (2027-01-01): a push is refused and the model gets the reason, `ask_question` shows in T3 Code's own form and its answer closes the question, and the agent says the catch-up. The first message comes wrapped in T3 Code's guidance, which the hook takes off (`withoutT3Guidance`). L: a message typed while the agent works reaches the model, but `PreInvocation` still names the one before, so Workit finds it in the transcript at the next hook that runs, in a run without a question at its end. Delegates and worktrees were read in the code, not tried: `admin/antigravity-install.ts` links the plugin into its Antigravity providers. `hooks/t3-state.ts` reads `statev2.sqlite` (`T3CODE_HOME` moves it), read-only: who is a delegate, its worktree, and which delegates run, so the session's stamp stays busy. `delegate_task` to any provider passes the spawn gate |

Live-session guard limits:

- **Windows, every host:** there's no process ancestry, so markers carry no
  owner pid. They last until their 15-minute heartbeat, and a session of the
  same host as the owner gets no note, so on Windows the guard only
  separates different hosts (L).
- **Any marker whose pid or start time is unknown:** same rule. A session of
  the same host family gets no note; the pid only decides liveness.
- **Antigravity:** its `PreToolUse` shows the model no text beside a call that
  runs, so the note comes at the session's next turn; other gates' notes are
  lost there, as nudges are (L).
- **Codex:** a shell command is judged against the session's `cwd` from the
  hook payload. A command that sets only its own `workdir` (no `cd`) is judged
  against the session cwd, not that workdir. The installed codex binary names a
  `workdir` field, but nothing shows `PreToolUse` `tool_input` carries it (X).

Hook deadline limits:

- **The handler is not preempted.** The deadline is checked before the
  handler runs and raced against what is async (reading stdin). The handler
  itself is synchronous, so once it starts it runs to the end. If it ends
  past the deadline, its full answer is still sent and recorded as `late`.
  Preempting it would need a worker thread and new bundle entries (X).
- **Claude Code lets the call go on when a hook runs out of its time.** On `PreToolUse` such a hook
  "doesn't block the tool call", unless it sets `"onFailure": "block"` (2.1.295 or later;
  [Timeouts](https://code.claude.com/docs/en/hooks#timeouts)), which Workit does not. So every limit
  here ends before the host's.
- **Skips are fail-open.** A skipped pre-tool hook applies no branch policy,
  no write gate and no heavy-command rewrite to that one command. A skipped
  `Stop` never continues the turn. Skips and late answers go to
  `<state dir>/hook-skips.jsonl`, and `workit doctor` (`hook_deadline`)
  counts the last day's.
- **A tool call is judged late, not skipped.** A pre-tool hook (`shell.pre`,
  `write.pre`, `tool.pre`) that starts past its deadline but before the host's
  hard limit (`HOST_HARD_LIMITS`: Claude Code 12 s of its 15 s timeout; Codex
  and Cursor 45 s, the same as the deadline) still runs the handler, bounded by
  the hard limit. It records a `late` row at stage `dispatch` before the
  handler starts, so a hook the host kills still leaves one; doctor counts these
  as tool calls judged after a late start, apart from skips. Context events
  (`SessionStart`, `UserPromptSubmit`, `Stop`, subagent and post-tool events)
  still skip at the deadline. `WORKIT_HOOK_DEADLINE_MS` (tests) and an explicit
  `deadlineMs` set both limits.
- **Past the hard limit, only sole-gate calls are denied.** A pre-tool call
  not judged by the hard limit (it started past it, or its judgement overran
  it) is denied unjudged when the hook is its only gate
  (`hooks/deadline-class.ts`: a raw `gh pr merge`, `glab mr merge` or
  `git push`, a `gh api`/`glab api` write, `ytrack`, a write naming a Workit
  registry, a confined subagent's write or possibly-writing command), and
  recorded `deny`; every other call skips. The class is regular expressions
  only (no tokenizer, no file system) and never holds a `workit …` verb, so
  the retry the reason names cannot loop. The Claude Code launcher applies it
  before the runtime loads, from a copy held equal by test
  (`deadline-class.test.ts`). After a compiled program that gave no answer every tool call is
  denied in this way, since that program took the time. The payload read is not covered: until it is
  read there is no event to classify, so an overrunning read still skips.

- **Git has a budget of its own (#1412).** All the git calls of one hook
  together get 5 s (`HOOK_GIT_MS`, `hooks/git-stopped.ts`), less when the hook
  started late: git ends at the latest 2 s past the hard limit, so before the
  host ends the hook. In OpenCode's own process it is 3 s for each turn of the
  event loop (`limitGitPerTurn`), whatever calls git; only a tool call by the
  agent has git's normal limits. A stopped call is a result of its own
  (`git/run.ts`), never an empty answer: a guard then denies, with a retry, only
  the sole-gate calls above and a git subcommand that may be an alias; every
  other call runs, and one line says that nobody checked it (L: OpenCode's
  permission event has no place for that line). A stop or session hook leaves
  out what needs git.

Hook run limits (#433):

- **Runs are counted per host and native event.** The hook process records
  each run in `<state dir>/hook-runs/<host>__<event>.json` (last time and a
  count; best effort, one small write, no spawn), and `workit doctor`
  (`hook_runs`) shows the last `SessionStart` and `PreToolUse` per host, so
  "zero hook events" separates a host that never fires its hooks from one that
  fires them silently. The Codex launcher's quiet path counts `PreToolUse`
  (not `PostToolUse`); the Claude Code launcher's fast path does not count
  (L). Counting starts with this version, so an old run is not shown.
- **Codex CLI** (probe 2026-10-27, codex-cli 0.164.0-alpha.11.1): `PreToolUse`
  sees and denies both a plain shell command and the nested
  `tools.exec_command` inside the code-mode `exec` tool.
- **Codex Desktop** (U): hooks run (`SubagentStart` context seen), but no
  rollout shows a `PreToolUse` block either way, so nested `exec` coverage is
  unverified; a manual Desktop probe is pending with the user.
- **Grant coverage.** `workit doctor` (`claude_grant_rules`,
  `codex_grant_rules`) warns, with the `workit setup`
  fix, when a host's allow rules (and Claude Code's `autoMode.allow` text) miss
  a verb the workspace grants (`workit git push`, `workit pr create`,
  `workit pr merge`) or the `workit check <name>` and `workit lock status|wait`
  lease verbs; Claude Code reads the user and the project settings files.

Issued-registry guard limits (#292):

- It judges agent tool calls only: an edit tool, and a redirect or one of the
  file commands Workit reads (`cp`, `mv`, `rm`, `tee`, `sed -i` …) on a literal
  path: one the command spells out, absolute, relative to the working directory
  or from the home (`~`, `$HOME`, `${HOME}`), quoted or not, with `/` or `\` on
  Windows, inside `{ …; }` and `if`/`then`/`do`/`else` too. The CLI and the
  `SubagentStart` hook write the registries unhindered.
  It catches a hand edit and names the command to use; it is not a sandbox
  ([threat model](../specs/threat-model.md)). `workit ledger verify-integrity`
  finds a changed ledger row.
- A tool call no Workit hook is registered for is not judged, and every hook
  fails open when its runtime cannot load (#820).
- (L) In a checkout with no task store, a plain write inside the working
  directory is answered by the launcher, so the live-session guard neither
  claims nor says anything there.
- The Claude Code launcher's fast path and the Codex launcher's quiet path
  send any edit or shell command whose text names `issued` or the state dir,
  or that `mayReach` says may reach a guarded path (held sound against the
  gate itself by test/workit-core/hooks/write-reach.test.ts), to the runtime,
  so a checkout with no task store is guarded too. Windows paths
  match across `\` and `/`, case, drive form and 8.3 short names.
- **Codex:** `write_stdin` and specialized tool paths carry no readable
  target, so they are not gated (L).

Heavy-check lease limits (#729, `core/resources.ts`), the same on every host:

- **Linux and macOS:** the lease records the check's process group with its
  leader's start time (`pgidStart`). Once workit is gone, the group holds the
  lease past its age bound only while that same leader leads it; a pgid led by
  another process is stale. A nested `workit check` reuses `WORKIT_LEASE` from
  an ancestor, or, when the ancestor chain broke (workit killed, a daemon
  re-parented to init), from the proven group it runs in. That group read is
  Linux-only (`/proc`); macOS has no cheap ancestor walk and accepts the lease
  as before.
- **Windows (L):** there are no process groups and no process start time, so
  `pgidStart` stays null, a lease outlives its workit only within its age
  bound, and a nested check reuses the lease as before.
- **Older leases** (no `pgidStart`) keep the earlier rule: their group holds
  them only within the age bound.
- **Budget and queue** (#857, #884): admission is a weighted budget in units
  (`resources.slots`, or a units `budget` with `weights`) and memory (RAM less
  `reserve`, each check charged its measured peak RSS), behind a pressure gate
  (PSI on Linux, load and CPU elsewhere; at most 5 min). The queue serves the
  shortest measured run first with 5-minute aging and backfills smaller
  waiters that fit. `WORKIT_NO_PRESSURE_GATE=1` turns the gate off (the test
  preload sets it). User docs: [checks](../guides/checks.md#waiting-for-the-heavy-check-lease)
  and [heavy-check budget](../guides/configuration.md#heavy-check-budget).

Host-approval channel limits ([host-approval.md](../workit-next/host-approval.md);
#419, #649, #768, #774, #864). The registry, `workit approve`, the Claude
Code recording and the consume API live in `approvals/store.ts`; the
`workit youtrack` writes, `workit release notes approve <v>` and `workit pr
merge --unreported-ok` (#1038) use it, asked on the call itself where the host can (`approvals/inline.ts`, decisions
mwf752f2 and mwf752sv). One live request per
hash: a refusal reuses it. Every host keeps the terminal fallback: the user
runs `workit approve` at a real TTY, with an id only when several requests
wait (L, D18: a pseudo-terminal passes it). L: a terminal the user opens inside
T3 Code carries `T3CODE_THREAD_ID` like the agents it starts, so it reads as an
agent's shell: there the CLI asks them in a window (`person-window.ts`). The
issued-registry guard covers `<state>/approvals/` too ([Host parity](#host-parity)).
A host acts only on one plain `workit approve <id>…` call (`approvals/call.ts`):
a chain, substitution, leading `cd`, env prefix, redirect or `--cwd` is denied
with the plain form (Claude Code; Codex and OpenCode deny or ask on
the user-only call as before). `consumeApproval` accepts only a terminal grant
(`host: terminal`, no `toolUseId` or `observer`) or a Claude Code or OpenCode grant
whose `asked` row names the same host and hash. L (D18): the `asked` row is a
hand-edit check, not proof; a forger who writes both files or calls the store
library passes it, and real unforgeability needs another OS principal.

- **Claude Code:** N, on the action itself for the YouTrack writes: `PreToolUse`
  on a plain `workit youtrack note|time|meeting|update|create` answers `ask`
  with the full text (every line, never cut, #1156) and an
  `updatedInput` that prefixes `WORKIT_APPROVAL_TICKET=<random>` to that one
  call (claude 2.1.323 keeps an asking hook's `updatedInput`); the store keeps
  only the ticket's sha256 with the call's argv and content hashes (words plus
  the bytes of each file it names) for 2 minutes, a newer ask for the same
  call closes older ones, and the verb uses it once, only from the asking
  host session, after reading each named file once and posting exactly those
  bytes. L: no subagent id reaches a Claude Code shell, so lead and subagent
  tickets are kept apart by delivery and the replay deny. A wrapped call (pipe,
  chain, redirect, `bash -c`, variable, leading `cd`) is denied with the plain
  form. The launcher sends these calls to the runtime (`bin/workit-hook.mjs`
  `WORKIT_INLINE_ASK`), and any tool input naming `WORKIT_APPROVAL_TICKET` or
  `WORKIT_APPROVAL_UNASKED` too. Replay: only the hook's rewrite carries a
  ticket. A shell command naming either (quotes and backslashes removed) is
  denied by the shell gate every host runs (`ytrackGate`, also OpenCode's
  `permission.evaluate`), and a file write whose input names either is denied
  on every host: `handle.ts` `write.pre` reads the event's `text`, which each
  adapter fills from its write tool's input (Claude Code `Write`/`Edit`, Codex
  `apply_patch`); OpenCode's
  `permission.evaluate` sees paths only, so its plugin checks the write tool's
  args in `execute.before` (`checkWriteArgs`, the same test). Turn binding:
  `UserPromptSubmit` closes every unused ask of the session and the lead's
  `Stop` its own, so a rejected prompt's ticket dies with its turn and a name
  built at run time or a file an interpreter writes has nothing left to
  replay. Write tools reach the runtime on every launcher (Codex sends
  `apply_patch` there). L: Codex's shell fast path does not route
  a command naming the variables; no ticket is ever minted there. For `workit
  approve <id>`: `PreToolUse` asks with the request rendered from the
  store and writes `asked` (one hash per id) in `default`, `acceptEdits`,
  `plan` and `auto` (auto mode's classifier never answers a hook's ask: the
  person sees it, #864); `PostToolUse` of the same `tool_use_id` writes one grant per id
  from argv. Claude Code fires `PostToolUse` only for a call that succeeded
  (a failure is `PostToolUseFailure`, not registered); a sent non-zero
  `exit_code` records nothing. The adapter's parse sets the approve step and
  its render applies it (`dispatchHook` runs both in one synchronous call);
  the launcher's fast path sends every `workit approve` call to the runtime on
  both events (`bin/workit-hook.mjs` `WORKIT_APPROVE`). Setup adds the `ask` rule `Bash(workit approve*)`. L: a grant proves the call
  ran after an ask, not that a person answered, and no hook sees a reject.
  L: `bypassPermissions`, `dontAsk`, an SDK `canUseTool` callback and
  `--permission-prompt-tool` answer without a person, so they record nothing
  (an `sdk-*` `CLAUDE_CODE_ENTRYPOINT`, which `claude -p` and the SDKs set,
  records nothing either); a YouTrack write there runs with
  `WORKIT_APPROVAL_UNASKED=<mode>` and the verb refuses naming it. Release
  notes (#864, `approvals/release-notes-ask.ts`): a plain `workit release
  notes approve <v>` is asked on the same way, its user-only ask replaced by
  one showing the whole draft (no line cap); the ticket binds the call's
  words and the draft text's sha256, the verb reads the draft once, consumes
  the ticket and records `release.notes.approved` with `via: host`. In a mode
  where no person sees a prompt it runs unasked and the verb refuses with one
  terminal command. L: a `--package <name>` call is not asked on (its tag
  needs the config, which the hook does not read); the user-only ask stays and
  the verb refuses in the agent shell, so the agent uses the tag form
  (`pkg-a@0.1.0`). Merge override (#1038): a plain `workit pr merge …
  --unreported-ok --reason <why>` is asked on the same way (`approvals/inline.ts`
  `unreportedMergeAsk`, kind `unreported-checks`), its ticket bound to the
  call's words and the checkout's git common dir; the launcher sends every
  Workit call naming `--unreported-ok` to the runtime (`bin/workit-hook.mjs`
  `mayAskUnreported`), a global option before the verb included. The verb uses the yes only once
  nothing else refuses the merge (a too-early refusal leaves it unused) and
  records `merge.unreported_ok` with `via: ask`. No ask is shown under
  `unreportedChecks: allow` (sealed). L: the
  grant's `asked` row (host `claude_code`) catches a hand edit, not a forger.
- **OpenCode:** N, on the action itself, in the server plugin, so the TUI and
  the desktop app alike (the desktop app loads the server plugin, not
  `./tui`): Workit never sends the user to a terminal where OpenCode's own
  prompt can ask. `tool.execute.before` (it runs before OpenCode evaluates
  the shell call's permission, as the heavy rewrite already relies on) sees
  a plain `workit youtrack …` write, `workit
  release notes approve <v>` or `workit pr merge … --unreported-ok`
  (`inlineAskFor`), records the inline ask (host `opencode`, the calling
  session, the call id) and keeps the ticket in the plugin process
  (`v2/approvals.ts`); `permission.evaluate` on that very shell call sets
  `effect: "ask"` with the full text as `message`, whatever the user's rules
  say, so "always" never skips it; only a call the user let run creates its
  shell, and `shell.create.before` puts the ticket variable
  (`INLINE_TICKET_ENV`) in that one shell's env, never in the command, which
  the ticket deny reads; the verb consumes it once from the same
  `OPENCODE_SESSION_ID`. A reject creates no shell, so the ticket dies with
  the tool call (`execute.after`). A plain `workit approve <id>…` writes the
  `asked` row (host `opencode`) in `execute.before`, asks with the rendered
  requests, and `execute.after` of a call that completed (and sent no
  non-zero exit) writes one grant per id, as Claude Code's `PostToolUse`
  does. Ledger void (#1130, OpenCode only): a plain `workit [--cwd <dir>]
  ledger void <id> --reason <why>` (`approvals/void-ask.ts`) is asked the
  same way, its ticket (kind `verdict-void`) bound to the id, the reason and
  the checkout's git common dir; the verb uses only a ticket an OpenCode ask
  recorded, records `approval.consumed` and voids that one verdict; an
  OpenCode shell without one refuses `void_refused` naming the plain call,
  not a terminal. One-call merge (#1149, OpenCode only, user decision
  2026-12-09): a plain `workit [--cwd <dir>] pr merge …` (no
  `--unreported-ok`) in a workspace that does not grant merge
  (`approvals/merge-grant-ask.ts`) is asked the same way, its ticket (kind
  `merge-grant`) bound to the call's words, the checkout and its branch; the
  verb uses only a ticket an OpenCode ask recorded, in place of the grant for
  that one merge (CI, threads and the verdict still gate it, `--unverified`
  stays refused, no grant is written), and records `approval.consumed`; an
  OpenCode shell without one refuses `grant_required` naming the plain call.
  `workit grant set` stays terminal-only. L: no hook observes the reply itself, so, as on Claude
  Code, a grant or a used ticket proves the call ran after an ask, not who
  answered. U: that the prompt renders `message` (inferred from the
  `message` field of @opencode/schema 2.3.2's permission `Request`; not
  driven in the app). L: a V2 build with no shell domain asks nothing (no
  hook could pass the ticket) and the verb refuses with the terminal line; a
  command run concurrently from two sessions passes no ticket (the shell
  correlation gives no session). U: a `subagent` spawn may not pass
  `permission.evaluate`. A `--package` release-notes call is not asked on
  (as on Claude Code).
- **Codex:** fallback-only. The rules file prompts on `workit approve` and the
  `PreToolUse` hook denies it as a user-only call. L: the hook can deny but not
  ask; prompts come only from prefix rules. U: the `permission_mode` values
  under `approval_policy = never` and how a "don't ask again" answer caches.
  A grant naming `codex` is refused. L: no ask on the action itself (the hook
  cannot ask or rewrite); a YouTrack write refuses with `workit approve`, and
  release notes are terminal-only (the user runs `workit release notes
  approve <v>` in their terminal). Merge override (#1038): no ask on
  `workit pr merge --unreported-ok`; the verb refuses `not_approved`, and the
  user runs it in their terminal or sets `unreportedChecks=allow` there.

## What OpenCode says about a session

Measured on opencode 2.6.7 on Linux, with a probe plugin and a scripted
provider, unless a line says "read". "Busy" is `time.busy` set and `time.idle`
unset or older. The API carries `time.busy` since 2.2.2 (read: release notes;
absent from the types of `@opencode/schema` 2.2.1).

- **Inbox:** `ctx.session` has no inbox call. A plugin can read
  `GET /api/session/<id>/inbox` with basic auth, user `opencode`. The service
  has its URL and password in `<state>/opencode/service.json`; a plain `serve`
  only has `OPENCODE_PASSWORD`, when set. Without a password: 401.
- **`subagent` returns at once** (no foreground mode). In 298 calls the child
  was busy, or its inbox held the message, or both, at the return; no later
  look (one per ms or so, longest gap 16 ms) found neither before the run
  ended. A new or idle child is not busy yet
  at the return: 1 to 163 ms from message to `execution.started`, which comes
  before the delivery.
- **Read the inbox first, then the session.** The other order showed a child
  with work as free in 68 of 298 rounds; inbox first in none.
- **Busy** (5 rounds each): a permission question that waits, a retry that
  waits, a compaction, a child whose lead was interrupted.
- **Idle, with work of its own left** (5 rounds each): a child whose own
  subagent runs. A child whose background shell runs: 4 of 5 looks, the fifth
  came before its turn ended.
- **Idle after a cancel or a failure**, with `outcome`. A cancel can take a
  moment to show. A message that waited stays in the inbox and does not run by
  itself; so does one sent with `resume: false`, also over a service restart.
  A full inbox alone does not mean that a run will come.
- **Server killed** (SIGKILL or SIGTERM, 3 rounds each): the child still reads
  busy. The background service runs it again by itself, over in under 1.5 s
  here. A plain `serve` does not: still busy after 6 to 11 s, the last look.
- **Two servers, one database:** the second saw every stamp at once (50
  reads), but gets no events of the other, and `session/active` lists only its
  own runs. `time.updated` moves at each step of a run, seen by the other server
  too, but not during a tool call. A second plain `serve` left a running child alone (1 round). A
  service that starts runs it again: the child then read idle while the first
  server still ran it (3 of 3).
- **Plugin reload** (5 rounds): the new instance read the running child as
  busy and heard its end; the plugin's memory is gone.

**Who holds a worktree** (`v2/worktree-holds.ts`): the host decides. Before a
launch or a continuation gets a worktree, the plugin asks it about the child of
every implementer row that names the worktree. The worktree is held while:

- a launch there has no child yet, for at most 10 minutes;
- the child is busy. A run from before this server started counts only with a
  sign of life in the last 3 hours and, once its row is stopped, since the stop;
- a message to the child has started no run (a `CONTINUING CALL: hold:…` line on
  the row), for at most 10 minutes from its call's result, when the host has it:
  until a run takes it, it fails, or the lead cancels through the plugin. A result
  or failure changes only its own message's line. A message no call of this
  plugin stands for holds for 1 second, from when it was let through or its lead
  went on without a result; an accepted one that starts no run refuses one launch;
- a subagent of the child runs.

The row decides only where the host cannot: before 2.2.2, with no answer within
2 seconds (for all children of a worktree together), and for a row of Claude Code
or Codex. A launch asks again when rows change meanwhile, or when a message could
still start its run at the time of the question, 3 times at most.

**What a row's state means:** `running` or `stopped` is a copy for display
(`fanout status`, the CLI) and for the child's own Workit tools, written at each
start, end, call result and launch that looks there. Only a start later than the
stop turns `stopped` into `running`, and not while another worker is in the
worktree. A start from before a cancel, handled late or after a plugin reload,
leaves the row `stopped`.

**What a row says of a finished run:** when the run of a `running` worker ends
well, its row is `stopped` with the report `completed` and the child's last
message (`Its last message: …`, 2,000 characters at most), so the lead calls
nothing. Secrets in it are masked. A later run drops it at its start and
puts its own there; the worker's own `workit_worker`
`report` never is replaced. A run that failed or was interrupted leaves no
report, nor does one the lead cancelled: `cancel` is for work that is given up.
The message is read after the write that stops the row, and never decides who
holds a worktree. L: a plugin that dies between the two leaves the row
`stopped` without it.

**Two servers:** a server gets no events of another one's runs, so the refusal
goes by the stamps. It names another worktree first, then to wait. After 10
minutes without a step the server died, or the run is in a long tool call, which
OpenCode does not tell apart: only then the refusal ends with a command, to be
used only if no other OpenCode server is open. That is a cancel for a run older
than this server, else a `subagent` call that continues the session, since only
a new run ends what OpenCode shows of the dead one. Another lead gets no command
for a run begun after this server's start: only the child's own lead can continue
it. A closed task gets the `subagent` call and never a cancel.

Limits:

- A cancelled worker whose child a second live server still runs, in a run begun
  before this server started, is free until that run's next step: until then two
  workers can share the worktree.
- The command used while another server is open can put two runs in one worktree:
  the cancel frees it beside a live run, and the continued session runs in both.
- After a plugin reload this server's own child looks like another server's until
  its next step.
- The child of a launch that failed or ran out, when it comes late, is bound also
  beside a cancelled worker whose child still runs: there only the rows decide.
- A message let through before a plugin reload whose run starts more than 1 second
  later can meet another worker; so can one sent by a plugin of 3.3.0 or older.
- A cancel from the CLI leaves the message lines until they run out.
- A start handled after a plugin reload shows a cancelled row as `running` when
  both fell in the same second, and before 2.2.2 always.
- A clock set back while a child runs can show it as idle.

## Design background

`docs/workit-next/` holds the research, spec, slice plan and design for the
3.0–7.0 redesign (slices S0–S22 shipped; S23 deferred). It explains why the
current model looks as it does, but it is a dated record, not kept in step
with the code: later work such as the 7.1 release tracks is not in it.
`docs/archive/` holds earlier, superseded specs.
