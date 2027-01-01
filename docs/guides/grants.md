# Autonomy grants

Grants decide how far an agent may deliver without asking. They live only in
your workspace entry in `~/.config/workit/workspaces.json`, never in a
repository. `merge` and `release` are off until you grant them, because they
publish and are hard to take back.

```json
{
  "name": "personal",
  "glob": "/home/you/projects/personal/**",
  "vcs": { "provider": "github", "account": "you" },
  "autonomy": { "push": true, "pr": true, "merge": "verified", "release": false, "rerun": true },
  "defaultEndpoint": "pr",
  "verification": "independent"
}
```

| Grant | Default | Gates |
| --- | --- | --- |
| `push` | allowed | `workit git push`, `stack sync` |
| `pr` | allowed | `workit pr create`, `pr edit`, `pr ready`, `issue create`, `issue comment`, `issue close` and the PRs a stack opens. `pr edit` and `pr ready` on another author's PR also need `--others-pr --reason`, and an issue `--repo` under another owner needs [`externalRepos`](#external-repositories) |
| `rerun` | allowed | `workit ci rerun` |
| `merge` | needs a grant | `workit pr merge`, `stack land`. Both need the verdict the head's [review lane](verification.md#review-lanes) asks for (under the default `proportional`: none, the author's `--self` one, or a non-author one). `true` also allows `--unverified --reason "<why>"`, a bypass recorded in the ledger; `"verified"` never does (see [Merging](#merging)) |
| `release` | needs a grant | `workit git push --release <ref>`: finishing a release or hotfix by pushing the git-flow main and develop branches and release tags (`v*`, or the prefix in `gitflow.prefix.versiontag`, which may be empty) whose commit already landed, which `workit git push` refuses; outside git-flow, tags only. Also `workit release finish`, `publish`, `tag`, `package` and `notes edit`. Fast-forward only, a tag never moves; the `push` grant and its account check apply too (see [Releasing](#releasing)) |
| `defaultEndpoint` | `commit` | Where an unnamed delivery request stops, lowest to highest: `commit`, `pr`, `green`, `merged` (skills read it; see [Default endpoint](#default-endpoint)) |
| `verification` | `proportional` | What a change needs: `proportional` (the diff's [review lane](verification.md#review-lanes) decides, merge included: `none` no verdict, `self` the author's `--self` verdict, `focused`/`full` a non-author one), `self` (observed `workit check test` plus the author's own `--self` verdict at normal risk, shown as self-reviewed; merge needs a non-author verdict) or `independent` (a verdict from a session that did not author it). High risk always needs an independent live `verified` verdict. Strictness runs `independent` > `proportional` > `self`: `self` is the loosest, because the author's own `--self` verdict then closes a full-lane task that `proportional` sends to a verifier (high risk still needs an independent verdict, and merge a non-author one). So setting `self` is a raise (only with your yes), and a workspace name or a worktree is capped to the stricter of its own value and the folder's or main checkout's |

Without a merge grant the ceiling is: PR or stack opened, CI green, and the
verdict its review lane asks for recorded. Explicit grants need `vcs.account` for forge effects.
Protected-branch pushes stay denied, except git-flow main and develop under
the `release` grant ([Releasing](#releasing)); outside git-flow a protected
branch only moves through a PR.

When several workspaces match a folder, the most specific one sets its
grants. `WORKIT_WORKSPACE_NAME` can pick another matching entry for its
account, policies and issues, but never more authority: grants, the
effective `defaultEndpoint` and `verification` stay at most what the folder gets
without the name, and nothing is granted when equally specific entries tie.
Any shell can set the variable, an agent's included, so only you raise grants,
with `workit grant set`. `workit grant show` prints a note when a name was
capped.

A linked worktree takes the workspace its own path matches (or, when none
does, its main checkout's), but never more authority than its main checkout:
grants, the effective `defaultEndpoint` and `verification` are the lower of
the two, and nothing is granted when the main checkout's entries tie or its
entry has grants without `vcs.account`. Agents add worktrees anywhere, so a
worktree outside your stricter repo entry never picks up a broader one's
grants. Account, policies and issues still come from the worktree's own entry.
A submodule is capped the same way by its superproject, and up the chain (a
submodule inside a linked worktree is capped by that worktree's main
checkout too). When git cannot tell what a checkout is (git missing, a
broken `.git` file, a failing or timed-out command), nothing is granted
there until it can. When a cap refuses a grant, the unblock names the entry
that capped it (or the tied entries, or the git failure), not the one you
would widen by mistake.

## When a window asks you

Raising a grant needs your yes. In your own terminal Workit asks there. In a
shell where it cannot tell you from an agent, it asks in a small window of
your system: when you type the command in T3 Code's terminal, and when an
agent runs it because you asked for the change.

The window says what changes and from what to what, who asks, the exact
command and how long a yes holds. "Don't allow" is the default. Closing the
window or not answering within 100 seconds is a no too, and the command is
refused.

| Call | Asks you | Does not ask, because it changes nothing or only makes things stricter |
| --- | --- | --- |
| `workit grant set`, `unset` | raises a grant, `defaultEndpoint` or `verification` | lowers them |
| `workit workspace set` | changes `remotes`, `glob`, `externalRepos` or `additiveRiskPaths`; lowers `releaseNotes` from `review`; `youtrack.writes=auto`; `unreportedChecks=allow` | `youtrack.writes=ask`, `unreportedChecks=ask`, and settings that allow nothing more |
| `workit workspace add` | takes your approval of release notes away from its folders | anything else: a new entry starts at the strictest level |
| `workit workspace rm` | its folders could get more than they had | they could not |
| `workit workspace seal` | always | |
| `workit setup` | `--yes` with something to write | `--dry-run`, which only shows it |
| `workit uninstall` | `--hosts=<h,…> --yes` | `--preview`, which only shows it |
| `workit approve` ([approvals](approvals.md)), `ledger void`, `pr merge --unreported-ok` | where your host does not ask by itself | |

- A yes is to the whole call: the window has a line for every setting it
  changes that the [seal](#the-seal) holds.
- Only one window opens at a time. After "Don't allow", the agent's session
  is not asked for that same change again; type the command in your own
  terminal if you change your mind. After three windows of one session
  without a yes, no other opens for it until you write a message again.
- While you are [away](concepts.md) no window opens: an agent's question
  waits in your list.
- No window opens over SSH, without a screen, or when the text is too long
  for one. Then the command is refused with the line to run in your own
  terminal.
- Linux needs `zenity` or `kdialog`; macOS and Windows have what it takes. On
  Windows the buttons say Yes and No.
- An allowed answer is a row in the ledger (`person.allowed`) with who asked.

So that you are asked once, `workit setup` lets Claude Code and Codex run these
calls without a question of their own, as they are written here:

| Call | Claude Code | Codex |
| --- | --- | --- |
| `workit grant set`, `workspace seal`, `setup`, `uninstall` | the window asks | the window asks |
| `workit grant unset` | the window asks when it raises a grant; lowering one asks nobody | the same |
| `workit approve`, `pr merge --unreported-ok` | Claude Code asks, and no window opens | the window asks |
| `workit ledger void` | the window asks | the window asks |
| `workit workspace add`, `set`, `rm` | no rule, because some settings need no yes: Claude Code asks first, then the window where it is needed | no rule: refused in Codex's sandbox |
| The calls of the first two rows after one `cd <dir> &&`, or with `--cwd <dir>` before the verb | the window asks: Workit runs them as `workit grant set --cwd <dir> …` | refused, naming that call to run instead |
| One of these with `--session`, `env` or another command around it | the host decides | the host decides |

- Where no window can open, Claude Code asks or the command refuses; Codex
  refuses. Nothing is changed.
- Codex runs a command in a sandbox that no window can open from. A command
  that a rule allows runs outside it, so there the window needs these rules.
- `workit upgrade` brings the rules to you if you ran `workit setup` before,
  and removes the older ones that made the host ask first. It shows every line.
  Your own rules stay: with your `ask` rule for `workit grant set` the host
  still asks too. `workit uninstall` takes Workit's rules out.

## Remotes

Grants follow the folder. A fresh repository inside a permissive workspace
whose `origin` is a stricter workspace's remote would otherwise push, open
PRs and merge there with the permissive grants. List the remote URLs a
workspace owns in its `remotes`, and every checkout whose remote URLs it
claims never exceeds its grants, wherever the folder is:

```json
{ "name": "work", "glob": "/work/**", "remotes": ["git@github.com:acme/*", "https://gitlab.example/team/app"] }
```

`remotes` also places a checkout that no workspace glob covers, such as an
agent's scratch clone or a repository you moved or renamed: when every fetch
and push URL of its `origin` is claimed by one workspace's `remotes`, the
checkout belongs to that workspace. Only `origin` counts (a claimed URL on
`upstream` or `origin2` places nothing, and neither does an origin whose push
URL leaves the claim), and a glob match always wins over a remote match. When
several workspaces claim the origin, one that lists the whole repository
(`github.com/acme/repo`) beats one that claims its owner (`acme/*`); equal claims place
the checkout in neither, and the defaults apply. `WORKIT_WORKSPACE_NAME` can
pick one of the tied entries (its vcs settings and policies), but its grants
then stay at the defaults, since the unnamed checkout resolves to none. A
workspace without `remotes` never places a checkout outside its glob.

Since anyone who can run git in the checkout can set its `origin`, a
checkout placed by its origin gets the workspace's grants only for actions
whose target that same workspace's `remotes` claim. An action that pushes to
another remote (`remote.pushDefault`, `branch.<b>.pushRemote`) or acts on a
forge repository the list does not claim gets the defaults instead (merge and
release not granted), with a note naming the remote. An action or read
without a named target (`release tag`'s first check, the Stop hook's
endpoint) is judged by the remote a push from here uses, the one `grant show`
prints under push target (`branch.<b>.pushRemote`, `remote.pushDefault`,
`branch.<b>.remote`, then `origin`): in a fork whose `origin` the list claims,
an unlisted fetch-only `upstream` caps nothing, while a push remote the list
does not claim caps at the defaults. Remotes another workspace claims still
cap it as below. A glob match is unchanged.

`workit grant show` says which rule matched (`matched by glob /work/**` or
`matched by remote acme/repo (origin git@github.com:acme/repo.git, pattern
acme/*)`), and `workit doctor` prints a note when the match is by remote.

- The ssh, `git@host:owner/repo` and https forms of one repository compare
  equal; the host and the path compare case-insensitively, and a trailing
  `.git` is ignored. A pattern ending in `/*` claims everything under that
  owner or group. A local path claims that repository. `owner/*` without a
  host (the owner without a dot) names that owner on the workspace's forge:
  its `vcs.host`, else `gitlab.com` for `vcs.provider: gitlab`, else
  `github.com`; so `acme-evil/repo`, `acme/repo.evil` and `acme/repo` on
  another host do not match `acme/*`. Every other bare pattern names its host
  first, as it always has: `gitserver/repo` is the repository `repo` on the
  host `gitserver`, `gitlab/team/*` the host `gitlab`, `group/sub/repo` the
  host `group`. Write an exact repository with its host
  (`github.com/acme/repo`) and a GitLab subgroup likewise
  (`gitlab.com/group/sub/*`).
- Each action is matched by what it targets: `workit git push` (and
  `--release`, `release finish`, `publish`, `tag` and `package`, a stack push) by every push URL
  of the remote git pushes the branch to (`branch.<b>.pushRemote`,
  `remote.pushDefault`, `branch.<b>.remote`, then `origin`; `pushurl` and
  `pushInsteadOf` applied); a PR, merge, stack land or CI rerun by the forge
  repository it acts on (the PR's base). Elsewhere every remote of the
  checkout counts. Several matching entries give the lowest of them, and the
  refusal names the capping workspace and the remote it matched.
- A local path or `file://` URL compares as the repository git reaches
  (symlinks followed before `..`, git's `X`, `X.git` and `X/.git` forms, a
  relative path from the checkout's top). An ssh host alias resolves through
  your `~/.ssh/config` as Workit's forge detection does (`work-gh.example`
  with `HostName github.com` is `github.com`), and `ssh.github.com` is
  `github.com`.
- A target Workit cannot resolve (an unknown remote, a `<transport>::`
  helper URL, a local path that names no repository, a `~user` or `..` forge
  path, a git error) grants nothing there.
- A push whose transport is overridden reaches something its URL does not
  name, so it grants nothing: the remote's `receivepack` or `vcs`,
  `core.gitProxy`, or `core.sshCommand` set in the repository, a worktree, an
  include, `-c` or `GIT_CONFIG_*`, and `GIT_SSH`, `GIT_SSH_COMMAND` or
  `GIT_PROXY_COMMAND` in the environment, or a `GIT_EXEC_PATH` other than
  git's own (git sets its own for hooks; that one is fine). A `core.sshCommand` in your own
  `~/.gitconfig` (or `~/.config/git/config`, read from your account's home,
  never one `HOME` or `GIT_CONFIG_GLOBAL` points elsewhere) or the system
  config is your setup and is allowed.
- None of this runs, and no extra git is asked, while no workspace sets
  `remotes` (pushes and PRs; `grant show` and doctor still read your remotes
  once for their note).

**What this protects against, and what it does not.** `remotes` stops an agent
that follows Workit's rules from carrying a permissive folder's grants to a
stricter workspace's repository by accident: a clone or fork of that repository
inside a permissive folder, a remote added by tooling, the same repository
spelled as https, `git@host:`, `ssh://` or an ssh host alias, and a push
redirected by `pushurl`, `pushInsteadOf`, `pushRemote`, an include or
`GIT_CONFIG_*`. It caps Workit's own verbs (`workit git push`, `workit pr`,
`workit release`, stack and CI verbs), and since #589 the raw commands too.

Grants govern only what leaves the machine or changes shared state: a raw
`git push` of branches (force and deletes included) needs `push`; a push of
tags (`refs/tags/*`, `--tags`, `--follow-tags`, a local tag's name) and `gh release
create|edit|delete` or `glab release create` need `release`; `gh pr
create|edit|ready` and `glab mr create|update` need `pr`; `gh pr merge` and
`glab mr merge` need `merge`. The shell hook denies such a command when the
grant of the workspace it targets forbids it, naming the workspace that caps it
and the `workit grant set` command; a granted one keeps today's nudge. Local
commands (`commit`, `stash`, `reset`, `rebase`, `switch`, `fetch`, `branch`,
…) are never judged by grants. A push target resolves as in `workit git push`:
the push remote or URL, `pushurl` and `insteadOf`, a local path through
symlinks, a `commondir` file, or `refs`/`objects` borrowed from another
repository; `--receive-pack`, an ssh command or a remote the shell computes
make it unknown, which grants nothing while a workspace claims remotes. A PR's
base is read from `-R`/`--repo` in any spelling (gh `[HOST/]OWNER/REPO` or
`GH_REPO`; glab `[HOST/]GROUP/REPO` or a URL, the host from `GITLAB_HOST` or
gitlab.com), even outside a git repository, else from the checkout as gh resolves
it: the `gh repo set-default` remote (`gh-resolved` = `base`, on a remote with one
push URL on the push remote's host, as the `pr` verbs require), else `upstream`
(when it has one push URL on that host), else `origin`. Every remote is judged by
its push URL, as `git remote get-url --push` gives it (`pushInsteadOf` and
`insteadOf` applied), like the verbs. Where the verbs would use the fork parent (no
usable `upstream`), the hook, which makes no forge API call, judges `origin`. Only when
none resolves, while a workspace claims remotes, is the raw command denied in
favour of `workit pr create`. `gh api`/`glab api` REST writes are judged like
their verb (a PR merge, a PR create or edit, a release); reads never are. Env
set in front of a nested shell (`GIT_DIR=… bash -c '…'`) counts. A
folder outside every workspace is judged only when its target is claimed by a
workspace that does not grant the action, and a workspace that grants the action
and claims nothing costs the hook no git call.

It is not a boundary against an agent that sets out to evade it. Not detected: a
push through an `ssh` program placed earlier on `PATH` (N1); a `gh` alias; a command the shell builds
(`$(echo git) push`); `curl` or `hub` against the forge API; GraphQL mutations
other than merges; `.git/hooks` scripts an agent writes; a claimed local path
spelled `ssh://localhost/<path>`; and `gh pr review|close` or `gh release
upload`, which grants do not govern. As the
[trust model](#trust-model) says, the hard boundary is your host's permission
prompt and sandbox: deny or ask on raw `git push` and on edits
to `PATH` in the repositories you want held to their workspace's grants.

**Forks.** In a fork whose `upstream` is a claimed repository, a push to your
own `origin` keeps the folder's grants; a PR whose base is the upstream, or a
push that a `pushurl`, `pushInsteadOf` or `pushRemote` sends to it, is capped
at the claiming workspace. `workit grant show` prints the push target and the
entry that caps it.

`remotes` decides where an entry's grants reach, so only you change it:
`workit workspace set work remotes=git@github.com:acme/*`
(a JSON array or a comma-separated list; `remotes=null` removes it) asks you
at your own terminal or [in a window](#when-a-window-asks-you), adding or
removing, and a headless shell is refused. `workit workspace add` at your terminal offers the
folder's `origin` as the default, and `workit workspace rm` of an entry with
`remotes` counts as a raise.

`workit grant show` and `workit doctor` (`grant_remotes`) warn when this
checkout's remote is claimed by another workspace (its grants are capped
there). When its workspace claims no remotes, they print a note (doctor:
`info`) with the command to set them.

## External repositories

`workit issue create|comment|close --repo <owner/name>` writes only inside
the workspace's own forge owners: the owner of the checkout's forge
repository (and of its push repository, for a fork), of the workspace
tracker (`issues.repo`), the workspace's `vcs.account`, and any repository
its [`remotes`](#remotes) claim. An owner is the repository's whole
namespace: on GitLab `group/sub/app` belongs to `group/sub`, so a project
elsewhere under `group` is another owner. Outside a checkout, `--repo` adds
no owner of its own. Any other repository is refused with `outside_owner` and an
unblock naming the command below, so a `pr` grant never lets an agent open
or comment on issues in someone else's repository by accident. Reading with
`issue view` is never refused.

List the other repositories the workspace may write issues to in its
`externalRepos`, as `owner/name` (`group/project` on GitLab) or `owner/*`
for a whole owner, without the host:

```bash
workit workspace set personal externalRepos='["BrainerVirus/workit", "acme/*"]'
```

Like `remotes`, it widens what an agent may do, so only you change it, at
your own terminal or [in a window](#when-a-window-asks-you): `workspace set`
asks you, and refuses a shell where it cannot. It is sealed with the grants, and Workit reads it only while
the [seal](#the-seal) is valid; under `WORKIT_WORKSPACE_NAME` only the
repositories both the named and the folder's entry list count.
`workit feedback --post` is not affected: it always posts to Workit's own
tracker with the account you name.

## Additive risk paths

A guarded append to a CI workflow (`&& (npm run x:check || echo …)`) keeps
a PR on at least the `focused` lane (see
[additive workflow edits](verification.md#additive-workflow-edits-and-dependency-bumps)).
When you trust such appends to a workflow, list it in the workspace's
`additiveRiskPaths` (globs, repo-relative), so its purely additive edits
follow the lane of the rest of the diff and you stop merging those PRs
with `--unverified`:

```bash
workit workspace set personal additiveRiskPaths='[".github/workflows/ci.yml"]'
workit workspace seal
```

**What you trust.** "Additive" is a shape rule, not a judgment of the
command: once a path is sealed, any command appended with `&&` to a step's
`run:` or a reusable workflow's command input skips review there (only a
small deny-list is refused: `curl`, `wget`, `npx`, `bunx`, `… dlx`, `gh`, and
any `push`, `publish` or `deploy` word). List only workflows whose appends you
would accept unread; `workspace set` repeats this before it asks.

It lowers a review gate, so only you change it: `workspace set` asks you at
your own terminal or [in a window](#when-a-window-asks-you), and refuses a
headless shell. It is sealed with the grants and read only while the [seal](#the-seal) is valid;
unsealed, `pr status` notes that it is ignored. Under
`WORKIT_WORKSPACE_NAME` only the globs both the named and the folder's
entry list count. An edit that is not purely additive (a `permissions:`,
`secrets:`, `on:` or `uses:` change, a removed step) stays on the full lane,
and the repository's own `.workit/risk-paths` still wins.

## Releasing

`release: true` (`workit grant set <workspace> release=true`, from your own
terminal) lets an agent finish a release or hotfix:

```bash
workit git push --release main --release develop --release v4.1.0
```

Only the git-flow production and develop branches and release tags (`v<digit>…`, or git-flow's `gitflow.prefix.versiontag` prefix, empty for bare `4.1.0`) are
accepted (outside git-flow, tags only); branches move fast-forward only, a
tag's commit must already be on the production branch (or on a branch in the
same push), and a tag moves only when the remote lacks it, in one atomic push that is verified and recorded as `release.pushed`.
Without the grant the push is refused with `grant_required` and this unblock.
A raw `git push` of git-flow main or develop, or of a tag, is denied with the
same command.
See [delivery](delivery.md#release-push).

### The release-notes gate

`releaseNotes: review` (the workspace's, or a release track's
`releaseTracks.<track>.releaseNotes`) holds every release until you approve
its notes ([configuration](configuration.md#release-notes)). The gate is
judged per release line, the line a tag or release branch resolves to, not
per track name, so remapping a review line's tags is lowering it too.

Lowering it is yours, like a grant raise: a `workit workspace add`, `set` or
`rm` that does either of these asks a y/N at your own terminal, where a yes
writes and reseals. A headless shell is refused (`grant_raise_refused`), and
an agent's [asks you in a window](#when-a-window-asks-you):

- takes `review` away from an entry or track: `releaseNotes=off|auto|null`,
  a track's own value, a whole-object `releaseTracks=…` that drops it, a
  change to an enclosing entry that a nested entry inherits, a new entry
  that lowers what its folders inherited, or removing an entry that gated
  anything (its folders may fall to an entry or the defaults);
- changes which line a tag or branch resolves to where the entry, or one it
  inherits from, has any `review` line: a track's `tagNamespace` or branches
  (`productionBranch`, `integrationBranch`, `baseBranch`, `mergeBackBranches`,
  `pullRequestTarget`, `naming`, `strategy`), a track or release package
  added or removed, a package's `tagNamespace`, the release tag prefix
  (`releaseTagPrefix`, the branch policy's or a profile's), or
  `defaultProfile`.

Raising it, keeping it, moving between `auto` and `off`, and any of those
mapping changes where no line is `review` stay open to an agent. A direct
edit of `workspaces.json` is caught by the [seal](#the-seal).

With `WORKIT_WORKSPACE_NAME` naming another entry, `releaseNotes` is the
stricter of the named entry and the folder's own (as grants are): a line
that is `review` in either stays `review`.

The gate also follows the tag itself. When `release finish`,
`git push --release` or `release tag` publishes a tag that starts with the
`tagNamespace` of a `review` track, the notes stay `review` whatever line the
tag resolved to.
A tag prefix that comes from outside `workspaces.json` (git-flow's
`gitflow.prefix.versiontag` in the repository's git config, a profile picked
with `WORKIT_PROFILE`, or the entry `WORKIT_WORKSPACE_NAME` names) can make
`nun/v2.0.0` resolve to the workspace line instead of the review track
`nun/`, but it still needs approved notes. The review tracks counted are the
current entry's, the last seal's when `workspaces.json` no longer matches it,
and the folder's own entry's under `WORKIT_WORKSPACE_NAME`. One exception
keeps nested lines free: a tag that resolved to a track whose own namespace
sits inside the review one (an `auto` track `app/lts/` inside a `review`
track `app/`) keeps that track's mode, when the same configuration maps it.
A `review` track with no `tagNamespace` reads the same tags as the workspace
line, so a tag that ties the two takes the stricter `review`. A tag under no
review namespace keeps its line's mode.

## Merging

`merge: true` and `merge: "verified"` both merge only a READY PR whose head
has the verdict its [review lane](verification.md#review-lanes) asks for
under `verification: "proportional"` (none for `none`, the author's `--self`
for `self`), else an accepted independent `verified` or `tests-verified`
verdict (`workit ledger check`; `type-check-only` never counts). Without it,
`pr merge` refuses with `NEEDS_VERDICT` and `stack land` stops at
`no_verdict`; the unblock names the verifier route.

A raw merge skips both checks, so inside a Workit workspace the shell hook
denies it on every host and names `workit pr merge`: `gh pr merge`, `glab mr
merge`, and `gh api`/`glab api` writes to a merge endpoint
(`repos/{owner}/{repo}/pulls/<n>/merge`, `repos/<o>/<r>/merges`,
`projects/<id>/merge_requests/<iid>/merge`, with `-X`/`--method` or fields
in any order) or a GraphQL merge mutation. The same hook applies the
protected-branch and branch-name checks to raw `git push` and branch
creation through plain git aliases, `push.default`, glob refspecs, `stash branch`,
`update-ref`, `fetch <src>:<dst>`, `symbolic-ref`, wrappers, `if`/`for` bodies
and one `bash -c` script. It refuses a raw `git commit`, `cherry-pick`,
`revert`, `am` or `merge` on a protected branch, naming the workit verb. It
reads the command as written;
server-side branch protection stays the backstop.

Only under `merge: true` can you merge without a verdict, and only by
asking for it: `workit pr merge --unverified --reason "<why>"` (or `workit
stack land --unverified --reason "<why>"`). `--reason` is required. Before
the merge call Workit records a `merge.unverified` ledger row with the
session, the PR, its head and the reason. If that row cannot be written,
nothing merges. `--unverified` covers a missing verdict, never a rejection:
a current independent `failed` or `blocked` verdict refuses it with
`failed_verdict` until a new independent verdict on the head supersedes it.
Under `merge: "verified"`, `--unverified` is refused with
`unverified_refused`, and without a merge grant with `grant_required`. Agents
pass `--unverified` only when the user asks for it.

Before 8.0, `merge: true` merged without a verdict check. To keep that
behavior for a merge, pass `--unverified --reason "<why>"`. To forbid the
bypass, switch to `workit grant set <workspace> merge=verified`.

## Managing grants

```bash
workit grant show [<workspace>] [--all]
workit grant set personal merge=verified defaultEndpoint=pr verification=independent
workit grant unset personal merge
```

Raising a grant (including any step up `defaultEndpoint`'s
`commit` < `pr` < `green` < `merged`, and
any step down `verification`'s `independent` > `proportional` > `self`,
including unsetting it) needs you: a y/N at an interactive terminal (one key,
Enter declines), or [a window](#when-a-window-asks-you) in an agent's shell
(an agent marker such as `CLAUDECODE`, `OPENCODE`, `CURSOR_AGENT`,
`PI_CODING_AGENT`, `AI_AGENT`, `AGENT` or any `CODEX_*`). A headless shell, and
an agent's where no window can open, is refused with `blocked` and the command
to run yourself. Lowering is always
allowed. Each write keeps `workspaces.json.bak`. `grant set` prints each key
it changed as `old -> new` (raise green, lower yellow, unchanged dim; plain
under `NO_COLOR` and in pipes).

That check keeps a cooperating agent out; it is a deterrent, not a boundary, because an
agent could hide its markers and fake a terminal. The host's prompt is what stops a
determined one. For `workit grant set` that prompt is replaced by [the window](#when-a-window-asks-you);
if you want the host's too, write your own `ask` rule (Claude Code) or `prompt` rule (Codex)
for it: setup and upgrade keep it. Without a window OpenCode asks; a yes there still meets the
CLI's own refusal, so a grant changes only from your terminal.

On OpenCode a merge the workspace does not grant needs no grant change: the
agent runs `workit pr merge` as its own plain call, and OpenCode's prompt
asks you to allow that one merge ([approvals](approvals.md#one-merge-the-workspace-does-not-grant-on-opencode)).
The yes writes no grant, and every other merge gate still applies.

## Default endpoint

`defaultEndpoint` says how far an agent goes when a request implies delivery
(fix, implement, ship) but names no endpoint:

| Value | The agent stops at |
| --- | --- |
| `commit` | a local commit on a policy-compliant branch (default) |
| `pr` | the pushed branch with its PR open |
| `green` | the PR merge-ready: it keeps babysitting without asking (`workit ci wait` in the background, one `workit ci rerun` for a clear flake or infra failure, otherwise a fix; review threads answered; the branch rebased when the forge requires it; a draft marked ready) until CI is green, threads are resolved and the verification gate is met. It never merges |
| `merged` | everything in `green`, then `workit pr merge` once the verdict the merge gate asks for is recorded |

The configured endpoint applies only when the request names none; an
explicit "babysit this PR" stops at merge-ready. The agent stops early only
for a new consequential choice, a host denial, a review comment that needs a
product decision, a required branch update that keeps repeating because the
base keeps moving, or after 3 failed fix attempts on the same check. `workit
pr status` reports a `babysit` step for the loop (see
[delivery](delivery.md#babysitting-a-pr)).

The effective endpoint follows the grant checks the delivery verbs make.
`pr`, `green` and `merged` act as `commit` when the `push` or `pr` grant is
false, or when explicit grants have no `vcs.account`. `merged` acts as
`green` without the `merge` grant. `workit grant show` says so and names the
unblock:

```text
  default endpoint: merged (effective: green, merge grant missing; if the user wants this, run this and a window asks them (where none opens, they run it in their own terminal): workit grant set personal merge=verified) (...)
```

`grant show --json` carries `defaultEndpoint` (the endpoint as read),
`configuredEndpoint` (the raw stored value, `null` when unset),
`effectiveEndpoint` and, when it is lower, `endpointReason`. A value this
version does not know is reported (`endpointIssue`) and read as `commit`;
the rest of the file still applies.

When workspace globs overlap, the match with the most literal path components
wins; equally specific matches need an explicit workspace name. A checkout no
glob covers can still match by its origin ([remotes](#remotes)).
After you move or rename a repository, `workit workspace set work
glob=~/code/new/*` points the entry at the new folder and
keeps its grants (a leading `~` is your home); like `remotes`, it asks you at
your own terminal or [in a window](#when-a-window-asks-you). A glob that is not an
absolute path (`**`, `relative/*`), has a `..` part, or starts at the
filesystem root or your home folder itself (`/**`, `~`, `~/*`) is refused:
name the folder the checkouts live in.
`workit workspace list` shows which entry applies to the current directory and
why; `workit workspace add|set` adds or edits an entry without the wizard and
never raises a grant. `workit workspace rm` removes one; when another entry or
the defaults could give its folders more, it is a raise like `grant set`, with the
same question ([config files](configuration.md#config-files)). `workspace rm a b c`
asks once and lists only the entries whose globs can match the removed folders.
`workit workspace set --global models.roles.verifier.claude_code=sonnet` edits
the file's top-level `models` key (grant keys are refused, as in `workspace set`). The
`WORKIT_CONFIG`, `WORKIT_CONFIG_DIR` and `XDG_CONFIG_HOME`
overrides never redirect grants, the endpoint, verification, the account
requirement or remote claims: those are always read from the account's own
`workspaces.json`, and a redirect only adds a cap at the defaults. While one is
set, each grant is the stricter of the default and the account's value, the
endpoint is `commit`, verification is the stricter of `proportional` and the
account's, and `youtrack.writes` is `ask`. A redirect never raises anything
the account's sealed file does not give.

## The seal

The hooks predict writes from a command's text, so a program that computes
the path at run time can still rewrite `workspaces.json`. The seal is checked
when grants are read instead, however the file was written.
`workspaces.json.seal`, beside `workspaces.json` in the account's config dir
(no `WORKIT_CONFIG`, `WORKIT_CONFIG_DIR`, `XDG_CONFIG_HOME` or
`WORKIT_STATE_DIR` moves it), holds a hash of each entry's authority fields
and their last sealed values: `name`, `glob`, entry order, `remotes`, the
forge identity (`vcs.provider`, `vcs.account`, `vcs.tokenFile`, `vcs.host`),
`autonomy`, legacy `autoApprove`, `defaultEndpoint`, `verification`,
`youtrack.writes`, `youtrack.autoHosts`, and (from seal version 2) the
release-notes gate: `releaseNotes`, each release track's `releaseNotes`, and
what maps tags and branches to release lines (each track's `tagNamespace`,
branches, `naming` and `strategy`, each release package's `tagNamespace`,
`releaseTagPrefix`, the branch policy's and each profile's
`releaseTagPrefix`, and `defaultProfile`). `vcs.defaultTargetBranch`, roles, the rest of the branch
policy, checks and the other release-track fields are outside it.

A seal written before version 2 still checks only the fields it held, so it
stays valid after the upgrade and your grants and `releaseNotes` read as
before, with no step from you. It does not yet catch an edit that lowers
`releaseNotes`: `workit workspace seal` offers to seal again and lists the
release-notes fields it would add, and any write from your own terminal
while the seal matches seals at version 2 by itself. A write from anywhere
else keeps the seal at its version, so an agent never vouches for a
`releaseNotes` you did not seal.

`workit workspace seal` shows what changed since the
last seal (the first time, every authority field) and writes the seal when
you answer y at your own terminal; n writes nothing. In an agent's shell it
[asks you in a window](#when-a-window-asks-you), and it is refused where none
can open. The hooks deny an agent's writes to the seal on every host,
the same as to `workspaces.json`. The writers keep it current where that is
safe: `workit grant set|unset`, `workit workspace add|set|rm` and the setup
wizard reseal by themselves at your terminal when the seal matched before the
write; elsewhere (an agent, a script) only a write that lowers the sealed
values reseals. Any other change leaves the file unsealed, and the verb says
so with the command; at your terminal it shows the change and offers to seal.
A write to a redirected config file never touches the seal.

An existing setup has no seal yet. Then every authority value is the stricter
of the file and the defaults: anything above them (a merge or release grant,
an endpoint past `commit`, `verification: self`, `youtrack.writes: auto`) waits
for the seal. `workit upgrade` and `workit setup` at your terminal show the
fields once and offer to seal them. The upgrade that first installs a sealing
CLI (2.0 and later) asks as soon as the new CLI takes over, `--yes` or not, whenever it runs at
your terminal outside an agent; afterwards a plain `workit upgrade` or
`workit setup` asks, and `--yes`, `--json`, `--preview` or `--dry-run` do not.
`workit doctor` warns (`grant_seal`, also under "Left after upgrade") until
you do.

When a seal exists and the file no longer matches it, or the seal is
malformed or unreadable, nothing the change raised is honoured:

- each grant is the stricter of its current and last sealed value (the
  default when the seal holds none), and so are `defaultEndpoint` (the lower)
  and `verification` (the stricter);
- `youtrack.writes` falls back to `ask`;
- `releaseNotes` stays `review` on every line that was sealed `review`, so
  `release finish` and `git push --release` keep asking for approved notes:
  the workspace's or a track's own value, and a tag or branch the change
  moved onto another line (a track whose namespace or branches changed now
  sharing a sealed review track's, a new package namespace inside one, or a
  new tag prefix that puts a line's tags inside one, even when that track's
  own keys are as sealed), and any tag under a sealed review track's
  namespace; when the seal holds no `releaseNotes` to compare (a version-1
  or unreadable seal), it is `review` wherever a workspace covers the folder;
- every remote claim, current or sealed, caps the checkouts it claims;
- where a sealed entry still covers the checkout, the forge identity must be
  the sealed one: a changed `vcs.provider`, `account`, `tokenFile` or `host`
  blocks the forge verbs (`identity_unsealed`) before any token is read.

A broken seal never raises anything, and settings outside that list (roles,
branch policy, checks) still apply. The note in `workit grant show` and each
grant denial names the fix: if you made the change, re-seal from your own
terminal with the command the note gives. With no seal, under a redirect or
for an entry the seal does not hold, the identity is the file's as before,
and the grants are at most the defaults.

## Trust model

This stops an honest agent from raising its own grants, not an adversarial
one: a process that drives a pseudo-terminal, clears the agent markers or
edits `workspaces.json` directly can get past it (with a seal, only by also
forging the seal: it is a check, not a proof, D18). `vcs.json` hosts are
neither sealed nor write-guarded. The hard boundary is your
host's permission prompt: deny or ask on `workit grant set` and on edits under
`~/.config/workit`, and allowlist only read verbs (such as `workit pr status`
and `workit grant show`). The block `workit setup` writes follows that rule:
it allows Workit's gated delivery verbs and the calls that ask you
[in a window](#when-a-window-asks-you), and asks for `--unverified`. On Claude Code and OpenCode it also writes the host's
own deny rules for `workspaces.json` and its seal, which hold even when a
hook cannot load (`workit doctor` row `native_deny`;
[hosts](hosts.md#host-permissions-workit-setup)).

A legacy `autoApprove` setting is read once as grants (its merge class becomes
`merge: "verified"`) and folded into `autonomy` on the next `workit grant`
write.
