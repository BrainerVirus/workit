# Delivery and stacks

The delivery verbs do the mechanical part of shipping and record what they
observed in the run ledger. Each one checks the workspace
[grants](grants.md) where it applies; a host deny always wins.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/delivery-loop-dark.svg">
  <img alt="The delivery loop: shape, worktree, check (exit 0, recorded), pull request, CI polled with no model, a verdict from a session that is not the author, merge when granted, delivered once the forge confirms; red CI or a review thread sends a babysitter back to fix it." src="../assets/delivery-loop.svg" width="880">
</picture>

In detail:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/delivery-dark.svg">
  <img alt="Delivery loop: shape, implement in its own worktree, workit check (a passing run of the same clean tree is reused), workit pr create, workit ci wait polling with no model (a babysitter agent starts only on red CI or a review thread), a non-author verifier&#x27;s verdict at the head SHA once per PR after the last push, workit pr merge when granted, verify-delivery" src="../assets/diagrams/delivery.svg">
</picture>

Grants are read for the folder the verb runs in, while git follows
`GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`,
`GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES` and
`GIT_NAMESPACE`. With any of them set, the grant-gated verbs (`git push`,
`release start|finish|publish`, `pr create|merge|ready|edit`,
`stack sync|restack|land`, `ci rerun`) refuse with `git_env_redirect`
and name the variables: unset them, or `cd` into the repository and run the
verb there. Read-only verbs still run under them, so a dotfile repository
keeps working. The shell hook likewise denies a raw `git push` that one of
these points at a protected branch, or at a repository it cannot read
(`GIT_DIR=$X git push`). A folder whose `.git` is a `gitdir:` file or a
symlink into another checkout's repository is capped at that checkout's
grants, and at none when no checkout owns the git directory (a
`--separate-git-dir` repository). The same holds when the git directory's
`refs`, `objects`, `config`, `packed-refs` or `commondir` resolve into
another repository (a shared `hooks` or `info` folder does not count), and a
repository with no `.git` entry (bare, or a bare-style folder) gets no
grants.

## Branch, commit, push

```bash
workit git branch feature/x [--base <b>] [--track <t>] [--carry]   # policy-checked name, from the fetched default target; --carry brings uncommitted changes along
workit git branch --kind feature|bugfix|release|hotfix --slug <s>   # the kind picks the base (per preset, below)
workit git commit -m "feat: x" -- <paths>       # convention-checked; --all takes every change
workit git stage --patch <file|->                # stage selected hunks (a unified diff) in the index only
workit git stage -- <paths> / workit git unstage -- <paths>   # whole paths in or out of the index (`git add` is an alias of `stage`)
workit git commit --staged -m "fix: y"          # exactly the index, nothing added
workit git commit --amend (-m <msg> | --no-edit) # reword or extend the last commit; -F <file|-> reads the message
workit git commit --allow-empty -m "chore: retrigger"
workit git push [--set-upstream] [--force-with-lease]   # `push -u origin <current branch>` is accepted; another branch name is refused
workit git push --release main,develop,v<version>   # finish a release or hotfix (release grant); a comma list, a repeated flag, or both
workit git rebase [<base> | --onto <base>]   # replay the branch onto its freshly fetched base (default origin/<trunk>; `rebase origin/main` is `--onto origin/main`, always fetched and read from refs/remotes, never a local branch named `origin/main`); a conflict only in the changelog is merged entry by entry and the rebase goes on, any other conflict aborts, lists the paths and names the merge that settles it; then push --force-with-lease
workit git merge [<base>]   # merge the freshly fetched base (default origin/<trunk>) into the branch through the repo's hooks, when a rebase is unwanted or conflicts; history is kept, so the next workit git push needs no force
workit git merge --continue [-m <msg>]   # after a conflict: stages the resolved paths (none may keep conflict markers, and a changelog both sides changed has to be right) and commits the merge (linted message, session trailer, every commit hook)
workit git merge --abort   # drop the merge in progress; the branch is back at its tip
workit git sync [<remote>]   # fast-forward the current branch (including a protected branch like main) to its freshly fetched remote (--ff-only); requires a clean working tree and refuses if the branch has local commits of its own
workit git hold --why "<the user's words>" | --clear   # the user said not yet: the Stop hook stops asking to push or open a PR for this branch
```

`workit git merge` makes a clean merge's commit with `workit git commit`'s
rules, so the repository's `pre-commit` and `commit-msg` hooks run on it and
it carries the Workit-Session trailer. A conflict stops with the merge in
progress (exit non-zero, `conflicts` in `--json`): resolve the listed paths,
then `workit git merge --continue`. A changelog is mended by the command the stop
prints ([when a changelog stops a merge](changelog.md#when-a-changelog-stops-a-merge)). A hook that refuses the merge commit
leaves the merge in progress too: fix what it named and run `--continue`.

Raw git that skips the repository's hooks is refused in a Workit workspace:
`git -c core.hooksPath=<anything>` (also spelled `--config-env`,
`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_PARAMETERS`, an earlier
`git config core.hooksPath …` in the same command, or a git alias) on
`commit`, `merge`, `push`, `cherry-pick`, `revert` or `am`, and
`--no-verify` on `commit`, `merge`, `push` and `am` (`-n` on `commit` and
`am`; on `push`, `-n` is `--dry-run` and runs). The refusal names the workit
verb to use instead: `workit git commit`, `workit git merge [--continue]`,
`workit git push`. It is a cheap check against a mistake, not a lock.

When the user says not yet ("no PR yet", "don't push"), record it once with
`workit git hold --why "<their words>"`. The Stop hook then stops asking to
push or open a PR for the branch, across new commits, until a
`workit git push` moves the branch or `workit git hold --clear` ends it. A hold
grants nothing and leaves the endpoint as it is (`workit grant show`); it only
silences the push and PR reminder.

### Branch kinds per preset

Where a branch starts and its PR lands when `--base` (or `pr create --base`)
is left out, per branch-policy preset:

| Kind                  | git-flow                        | github-flow | custom                                                         |
| --------------------- | ------------------------------- | ----------- | -------------------------------------------------------------- |
| `feature/`, `bugfix/` | develop → develop               | main → main | default target → default target, if the policy allows the kind |
| `release/`            | develop → main, then merge back | main → main | the same, if allowed                                           |
| `hotfix/`             | main → main, then merge back    | main → main | the same, if allowed                                           |

github-flow allows any name, so every kind (and any other name) starts from
and lands on main; trunk-based does the same on its trunk. custom starts every
allowed kind from its default target (`vcs.defaultTargetBranch`, else
`develop`) and refuses a kind its `allowed` patterns do not cover, naming its
own kinds (`custom: task/*` suggests `task/x`, never a git-flow kind). Only
git-flow refuses an explicit base or PR target (below) and reminds about
merging back.

The git-flow route in detail:

| Kind                  | Starts from | PR lands on | Then                                           |
| --------------------- | ----------- | ----------- | ---------------------------------------------- |
| `feature/`, `bugfix/` | develop     | develop     |                                                |
| `release/`            | develop     | main        | merge main back into develop, tag `v<version>` |
| `hotfix/`             | main        | main        | merge main back into develop, tag `v<version>` |

develop is the workspace's `branchPolicy.developBranch`, else the default
target when it is not the production branch, else `develop`; production is
`main`, else `master`. A positional name routes by its prefix
(`workit git branch release/4.1.0`). Once develop exists, an explicit
`--base` or PR `--base` that is the other long-lived branch is refused
(`gitflow_base` / `gitflow_target`: a feature from main, a hotfix from
develop); a release or hotfix PR into develop (the back-merge) is allowed, and
a stack parent stays a valid base. github-flow, trunk-based and custom route
every kind to the default target; [release tracks](configuration.md#release-tracks)
take precedence over all of this.

`pr create` on a release or hotfix branch reminds you to merge back into
develop; `pr merge` of one into main reports `merge back` (`mergeBack` in
`--json`). `pr create --base develop` on the same release or hotfix branch
opens the back-merge PR: an open PR is reused only when both its head and its
base match (a forge reply without the base field is matched on head alone).
Once a branch has open PRs into two bases, `pr status`, `pr merge` and the
other PR verbs without `--pr` refuse with `ambiguous_pr`, naming both, rather
than pick one.

A name with a prefix the policy does not allow is refused with that policy's
allowed kinds and the closest of them (git-flow: `fix/` → `bugfix/`, `chore/`,
`docs/`, `refactor/` → `feature/`; custom: the nearest of its own kinds, else
its first). `--kind chore` suggests the closest kind the policy allows; when
the policy's kinds are not ones `--kind` takes (a custom `task/*`), it names
the branch to pass instead, and github-flow says any non-protected name works.

### Releases: start, finish, publish

`workit release` runs a git-flow release or hotfix without the git-flow
binary, with `git flow release finish` semantics. The release branch stays
local: the version bump, changelog, docs and late fixes are ordinary
`workit git commit`s on it. `release start` records a hold on the branch (as
`workit git hold` does), so the Stop hook does not ask to push it; the push
by `finish` or `publish` ends the hold.

```bash
workit release start 1.4.0 [--hotfix] [--track <t>]   # release/1.4.0 from develop (hotfix/ from main), local only
workit git commit -m "chore(release): 1.4.0" -- package.json CHANGELOG.md
workit release finish [1.4.0] [--track <t>] [--dry-run]
workit release publish [1.4.0]                         # opt-in: the only verb that pushes the release branch
```

`start` refuses while another release (or hotfix) of the same line is open
(`release_exists`), when the tag already exists, and when the local base has
commits its remote lacks (`base_unpushed`); it branches from the fetched
remote base and records `release.started`.

`finish` first checks: no merge or rebase in progress, no uncommitted changes
to tracked files, production and every merge-back branch not behind their
remote (`branch_behind`; a missing local branch is created from the remote)
and ahead of it only by this release's own merges (`branch_ahead`: the push
would publish other unpushed commits),
the release branch not behind its published copy, the tag free locally and on
the remote (`tag_exists`), and the `release` and `push` grants (`--dry-run`
stops here and lists each step as done or todo). Then, each step recorded as a
ledger row:

1. `git merge --no-ff` of the release branch into production
   (`release.merged`);
2. an annotated tag `<prefix><version>` on that merge, its message the
   version's `CHANGELOG.md` section (`## [1.4.0]`, `## 1.4.0` or
   semantic-release's `# [1.4.0](…)`), else `Release <version>`
   (`release.tagged`);
3. `git merge --no-ff` of the tag into develop and every merge-back branch of
   the track (`release.merged_back`): git-flow merges back through the tag;
4. `git branch -d` of the release branch (`release.branch_deleted`);
5. the atomic `workit git push --release` of production, the merge-back
   branches and the tag (`release.pushed`). The release branch is never in
   it; a published one is deleted on the remote at the tip it had, as
   git-flow does;
6. a GitHub or GitLab release on the tag with the
   [release notes](#release-notes) (`release.forge_released`; none for a
   local-path remote, and none under `releaseNotes: off`:
   `release.notes_skipped` says why);
7. `verify-delivery released` on the tag (`delivery.verified`), then
   `release.finished`.

As in git-flow, a hotfix finished while a release branch is open merges back
into that release branch instead of develop (the release carries it there);
the release branch is still never pushed. A workspace whose branch policy sets
`integration: "pr"` gets a warning before anything merges that the remote may
require pull requests on production.

An interrupted finish (a merge conflict, a failed push, a forge error) prints
the `resume` command (`workit release finish <version>`). The rerun reads the
repository and the ledger: a merge already in production, an existing tag, a
merge-back branch that already holds the tag and a deleted branch are skipped,
and an existing forge release is found rather than created again. On a merge
conflict, resolve it and `git merge --continue` first.

The tag prefix is git-flow's `gitflow.prefix.versiontag` (empty means bare
`1.4.0` tags), else `v`; a
release track adds its `tagNamespace` (`nun/v1.4.0`). On a release track
(`--track`, or the checkout's), the branch follows the track's naming
(`release/nun-{version}`), starts from its integration branch, lands on its
production branch and merges back into its `mergeBackBranches` (default: its
integration branch).

Outside git-flow (github-flow, trunk-based, custom, or a track whose
`strategy` is not gitflow) the trunk moves only through review, so `finish`
pushes the release branch and opens a release PR into the trunk instead; tag
the merged commit and push it with `workit git push --release <tag>`. The PR
body is the [release notes](#release-notes), and that push publishes the
GitHub or GitLab release on the tag with them, unless `releaseNotes: off`.

A monorepo package with its own release line (`releasePackages` in the
workspace) is released with `workit release package <name> <version>
[--at <ref>] [--latest] [--dry-run]`: it tags `<namespace><version>`
(`pkg-a@0.1.0`) on the workspace's release commit (by default the newest
release tag on the remote production branch), pushes the tag under the
`release` grant, publishes its forge release from the package's changelog,
not marked Latest unless `--latest`, and verifies it
([release packages](configuration.md#release-packages)).

A repository that releases by pushing a tag (GoReleaser and similar,
github-flow with no release branch) uses `workit release tag v<version>`
instead: under the `release` grant it tags the green remote trunk without
moving a local branch and pushes the tag; `--wait` first waits for trunk CI
still running after a merge, then for the release workflow and the forge
release. `workit release notes edit <tag> --from-changelog` puts a published
release's changelog section at the top of its notes. See
[tag-driven releases](release.md).

#### Release notes

The forge release body is written for users, not the changelog verbatim:

```markdown
## Highlights          <!-- 1-3 bullets the agent writes; omitted when empty -->
## Breaking changes    <!-- the Removed section and any bullet marked BREAKING; omitted when none -->
## Changes             <!-- the version's ### Added/Changed/Deprecated/Removed/Fixed/Security -->
**Full changelog**: https://github.com/o/r/compare/v1.3.0...v1.4.0
```

The compare link starts at the latest earlier tag with the same prefix
(GitLab: `/-/compare/a...b`); without one it is left out. The changelog is the
workspace's first `changelogPath` (default `CHANGELOG.md`). The tag message
stays the changelog section.

- `workit release notes draft <version>` also compares detectable public
  surfaces (CLI verbs/flags, config schema keys, and `package.json` `bin` /
  subpath `exports`) since the previous release tag and lists any newly added
  surface items that appear in no user doc (`undocumentedSurface` in `--json`).

```bash
workit release notes draft 1.4.0 [--reset]   # write .git/workit/release-notes/1.4.0.md and print it
workit release notes show 1.4.0              # the draft and whether it is approved
workit release notes approve 1.4.0           # the host asks the user (Claude Code), else their terminal
```

A [release package](configuration.md#release-packages) (`pkg-a@0.1.0`) has
its own draft, from its own changelog: `workit release notes draft pkg-a@0.1.0`.

The draft lives in the git directory, never in a commit. The agent adds a
`## Highlights` section at its top from the user's pointers; running `draft`
again rebuilds the rest from the changelog and keeps the Highlights unless
`--reset`. The workspace's (or release track's)
[`releaseNotes`](configuration.md#release-notes) decides what `finish` does:

- `auto` (default): it publishes the draft, else the notes built from the
  changelog section (no Highlights).
- `off`: no forge release; merge, tag and push still happen.
- `review`: `finish` and `finish --dry-run` exit 3 with
  `release_notes_unapproved` before any merge, tag or push until the newest
  `release.notes.approved` row holds the sha256 of the current draft; the
  release body is then exactly that draft; an edit after the approval needs
  a new one. The agent shows the user the full draft in chat, then runs
  `workit release notes approve <v>` as its own plain call:
  - On Claude Code (auto mode included) the host asks the
    user on that call, showing the whole draft. Yes records the approval of
    exactly the text shown: the call carries a one-use ticket bound to the
    session, the turn and the draft's sha256, and a draft edited before the
    call runs is refused (`approval_not_bound`); the next prompt shows the
    new text. A `--package <name>` call is not asked on: use the package's
    tag (`workit release notes approve pkg-a@0.1.0`).
  - Where nobody sees a prompt (`bypassPermissions`, `dontAsk`,
    `claude -p`) or on the other hosts, nothing is
    approved: the call refuses with one command for the user's own terminal.
    There `approve` prints the notes and asks the user to type the version;
    it refuses an agent shell or a session without a terminal, as raising a
    grant does.

Outside git-flow the same modes apply in two places:

- `finish` opens the release PR with the notes as its body (`off`: the
  changelog section, as before). Under `review` it refuses
  (`release_notes_unapproved`) before pushing the branch or opening the PR.
- `workit git push --release <tag>`, after the PR merged and the merge is
  tagged, creates the forge release with the notes: the draft, else built
  from the changelog section at the tag (`auto`), only the approved draft
  (`review`: an unapproved or edited draft refuses before anything is
  pushed), or none (`off`). A tag whose forge release exists is found, not
  recreated, so a rerun after a forge error only publishes.

A resumed finish finds an existing forge release instead of creating it again.

### Changelog in automatic releases

A pipeline that cuts releases on merge or on a tag never moves `## [Unreleased]` by itself.
`workit changelog release <x.y.z>` does: it moves the entries into `## [x.y.z] - <date>` and
writes them as release notes, local only, with no grant
([releasing the entries](changelog.md#releasing-the-entries)). Each job needs the release tags:
check out with full history (`fetch-depth: 0`) or `git fetch --tags` first.

semantic-release, with `@semantic-release/exec` before `@semantic-release/github` and
`@semantic-release/git` committing `CHANGELOG.md`:

```js
["@semantic-release/exec", {
  generateNotesCmd: "npx -y @workit-dev/cli changelog release ${nextRelease.version} --no-write --notes-out -",
  prepareCmd: "npx -y @workit-dev/cli changelog release ${nextRelease.version}",
}],
```

GoReleaser, on the pushed tag (the tag already holds the entries, so they go to its version).
`${GITHUB_REF_NAME#v}` strips a `v` prefix; with another prefix, strip that one and pass it as
`--tag-prefix <prefix>` (for example `--tag-prefix app-v` for `app-v1.4.0`), or the roll reads
the wrong tags:

```yaml
- uses: actions/checkout@v4
  with: { fetch-depth: 0 }
- run: npx -y @workit-dev/cli changelog release "${GITHUB_REF_NAME#v}" --no-write --notes-out release-notes.md
- uses: goreleaser/goreleaser-action@v6
  with: { args: release --clean --release-notes release-notes.md }
```

release-please, with `skip-changelog: true` so Workit keeps the file: once a release is
created, put its entries in the forge release body:

```yaml
- run: npx -y @workit-dev/cli changelog release "${{ steps.release.outputs.version }}" --no-write --notes-out notes.md
- run: gh release edit "${{ steps.release.outputs.tag_name }}" --notes-file notes.md
```

A release that never writes back to the trunk leaves the entries under `[Unreleased]` there.
`workit changelog roll` on a later branch moves each into the release whose tag first holds it,
so the trunk catches up in one PR; rerunning it changes nothing. `pr create --changelog` and
`workit changelog apply` run the same roll before they add an entry, so the next PR that adds one
carries the move in its changelog commit.

### Release push

`workit git push` never pushes a protected branch. Finishing a release or
hotfix can need protected branches and the release tag on the remote, so
`workit git push --release <ref>` (a comma list such as `--release main,develop,v1.4.0`, a repeated flag, or both) pushes:

- in git-flow, the production and develop branches (and a git-flow release
  track's production, integration and merge-back branches); in github-flow,
  trunk-based and custom, no branch (a protected trunk moves only through a
  reviewed PR); and release tags (`v<digit>…`, or `<prefix><digit>…` when
  `gitflow.prefix.versiontag` is set, empty included; a track's tags start
  with its `tagNamespace`, e.g. `nun/v1.0.0`; a release package's tags,
  `pkg-a@0.1.0` or its own `tagNamespace`, whose forge release is never
  marked Latest) in every preset whose commit is
  already on the remote production branch (git-flow production, a track's
  production, else the default target) or on a branch in the same push
  (`tag_unreleased` otherwise). Any
  other branch or tag is refused (`release_push_refused`, with a preset's own
  unblock);
- branches fast-forward only (never forced, `non_fast_forward` otherwise), and
  a tag only when the remote lacks it or already has it at that commit
  (`tag_exists`: a release tag never moves);
- in one atomic push, then verifies every remote tip and records one
  `release.pushed` ledger row.

It needs the `release` grant (off by default; `workit grant set <workspace>
release=true` from your own terminal or [in a window](grants.md#when-a-window-asks-you)) and the `push` grant with its account
check. Inside a Workit workspace, every host's pre-shell hook denies a raw
`git push` onto git-flow main or develop and a raw tag push (`git push origin
v1.0`, `refs/tags/…`, `--tags`), naming this command and the grant;
`--follow-tags` is denied like `--tags`, naming the same push without it.
Outside git-flow a raw push of the trunk gets
the plain protected-branch deny. `--mirror` is denied. A raw push that would
create a branch name the policy does not allow (`HEAD:chore/x`,
`HEAD:refs/heads/chore/x`, `-u origin chore/x`, the current branch, or any
local branch under `--all`/`--branches`) is denied with the allowed kinds and
the closest name; a branch the remote already has (a legacy or bot branch),
and a delete (`--delete`, `:chore/old`), is never judged.

- `git branch` refuses (`dirty_worktree`) when tracked changes outside
  `docs/` would ride along to the new branch: commit them first, or pass
  `--carry` to take them along, still uncommitted. When the base the route
  names does not exist in the clone (git-flow's `develop` in a main-only
  clone) and no `--base` is given, it starts from the repository's trunk
  (origin's default branch, else `main`, else `master`) and says so.
- A `wip: <state>` subject (a handoff checkpoint) that the commit convention
  refuses is committed as `chore: wip <state>`, and the output says so. When a
  failing pre-commit hook names its own fix (`run bun run format`), the
  refusal ends with `workit check --name fix -- <that command>`, then the same
  `workit git commit`.
- `git branch` and `git commit` apply the workspace branch and commit policy,
  never commit to a protected branch (except the root commit of an empty
  repository: no ref of any kind and no commit), and never sweep in changes you did not
  name. A subject the conventional policy refuses (`commit_style`) names the
  allowed types and offers a rewrite as the retry: `KEY-123: fix the prompt`
  becomes `fix(<scope>): fix the prompt (KEY-123)` and `security(db): x`
  becomes `fix(db): x`. Commits carry a `Workit-Session:` trailer unless the workspace sets
  `trailers: false` ([configuration](configuration.md#config-files));
  `--trailer "<key: value>"` adds another. An amend keeps the old
  commit's trailers (`--no-edit` keeps the whole message; a new `-m`/`-F`
  message gets the old trailers carried over) and never repeats one.
  `--amend` refuses a commit that is already on the default target or a
  protected branch, and suggests a forced push only when the amended commit
  was on the branch's own upstream. With no configured branch policy,
  the repository's local and `origin` branches pick it (`workit doctor` shows
  `preset: detected (…)`): `develop` means gitflow, `main` alone
  github-flow, `master` alone trunk-based.
- Raw branch creation is checked too: every host's pre-shell hook advises on
  `git switch -c|-C`, `git checkout -b|-B`, `git branch [-m|-c]` and
  `git worktree add -b|-B` (attached values like `-bchore/x` too, and
  `git worktree add ../x`, which names the branch `x`) onto a protected or
  off-policy name, in any `&&`/`;`/`|` chain, after `cd` or `git -C`, behind
  env assignments or wrappers, quoted or not, from a subdirectory or a linked
  worktree (the directory git runs in picks the workspace policy). Only new
  names are judged: a branch that already exists there (`git branch -f
legacy HEAD`) is not. A command that changes into a directory is judged
  only when that directory already exists in a Workit workspace, so a scratch
  repository (`cd "$(mktemp -d)"`, `git init x && cd x`, a fresh clone) is
  left alone. A Claude Code
  worktree-isolated subagent, which must use plain git, gets the allowed kinds
  and bases in its start context.
- A plain `git commit` gets the same trailer from a `prepare-commit-msg`
  hook, for agents that cannot run `workit git` (a Claude Code
  worktree-isolated subagent). `workit doctor` warns (`session_hook`) when a Workit workspace
  lacks it; `workit doctor --fix` installs it, and only in a Workit workspace.
  See [the session hook](#session-trailer-hook).
- During a rebase, merge, cherry-pick or revert, `git branch`, `git commit`
  and `git push` refuse and say how to continue or abort it. `git commit` is
  allowed where a commit is the next step: an interactive rebase stopped at
  `edit`, and a revert or merge without conflicts (`--no-commit`).
- A failing hook's output is kept whole (head and tail past 200 lines, lines
  cut at 1000 characters).
- Auto-fix pre-commit hooks (lint-staged, `prettier --write`, lefthook
  `stage_fixed`, `eslint --fix`) work with `git commit -- <paths>`: the commit
  gets the fixed files, and afterwards each named path whose file now matches
  the commit is clean in the index too, so `git status` shows no `MM`. A named
  path the hook left different on disk keeps its index entry, and changes you
  staged on other paths stay staged.
- Focused commits from one file: a named path you staged in part (`git add
  -p`, or `workit git stage --patch` where no interactive prompt exists)
  commits only its staged hunks, its unstaged rest stays in the working tree,
  and a note names it; `--whole` commits the whole file. While the hooks run,
  such a file holds its staged content on disk, so a hook checks what is
  committed and has no unstaged rest to stash (lefthook before 2.2 failed
  that stash in a linked worktree); the rest is put back afterwards, and if
  that ever fails the error names the copy under the git dir's `workit/`.
  A commit killed before that leaves the copy: `workit doctor` reports it
  (`unstaged_backups`) and `workit gc --unstaged --apply` puts back each file
  still at its staged content, never one edited since, and leaves a worktree
  alone while a commit runs in it. Another `workit git commit` changes nothing
  of it and prints a note that names the folder. A file edited while the hooks
  run keeps the edit: it is merged with the unstaged rest, or, when they
  overlap, the file holds the edit and a note names the copy with the unstaged
  rest. When a hook stages its own version of such a file and the commit is
  then refused, the error names a copy of that version (`workit/refused-*` in
  the git dir), since it may hold an edit of yours.
  Agents stage hunks
  by cutting `git diff -- <file>` down to the hunks they want (whole hunks;
  line counts are recounted) and passing it to `workit git stage --patch
  <file|->`, which checks the patch against the index and changes only the
  index; then `workit git commit --staged -m …` commits exactly the index and
  refuses when nothing is staged. Pre-commit hooks run as for any commit.
- `git push` never pushes a protected branch and succeeds only when the remote
  tip equals the local SHA afterwards. The exception is a protected branch's first push
  to a remote that lacks it under any letter case: under the push grant,
  `workit git push` sends it when the remote has no refs at all, or when the
  pushed commit is the tip (or an ancestor) of a branch the policy protects
  there. A tag never qualifies, nor does a commit on an unprotected branch,
  your own feature branch included: a remote that has refs but no protected
  branch refuses the first push, because its history is not reviewed protected
  history, and you make that push yourself in a terminal
  (`git push -u origin <branch>`). A local push URL that a `url.*.insteadOf`
  rule rewrites again is refused too (`push_target_rewritten`). It only
  creates the branch and never forces. It forces only with
  `--force-with-lease`, leased on the tip Workit itself last pushed (otherwise
  `--expect <sha>`), and refuses to drop remote commits you never had unless
  you pass `--overwrite-unintegrated`. When the push is rejected because you
  amended or rebased commits that were already pushed, it says to push with
  `--force-with-lease`, not to fetch and rebase. Content that only matches by
  patch (no merge commits) is named in the advice but still needs
  `--overwrite-unintegrated`.
- Before a push to GitHub or GitLab, `git push` checks that the forge login is
  the workspace `vcs.account`, within 5 seconds in total. Evidence against the
  account blocks the push: the forge names another account, gh has no login
  for it, the credential is rejected, or `vcs.tokenFile` is broken. When
  gh/glab is missing, slow or offline, or the remote is another forge
  (Bitbucket, Gitea, an ssh alias workit cannot resolve), git pushes anyway
  and prints `warning: identity check skipped: <why>` on stderr (`warnings`
  in `--json`); the `push.verified` ledger row records the outcome under
  `identity`.

### Session trailer hook

`workit doctor --fix`, run inside a Workit workspace, writes a helper script
to `<git-common-dir>/workit/session-trailer.sh` and installs a
`prepare-commit-msg` hook that runs it, so a plain `git commit` gets
`Workit-Session: <id>`. Outside a configured workspace it writes nothing, and
plain `workit doctor` only reports (`session_hook`) whether the hook is there
and how to fix it. After an upgrade the next `workit git commit` writes the new
text of the helper and of Workit's own hook where they are there in an older
one; it installs neither, and never touches another hook or one you changed.

- Git runs the hook for `-m`, `-F`, amend, merge and squash commits, also
  with `--no-verify`, and before `commit-msg`, so a commitlint there sees the
  trailer. Your own `commit-msg` checks keep running unchanged.
- The id comes from the same variables `workit` reads: the host's own
  (`OPENCODE_SESSION_ID`, `CODEX_THREAD_ID` or `ANTIGRAVITY_CONVERSATION_ID`), with
  `WORKIT_SESSION_ID` winning unless `WORKIT_HOST` names another host; set it
  empty to opt out (see [hosts](hosts.md)). Under workspace
  `trailers: false` the hook adds nothing: it follows `WORKIT_TRAILERS=on|off`
  (set by `workit git commit`), else asks `workit git trailers`, and adds the
  trailer when Workit cannot answer.
- The message is left unchanged with no session; an id outside
  `[A-Za-z0-9_.:@/+-]` (1-128 characters); a plain editor commit (`git commit`
  with no `-m`/`-F`: an emptied buffer must still abort); a commit template
  (`commit -t`, `commit.template`: an unedited one must still abort); a
  comment-only message; and during a rebase or cherry-pick (the replayed
  commits keep their own trailers).
- One edge remains: `git commit -e -m …`, `git commit --amend` and
  `git merge -e` open the editor with the trailer already in the buffer, so
  deleting the subject but leaving the trailer commits a trailer-only message
  instead of aborting.
- The same session's trailer is never added twice (amend, merge, squash, a
  `workit git commit`); another session amending a commit adds its own, as
  `workit git commit --amend` does.
- The hook goes where git looks for hooks (`core.hooksPath` included), and
  only into an empty `prepare-commit-msg` slot or over Workit's own older
  hook. Another tool's hook there is never renamed or edited: `--fix` still
  writes the helper, and the check names the one line to add yourself, which
  runs the same helper and does nothing (silently) in a clone without it, so
  a committed husky hook does not bother teammates who never ran `--fix`:
  `h="$(git rev-parse --git-common-dir 2>/dev/null)/workit/session-trailer.sh"; [ ! -f "$h" ] || sh "$h" "$@" || true`.
  With husky 9 it goes in `.husky/prepare-commit-msg`; with husky 4-8, in the
  hook itself. With lefthook, once it manages `prepare-commit-msg`, the check
  prints a job to merge into that hook's `jobs:` list. That job has no
  double quotes (lefthook on Windows passes `run:` to `sh -c "…"` unescaped)
  and passes `'' {2} {3}` instead of `{1}`: lefthook pastes `{1}` in raw,
  and from a linked worktree it is an absolute path that may hold a space or
  a quote. The helper then finds the message file itself (`COMMIT_EDITMSG`,
  plus `MERGE_MSG` for a merge). Once the line is there, the check
  passes and names who runs it. A `lefthook install` that does not manage
  that slot leaves the Workit hook in place.
- No hook is written when the hooks directory is outside the repository (a
  global `core.hooksPath`) or in the working tree without being ignored; the
  check gives the line to add by hand.
- A relative `core.hooksPath` resolves per worktree, so each linked worktree
  needs its own `--fix`; the default `.git/hooks` and the helper are shared by
  all of them.
- The hook and helper are POSIX `sh`; Git for Windows runs them with its
  bundled `sh`. There is no uninstall verb: delete the `prepare-commit-msg`
  hook (its header names Workit) and the helper.

## No secret goes out

Every verb that sends text (PRs, issues, comments, review answers, releases,
YouTrack notes and work items, commit messages, changelog entries,
`feedback --post`) reads it first. A token of a known form, a private key, a
URL with a login, or a real-looking value given to a name such as
`DB_PASSWORD` is refused before anything is sent:

```text
workit: secret_in_text: nothing was sent; the text holds a secret: --body-file pr.md line 12 (a GitHub token)
```

Take it out, or write a stand-in: `<token>`, `$TOKEN`, `ghp_xxx` and
`[REDACTED]` pass. A password in plain words ("the password is …") is only a
warning, so read that line again. If the text must go out as it is, you, and no
agent, add `--allow-secret "<why>"` in your own terminal; the ledger keeps the
reason. `workit git commit` and `workit pr create` also scan added lines of
staged and branch diff files (skipping binary files) for provider-format
secrets, refusing with `secret_in_diff` naming file, line and kind without ever
printing the value; lasting allowlist entries (`<sha256-fingerprint> <reason>`
in `.workit/security-allow`) are read strictly from `HEAD` (at commit) or the
PR base revision (at `pr create`), so a staged edit or PR can never allowlist
its own leaked secret. Raw `gh` or `ytrack` calls are not read.

## Pull requests and CI

```bash
workit pr create (--title <t ≤100 chars> [--body <text> | --body-file <f|->] | --fill) [--base <b> | --track <t>] [<issue>… | --issue <#n|ID|url>…] [--refs] [--label|--add-label <l>]… [--reviewer|--add-reviewer <login>]… [--draft] [--changelog "<Section>: <entry>"… | --no-changelog <reason>] [--no-deslop <reason>]
workit pr template [--json]            # the PR template to fill (the repo's, else Workit's) and its source
workit pr status [--pr <n> | --branch <b>] [--log-lines 60] [--json]   # checks, failing log tails, threads, behind-base, verdict, next, the command for it, babysit step
workit pr ready [--undo] [--others-pr --reason <why>]   # mark the draft ready (or back to draft)
workit pr edit [--title <t>] [--body-file <f|->] [--add-label <l>]… [--remove-label <l>]… [--add-reviewer <login>]… [--base <b>] [--others-pr --reason <why>]
workit pr close [<n> | --pr <n>] [--comment <text> | --comment-file <f|->] [--others-pr --reason <why>]   # close an open PR/MR without merging
workit pr threads                      # unresolved review threads, one line each with its id
workit pr reply --thread <id> [--body-file <f|->] [--resolve]
workit ci wait [--pr <n> | --branch <b> | --ref <b> | --tag <t>] [--head <sha>] [--timeout 20m] [--interval 30s]   # exit 0 green, 1 red, 3 conflicts/closed/another head, 4 still pending or another wait in flight
workit ci wait --branch main           # a branch with no PR (the trunk after a merge): its push runs; --ref main is the same
workit ci rerun [--check <name>… | --failed] --reason flake|infra [--force]   # once per PR head without --force
workit ci rerun --ref <b> --failed --reason flake|infra   # the failed jobs of branch <b>'s latest run (a red base), once per head
workit ci wait --tag v1.2.3            # the runs a pushed tag started (GitHub Actions runs, GitLab tag pipelines)
workit ci rerun --run <id> --reason flake|infra   # the failed jobs of one workflow run (a tag's release run), once per head
workit ci logs --failed                # each failing check of the PR head with its job log's last 60 lines
workit pr merge [--pr <n>] [--squash | --merge | --rebase | --method squash|merge|rebase] [--subject <s>] [--body <b> | --body-file <f|->] [--delete-branch | --keep-branch] [--unverified --reason <why>] [--base-red-ok --reason <why>] [--others-pr --reason <why>] [--allow-failing <check>… --reason <why>] [--unreported-ok --reason <why>]
workit pr land <n…> [--after <n|pr:dep>…] [--verdict-wait 30m] [--ci-timeout 30m] [--interval 30s] [--squash | --merge | --rebase | --method squash|merge|rebase] [--delete-branch | --keep-branch] [--base-red-ok --reason <why>] [--others-pr --reason <why>] [--allow-failing <check>… --reason <why>] [--dry-run]   # land verified PRs one after the other; last line names what landed, what was skipped and why
workit verify-delivery [push|pr|merge|release] [--expect pushed|pr|merged|released] [--pr <n> | --branch <b>] [--sha <sha>] [--tag <t> [--published]] [--package <name[@version]>]  # exit 1 when it did not land
workit verify-delivery release --tag v1.2.3 --published   # also the tag's forge release is published (a draft does not count)
```

`ci wait`, `pr status`, `pr merge` and `stack land` read CI through one rule,
[`readiness.ts`](../../packages/workit-core/src/forge/readiness.ts), asked in
order on every poll; the `ci wait` bullets below give each case in detail.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/diagrams/ci-readiness-dark.svg">
  <img alt="CI readiness: asked in order, a head mismatch waits (ci wait on a PR ends on it), a failing check fails at once, a pending check waits, passing with no required check missing is ready, an empty set past the grace where the forge says no CI runs is ready (no_ci), the override (pr merge --unreported-ok or unreportedChecks: allow) is ready, a missing required check waits, and an empty set waits (no_checks_yet inside the grace, checks_not_registered after it); in ci wait a ready head whose forge is still settling waits; ci wait exits 0 ready, 1 failed, 3 on conflicts or a closed PR, and while waiting polls with a growing delay until the timeout, then exits 4" src="../assets/diagrams/ci-readiness.svg">
</picture>

- `pr land <n…>` lands several independent verified PRs in order under the same
  grants as `pr merge` (no extra permission). For each PR: if behind its base,
  it updates the branch in its own clean worktree or a temporary store worktree
  (never moving your checkout) by rebasing onto `origin/<base>` and pushing
  with `--force-with-lease`, falling back to merging `origin/<base>` when a
  rebase conflicts on a branch that already resolved an earlier merge of the
  base; waits for CI (joining an already-running `ci wait` on the same head and
  continuing up to `--ci-timeout` if checks are still pending); merges through
  the exact `pr merge` gate (an old-head verdict never counts when the head
  changes unless `pr merge`'s own carry rules accept it), waiting up to
  `--verdict-wait` (default `30m`) for a missing verdict. When another merge
  lands meanwhile and the branch no longer merges (two PRs that both add to
  the changelog), it updates the branch again and goes on. A PR that fails is
  skipped (naming any conflicting files), `--after <n>` / `--after <pr>:<dep>`
  skips dependents of a skipped PR, and the last line summarizes what landed,
  what was skipped, and why.
- `pr create` requires the branch to be pushed and checks the forge reports
  that SHA as the PR head. It ends with a `next:` line (`next` in `--json`):
  a non-author verifies the head, then what the effective endpoint does
  (stop, babysit, or land after verification).
- `pr create` reads a positional issue id or URL as `--issue`, and takes
  `--add-label` and `--add-reviewer` as `pr edit` spells them. An issue with
  open sub-issues (an umbrella) gets a warning: link one slice of it with
  `--refs`, which does not close it.
- `pr create` and `pr edit --title` check the title against the repository's
  commitlint rules before the forge call: the type list and type case, the
  header length, an empty type or subject, the subject's case
  (`chore(deps): OpenCode plugin 2.5` breaks config-conventional's
  `subject-case`) and a trailing full stop, with commitlint's default ignores
  (merge, revert, fixup and version-bump titles). Only a JSON config
  (`.commitlintrc*`, or `commitlint` in `package.json`) that extends nothing but
  `config-conventional` is read. A JS or TS config is never run: one that names
  `config-conventional` and sets no `header-max-length` of its own is held to
  that preset's 100 characters, and to its case and full-stop rules unless the
  file names them. A `subject-case` or `type-case` this check cannot compute
  exactly (`kebab-case`, `camel-case` and the like) is not enforced and a note
  says CI checks it. Any other JS or TS config, a YAML config, custom
  `ignores` or another shareable config is left to CI and a note says so. A
  level-2 rule refuses with a usage error naming the rule broken; a level-1 rule
  only warns. The header limit keeps 8 characters free for the ` (#N)` a GitHub
  squash merge appends, so a 100-character limit takes titles of at most 92.
- `pr merge` on GitHub, squashing without `--subject`, checks the header that
  lands, `<PR title> (#N)`, against a level-2 `header-max-length` and refuses
  `title_too_long` naming its length, with a shortened
  `workit pr edit --pr <n> --title …` to retry; `--subject` sets the header
  instead. `stack land` judges the same header for every PR in its pre-flight,
  so an over-long one stops the land before any PR merges.
- A PR goes to the **base repository**: on GitHub, the remote `gh repo set-default`
  chose (`remote.<name>.gh-resolved` = `base` in the checkout's own git config;
  an older `owner/repo` value, a global or an included key is ignored), else an `upstream` remote on the same forge, else the parent
  of a GitHub fork, else the repository you push to. When you work in a fork and
  want PRs there, not in its parent, run `gh repo set-default <owner>/<fork>` once
  in the checkout; the `pr` and `ci` verbs (`pr create`, `pr status`, `pr merge`,
  `ci wait`) then use the fork. A default naming a remote that is missing, has
  several push URLs or is on another host is skipped with a note naming the
  remote and why. A GitLab checkout ignores the key.
- `pr create` runs the [changelog gate](#changelog-gate) when the workspace
  turns it on, and refuses a body that leaves the
  [PR template](#pr-description-template) unfilled.
- `pr create` runs a fast diff-only deslop scan and records a `deslop.result`
  row in the ledger, blocking only on added markers (`TODO`/`FIXME`/`XXX`/`HACK`),
  unreasoned lint/type suppressions, and debug leftovers (`debugger`, `[DEBUG-`,
  stray debug logs) outside tests and CLI code; narration comments never block
  (count only). Pass `--no-deslop "<reason>"` to override and record the reason.
- `pr create` surfaces dependency, lockfile and GitHub Actions workflow diff
  signals concisely in its output and `--json` (`securitySignals`) when
  `package.json`, lockfiles (`bun.lock`, `package-lock.json`, `pnpm-lock.yaml`,
  `yarn.lock`) or `.github/workflows/*.{yml,yaml}` change: newly added
  dependencies, git/URL package sources, new lifecycle install scripts
  (`preinstall`/`install`/`postinstall`), `pull_request_target`,
  `${{ github.event.* }}` inside `run:`, and `permissions: write-all`.
- `pr create --fill` takes the title from the oldest commit and the body from
  the commit messages (one commit: its body; several: each subject with its
  body), leaving out Workit's `Workit-Session:` trailer. `--body-file -` reads
  the body from stdin, including a pipe whose writer starts late
  (`echo body | workit pr edit --body-file -`).
- `pr status` prints the command that clears `next` on a `do:` line
  (`nextHint` in `--json`), e.g. `workit pr ready --pr 12` for a draft.
- `pr ready`, `pr edit`, `pr close` and `pr reply` need the `pr` grant and an open PR
  (`pr close` is idempotent on an already closed PR and refuses a merged one).
  `pr ready`, `pr edit` and `pr close` on a PR another author opened (its author is not
  the forge login) are refused with `others_pr`, as `pr merge` refuses it;
  pass `--others-pr --reason "<why>"` only when the user asks you to change
  that PR. A PR whose author or login cannot be read is refused as
  `identity_unknown`.
  Without `--base`, `pr create` falls back to the trunk when the configured
  target is missing in this repo (git-flow's develop in a trunk-only repo), as
  `git branch` does, and prints a note. It falls back only when the remote
  answers that it lacks that branch; a remote it cannot reach refuses the PR.
  `pr edit --base` takes a plain branch name and retargets only to the
  branch's default target (from the release track that owns the PR's current
  base; an undetermined line refuses) or to its stack parent (the base
  `workit git branch` recorded, or the branch below it in its stack, never a
  descendant or sibling), never to another protected branch. Labels and
  reviewers are checked before any write: no commas, GitLab reviewers are
  usernames, and a GitHub `org/team` must belong to the repository's owner. On GitLab, draft state lives in the title
  (`Draft:`, `[Draft]`, `(Draft)`), and a new title keeps it. `pr reply` acts
  only on an unresolved thread of that PR.
- With [release tracks](configuration.md#release-tracks), the default base of
  `git branch`, the default target of `pr create` and the default trunk of
  `stack plan` come from the track the branch belongs to; `pr merge` onto a
  track's production branch reports the branches to merge back into.
- `pr merge` merges only when `pr status` reads READY, the verdict the
  head's [review lane](verification.md#review-lanes) asks for is accepted for
  that head (`workit ledger check`: an independent one, or on the `self` lane
  the author's `--self` verdict, which for a dependency bump also needs green
  CI on the head), and the `merge` grant
  allows it, under `merge: true` and `merge: "verified"` alike. Its CI is
  ready by the same rule `ci wait` uses: a skipped-only or empty check set
  where CI runs is `WAITING_CI`, never READY: a head where no check passed
  reads checks `pending` in `pr status` and `fanout status`. A skipped
  required check beside any passed check (a path-filtered job) counts as
  satisfied, as GitHub counts it. The merge call carries the head
  that ready read named, so a head that moves after the read is refused. Only `merge: true` accepts
  `--unverified --reason "<why>"`, which merges without a verdict and records
  a `merge.unverified` ledger row, but never over a current independent
  failed verdict ([grants](grants.md#merging)). `type-check-only` never
  satisfies the gate. The same change in several repositories needs one
  review: a [set verdict](verification.md#carry-over-and-stack-verdicts)
  (`workit ledger verdict … --set <name>`) is accepted by every PR on this
  machine whose diff is the same, and a sealed
  [`additiveRiskPaths`](grants.md#additive-risk-paths) lets a trusted
  workflow's guarded appends follow the rest of the diff, instead of
  `--unverified` per PR.
- A verdict recorded in another clone or worktree of the same remote counts,
  even after that clone is deleted, and the PR branch need not be local:
  `workit pr merge --pr <n>` reads the head from the forge, fetches that
  commit for the check, and removes the ref it made. A local branch at another
  commit is still refused `head_mismatch`; a head it cannot fetch is refused
  `head_unfetched` with the head SHA and the `git fetch` to run.
- A changelog that the forge would merge without a conflict, but with an entry under the
  wrong version, is brought up to date first, in the same way as the conflict below
  ([without the driver](changelog.md#without-the-driver)). When Workit's own merge is not
  sure of it, `pr merge` refuses with `changelog_misplaced` and names `workit git merge <base>`.
- A PR the forge reports conflicting (or needing a rebase) is read locally
  first: `pr merge` fetches the base and asks git (`git merge-tree`, git
  2.38+) which paths conflict. When the only one is the workspace changelog
  and Workit's changelog merge driver merges it (both sides added Unreleased
  entries; GitHub's own merge ignores the driver), `pr merge` rebases the
  branch onto the base with the driver, pushes it with `--force-with-lease`
  on the PR head (both recorded in the ledger), and stops without merging:
  it exits 3 with `rebased_pushed` and prints the next commands,
  `workit ci wait` and the same `workit pr merge …` again, which then goes
  through every gate on the new head (its CI, a verdict for it). It never
  waits for CI itself and takes no flag. It does this only when the
  workspace grants both `push` and `merge`, the branch is checked out in this
  checkout with no uncommitted changes to tracked files, the local branch and
  the remote branch are both at the PR head, and the PR is yours and not from
  a fork; otherwise it refuses `not_ready`, pushes nothing, and names the
  exact commands (`workit git rebase --onto origin/main`, then
  `workit git push --force-with-lease`, `workit ci wait` and the merge; or
  the same merge with `--cwd <worktree>` when the branch is checked out in
  another worktree). A conflict in any other path refuses as before, naming
  the paths (`conflicts` in `--json`), with `workit git merge <base>`
  as the unblock. When the base already contains the PR head by the time
  it rebases (the PR landed meanwhile), nothing is left to push: it puts the
  branch back at the PR head, pushes nothing and names `workit pr status`.
  `stack land` never rebases this way.
- `pr merge` ends one of two ways. A merge exits 0 and prints
  `merged PR #<n> (<method>) at head <sha> -> <merge sha>` first, on stdout
  (`merged MR !<n> …` on GitLab).
  Anything else exits non-zero and ends with
  `workit: error: PR not merged (<reason>, exit <n>)` on stderr, after the
  refusal and its `unblock:` line, whether the verb refused it or the
  command line did (an unknown option is `invalid_input`, exit 2). The reason
  is the refusal code, such as `not_ready` (checks still running, behind
  base) or `needs_verdict`. `pr create`, `stack land` and `git push` end a
  non-zero exit the same way, with `PR not created`, `stack not landed` and
  `not pushed`. A
  forge that accepts the merge while the PR stays open (a merge queue or
  auto-merge holding it) is `merge_unverified`, exit 1, and
  `workit verify-delivery merged --pr <n>` confirms it later. A filter such as
  `2>&1 | grep -E '^merged|error'` keeps both lines; check the exit code too.
  Under `--json` the envelope's `ok` and `code` carry the same outcome. Every
  Workit verb that exits non-zero prints at least one line saying so.
- On GitHub, once the forge reports the PR merged, `pr merge` posts a
  `workit/verdict` commit status (state `success`) on the head it merged, so
  an audit without your ledger can see how Workit gated it. GitLab gets none:
  its status API adds a job in an external stage (a new pipeline when none
  exists) that everyone on the project sees, and `verdictStatus` is `null`. Its description reads
  `verdict <id> kind=<kind> result=<result> lane=<lane> fresh|carried[ self]`,
  `verdict none lane=none exempt` for a lane-none PR, or
  `verdict none lane=<lane> unverified` after `--unverified`, with
  ` unreported-ok` appended after `--unreported-ok` (`verdictStatus` in
  `--json`). The token needs commit status write (classic `repo`, or
  fine-grained "Commit statuses: write"). Without it the merge still stands and prints one
  `warning: workit/verdict status not posted …` line (`warnings` in `--json`).
  The status is attestation: anyone with push rights can write one, and the
  ledger stays the record ([threat model](../specs/threat-model.md#where-the-gate-is)).
- `pr merge` deletes the head branch after a successful merge, unless
  `--keep-branch` or the workspace says `deleteBranch: false` (set with
  `workit workspace set <name> deleteBranch=false`; default `true`).
  It keeps the branch, with one `kept <branch>: <why>` line and the merge
  unaffected, when the branch is protected or the PR base or default target,
  the PR comes from a fork, another open PR targets the branch (a stack
  parent), or the PR's author is not the workspace's `vcs.account`; so does a
  forge answer it cannot read. After the remote delete it deletes the local
  branch when it is not checked out anywhere (and holds only merged commits),
  and removes a clean worktree that `workit fanout worktree create` made on
  it; a dirty one is kept and named. Before a worktree goes, the processes
  registered in it stop; one this session may not stop keeps the worktree. A
  clean checkout you ran the merge in moves to the trunk at the remote trunk's
  commit, and the branch goes (`switched <checkout> to main at <sha>`); a dirty
  one stays on the branch with the reason. Workspace `cleanup: "keep"` or a
  `workit ledger decision … --keep` leaves things in place, and the output
  says so (`kept: workspace cleanup keep`, or the decision id); see
  [Cleanup](cleanup.md#after-a-merge). While another cleanup, purge or restore
  works on the same branch, the merge leaves the local branch and says so
  (`another cleanup, purge or restore is working on it (pid <n>); try again`);
  `workit gc --branches --apply` deletes it later. A command that died holds
  nothing up. An explicit `--delete-branch` refuses a
  protected or base branch before merging. `stack land` never deletes.
- `pr merge` refuses a PR whose short-lived base (a stacked parent or a work
  branch such as `feature/` or `fix/`) already landed in another branch and has
  not moved since (a parent squash-merged with `--keep-branch`): `base_landed`,
  exit 3,
  with `workit pr edit --pr <n> --base <trunk>` as the unblock, so a child never
  merges into a stale parent. Long-lived bases (the default target, develop,
  staging, release/* and hotfix/*, protected or release-track branches) are never
  judged. `workit verify-delivery merge` on such a PR is
  delivered only when the change reached that trunk (`merge_on_trunk`).
- `pr merge` also reads the CI of the base branch's head (a protected target
  only). A failing check there that branch protection requires (or, when the
  required set cannot be read, a hard failure not known to be optional)
  refuses the merge (`base_red`, exit 3), naming the failing checks and the
  run URL, so a PR never lands silently on a red base. Checks still running
  only print a note, and a base with no checks or green checks merges
  quietly. A PR can be the fix for that base. Its own head must pass every
  check that is red on the base, under the same `<workflow> / <job>` name,
  and contain the base tip that red CI ran on. Such a PR merges without
  `--base-red-ok` and says so ("this merge fixes the red base check";
  `baseCi.fixes` in `--json`, `baseRedFixed` in the merge rows). Only
  forge check data and git ancestry decide this, never the PR title or body.
  On GitHub the head's run must come from the same workflow as the base's: a
  second workflow with the same display name never covers it, and a run whose
  workflow cannot be read fails closed. Checks from two such workflows stay
  apart in the PR's own CI gate too, so a passing one never hides a failing
  one. `--base-red-ok --reason` on a PR that covers the base is not needed:
  the merge says so and records the reason (`baseRedOkUnneeded` next to
  `baseRedFixed`).
  When the head lacks or fails one of them, the refusal names the checks it
  does not pass and gates on those alone. A head behind that tip never ran
  them on the red code, so every red check still gates and the refusal says
  "PR #N is not up to date with <base> (<sha>); rebase so its CI runs on the
  red base", with `workit git rebase` (then `workit git push
  --force-with-lease`, `workit ci wait` and the merge again) as the unblock; a
  tip that cannot be fetched counts as not contained. The refusal reads the
  previous run on the base (`<base>~1`), matching each job by name and, on
  GitHub, by workflow, and names the next step (`baseRedCause` in `--json`):
  - `flaky`: every failing job passed on the previous run. The refusal says
    likely flaky, names each job and its run URL, and its unblock is the exact
    `workit ci rerun --ref <base> --check "<job>" --reason flake`. Run it,
    then merge again.
  - `broken`: a failing job also failed on the previous run, so `<base>` is
    broken and no rerun is suggested. Fix the base first, or merge anyway with
    `--base-red-ok --reason "<why>"`.
  - `unknown`: the previous run is unreadable or incomplete, and always on
    GitLab. The unblock is the generic rerun below and says flake-or-not is
    unknown.

  `workit ci rerun --ref <base> --failed --reason flake` reruns the failed
  jobs of the base's latest run (GitHub workflow runs, GitLab pipeline), under
  the same once-per-head limit and `ci.rerun` record as a PR rerun (the row
  carries `branch` and `runId` instead of `pr`). `--branch <b>` means the PR
  of `<b>`, as in the other verbs; without `--pr`, `--branch` or `--ref`,
  `ci rerun` targets this branch's PR. `--base-red-ok --reason "<why>"` overrides it
  and records the reason in the `pr.merge.intent` and `pr.merged` rows; one
  `--reason` serves it and `--unverified` together. `stack land` takes the
  same `--base-red-ok --reason` and passes it to every merge it makes.
- `verify-delivery` answers "did it land?" from the remote, never from local
  state. `verify-delivery release --tag <t> --published` adds a
  `forge_release` observation: the forge's release for the tag, read by tag,
  must be published (a draft does not count; on GitLab, a release that exists).
  A forge read that fails answers `unavailable`, not a failed observation.
  Without `--published` no forge is read. `verify-delivery merge` runs the same
  [cleanup](cleanup.md) as `pr merge` once the merge is confirmed. A task whose branch the ledger shows merged (`pr.merged`) and
  verified (`delivery.verified`, `merged`) is closed by `verify-delivery
  merged` and swept again on the next `workit task` command, so a delivered
  task stops showing as active. A merge without a verified delivery leaves
  the task open and names `workit verify-delivery merged` as its next
  action; a task with no PR, or with a worker that blocks closing, is left
  alone.
- `ci wait` ends with one summary line: `CI pass (<why>) after <n> polls`,
  `CI fail: <failing checks>` (exit 1) or `CI none: no CI configured for this
  head` (exit 0: the forge says no CI runs here, read after the 2-minute
  grace; a wait that ends inside the grace exits 4, never `CI none`). A set
  whose every check was skipped has passed nothing: it waits like an empty
  set where CI runs. Before it reports a fresh head ready it expects the
  checks the base branch ran; any that never registered are listed on the
  `pass` line. The PR wait, the `--branch` wait, `pr status`, `pr merge` and
  `stack land` decide ready, waiting or failed through one rule, and a ready
  `--json` wait names it as `reason: passing` or `reason: no_ci`.
- An empty check set (0 failing, 0 pending, 0 passing) is never green where
  CI runs on the PR. With no check on the head, `pr status` (and `ci wait`,
  `pr merge`, `stack land`, `fanout status`) asks the forge whether CI runs
  on it; workflow files are never read. On GitHub, for 120 seconds after the
  PR's last update (`updatedAt`, which a push moves) the answer is unknown
  and nothing more is asked. After that, a GitHub Actions run for the head
  commit means CI runs. With none, the base branch tip decides: only
  external statuses there (no Actions run behind them) mean an external CI
  still to report on this PR; no check there means no CI is configured; and
  Actions checks there mean the workflows' triggers or filters skipped this
  PR. A runs list, base tip or `updatedAt` that cannot be read is unknown;
  a 404 from the runs API (Actions never used) counts as no run. On GitLab,
  `.gitlab-ci.yml` in the head or base tree counts (its `rules:` are not
  read); with neither, checks on the base tip mean an external CI, and a
  commit missing from the checkout is fetched by id first. Where CI runs,
  or when it is unknown, checks are `pending` with the blocker
  `checks_not_registered` (`next: WAITING_CI`, babysit `wait`), and `ci wait`
  keeps waiting to its `--timeout`, then exits 4 naming the empty set and
  the reason. When nothing runs, checks read `none` with the reason
  (`checks none … (GitHub Actions started no run on this head …)`, or
  `(no CI configured: …)`) and keep the `CI none` path above. `--json`
  carries it as `checks.ciConfigured` (true, false, or null when unknown)
  and `checks.ciReason`; `fanout status` shows a slice still waiting as
  pending. The rule's accepted costs on GitHub: Actions that take more than
  120 seconds to start any run read `none` (required checks still gate
  through `missingRequired`); a PR that deletes or narrows CI, or a
  `[skip ci]` head, reads `none` after the settle window; a retarget with no
  push reads `none`; a base tip with both Actions and slower external checks
  reads `none` after 120 seconds; an external-only CI that never reports on
  this PR waits to the bound; and a local clock more than 120 seconds off
  shortens the settle window for a one-shot `pr status` or `pr merge`.
- `ci wait --branch <b>` (or `--ref <b>`) on a branch with no PR waits on the
  push runs of the branch's remote tip, as `release tag` reads them: exit 0
  green, 1 red (with the `ci rerun --ref` fix), 4 still pending, with a
  `Retry as:` call. `--head <sha>` waits until CI reports that commit. A
  required check not reported yet is waited for within the 2-minute grace;
  one that never reports on a push (a pull-request-only check) is listed on
  the `pass` line. A tip with no check at all after the grace still waits
  when GitHub shows an Actions run for the tip commit (or, on GitLab,
  `.gitlab-ci.yml` exists at the tip), and exits 4 with
  `checks_not_registered` at the timeout, naming the run. When the runs
  cannot be read (or the GitLab tip cannot be read or fetched), the wait
  says whether CI runs is unknown and also exits 4. Only a tip with no run
  (no pipeline file on GitLab) ends `CI none` (`--json`: `state: ready`,
  `reason: no_ci`), and only past the grace. A tip whose only checks were
  skipped waits to the bound and exits 4 with `checks_not_registered`.
- `ci wait --tag <t>` waits on the runs the push of tag `<t>` started (the
  read `release tag --wait` polls): exit 0 once every run passed, 1 as soon
  as one fails (naming it, with the `ci rerun --run <id>` fix), 4 at the
  timeout with runs still going or none registered. When no run shows and
  no workflow at the tag's commit runs on a tag push (read as `release tag
  --wait` reads it; GitLab: no `.gitlab-ci.yml`), it says so at once and
  exits 0 (`--json`: `state: ready`, `reason: no_ci`). A tag that is not
  local, or a workflow trigger the reader cannot settle, keeps waiting.
- `ci rerun --run <id>` reruns the failed jobs of that one workflow run
  (GitLab: retries that pipeline), with the same `--reason`, `rerun` grant,
  record and once-per-head rule as the other forms. A run that passed is
  `not_found`; `--check` does not combine with it.
- `ci rerun` waits while other jobs of the failed run still go, since the forge
  reruns only a run that is over. It says so, waits up to 20 minutes, then ends
  with exit 4 and `busy`. A commit pushed meanwhile is not rerun (exit 3).
  With `--check` it does not wait.
- Piping `ci wait`, `check`, `pr merge`, `release …` or `verify-delivery` into
  `tail` or `head` hides the exit code (the pipeline's status is the filter's),
  so the shell hook on every host denies it with the unpiped call. Their
  output is already bounded.
- `ci wait --timeout` bounds the whole command, from resolving the forge and
  checking the account to the last poll. A conflicting PR stops the wait at
  once (`blocked: conflicts`): CI does not run on it.
- `ci wait --head <sha>` on a PR whose head is another commit ends at once (exit
  3, `data.reason: head_mismatch`) and names both. Only right after your own push,
  or when this checkout cannot tell who pushed (a fork's branch), does it give the forge up to a
  minute to report the new head.
- One `ci wait` per PR and head runs at a time. A wait records itself under
  `<git common dir>/workit/ci-waits/` until it ends; a second `ci wait` on the
  same PR and head while that one is live exits busy (4, `data.state:
  in_flight`) naming the running wait, without polling. Wait for that one
  instead of starting another. A wait whose process died, whose deadline
  passed or that watches another head does not count. While a wait is live,
  the Stop hook lets the session stop with a notice instead of asking for
  another wait.
- `pr status` and each `ci wait` poll record an open PR's checks summary
  (`passing`, `failing` or `pending`) at its head as a `pr.status` ledger row,
  only when it changed, and the PR's state once it is merged or closed (a
  merge in the forge UI included). Hooks read it without calling the forge: under a
  `green` or `merged` endpoint, an agent that stops while those checks are
  failing or pending is continued once with `workit ci wait --pr <n>`
  ([stop control](hosts.md)).
- `pr merge --allow-failing <check> --reason "<why>"` (repeatable) lets a
  failing optional check through: one branch protection does not require,
  such as an advisory CodeQL run on an unprotected branch. Each waived check
  is recorded once the forge accepts the merge as a `merge.waived` ledger row
  with the check, the PR head and the reason, and printed as a `WAIVED:` line
  (`waived` in `--json`). A merge refused or failed for any other reason
  records no waiver. A required check is never waived: naming one is refused
  (`waiver_refused`, exit 3) and names it, and so is a check whose required
  flag the forge cannot read. A name that matches no check on the head is
  refused (`unknown_check`). A waiver never covers a missing verdict.
- `pr merge --unreported-ok --reason "<why>"` merges a head whose CI never
  reported: external CI that posts no status, or a required check that never
  registers. Nothing may have failed or still run: a failing or running check
  is never overridden. CI must have been awaited `workit ci wait`'s default
  (20 minutes) on that head, counted from the first `pr.status` row Workit
  recorded for it (`ci wait`, `pr status`, or this merge's first try);
  earlier, it is refused naming the minutes left. The user says yes once, in
  the host's own prompt on that call (Claude Code, OpenCode) or
  [in a window](grants.md#when-a-window-asks-you); where neither can ask, the
  call is refused (`not_approved`), and the user may run it in their own terminal. Workspace `unreportedChecks: allow` (default
  `ask`; [configuration](configuration.md#ci-that-never-reports)) lets agents
  take the override without asking, flag or not. Each override is recorded
  before the merge call as a `merge.unreported_ok` ledger row with the
  checks still missing, how long CI was awaited, the forge's reason, the
  `--reason` and how it was allowed (`via`: `ask`, `terminal` or `setting`),
  and printed as an `UNREPORTED:` line (`unreported` in `--json`). A
  `not_ready` refusal on such a head names the flag.
- When the forge still computes mergeability (GitHub `UNKNOWN`, GitLab
  `checking`/`unchecked`), `pr merge` reads the PR again after 0.5, 1 and 2
  seconds. Still unknown after that, it is refused with `babysit:
  "wait-forge"` in its data: wait a minute and merge again.
- A forge refusal (HTTP 405/422) shows the forge's own reason, such as "No
  commits between main and feature/x". Network errors and 5xx answers exit 5
  (`unavailable`, retry), not 1.
- A rate limit (HTTP 429, or a 403 that says "rate limit", GitHub's secondary
  limit included) waits once, as long as `Retry-After` or `X-RateLimit-Reset`
  asks (2 s when neither is shown, never more than 10 s) and retries. A limit
  that persists exits 5 (`unavailable`) with an error starting `rate_limited:`
  and an unblock saying how long to wait; `ci wait` keeps polling through it.
  A write (comment, merge) is retried only on HTTP 429, which the forge refuses
  before acting; after a 403 secondary limit it may already have applied, so it
  is not repeated.
- Finding the PR of a branch reads every page of the forge's results, so an
  open PR behind 20 closed ones is still found and `pr create` never opens a
  duplicate.

### Changelog gate

With the workspace's `changelog` set to `update` or `create`
([configuration](configuration.md#changelog-and-docs-steps); default `off`,
which changes nothing), `pr create` checks the branch before it opens a PR:

- A PR titled chore, test, docs, ci, build or style (without `!`) is not
  user-facing and passes.
- Otherwise the branch must add at least one bullet under `## [Unreleased]` in
  the changelog (CHANGELOG.md, or the workspace's `changelogPath`: any one of
  a list counts), compared with its merge base on the PR base. With a glob
  such as `projects/*/CHANGELOG.md`, each package the diff touches needs an
  entry in its own changelog, and the refusal names the ones that lack it.
  Without one,
  `pr create` exits 3 with `changelog_required` (`data.reason` in `--json`),
  opens nothing, and its `unblock:` line is a `Retry as:` of the same call
  plus `--changelog "<Section>: <what users can now do>"` (the section
  follows the title: feat is Added, fix is Fixed, else Changed), naming the
  `workit changelog apply` command as the by-hand route. When the root
  has no changelog but the repo keeps one elsewhere, the refusal names it and
  the `workit workspace set <ws> changelogPath=<file>` that points the gate
  there.
  Fill in the entry and run it (for example
  `--changelog "Fixed: the retry loop keeps the timeout"`): `pr create` adds
  the entry, commits it as `docs(<scope>): add the changelog entry`, pushes
  and opens the PR. Repeat the flag for more entries
  (`--changelog "Added: …" --changelog "Fixed: …"`): each one that the branch
  does not hold yet goes into that commit, and an unknown section in one of them
  stops the command before anything is written. The same commit moves the `[Unreleased]` entries a
  release tag already shipped into their releases (as `workit changelog roll`
  does), and the `changelog: added …` line says how many moved; a roll that
  would double or drop text only prints a warning naming
  `workit changelog roll`. When the commit or push is refused, it says what it left
  behind (the edited changelog, or the local commit) and opens nothing. After a
  refused commit, the same command goes on from there.
- Under `update`, a repo without its changelog file passes with one line saying
  there is nothing to update; under `create` the entry is still required. A
  glob such as `projects/*/CHANGELOG.md` that matches no file in a repo falls
  back to the root `CHANGELOG.md`, so one workspace setting serves both its
  monorepos and its single-package repos.
- `--no-changelog "<reason>"` opens the PR without an entry and writes the
  reason into the PR body (`Changelog: no entry (--no-changelog): <reason>`);
  an empty reason is a usage error.
- The gate fetches the PR base from the base remote first (as `--fill` does),
  so a fork or a stale local ref never shifts the comparison. A base that
  still cannot be compared (a branch the remote does not have, a shallow
  clone, offline) blocks with `changelog_base_unknown`, opens nothing, and its
  `unblock:` line is the `git fetch <remote> <base>` to run (with
  `--unshallow` for a shallow clone). When the fetch fails but an older local
  copy of the base exists, the gate compares with that copy and prints a note
  saying the fetch failed.
- Under `update`, a branch that deletes the changelog is refused like one that
  adds no entry.

When the workspace turns on `changelog` or `docs`, `pr create` prints one
`changelog:` and one `docs:` line on every run (passed, skipped and why,
bypassed with `--no-changelog`, or blocked) and records each as a `pr.check`
ledger row on the branch, so `workit ledger` shows whether the steps ran.
For repositories with a detectable public surface (CLI registry verbs and
flags, config schema keys, or `package.json` `bin` / subpath `exports`),
`pr create` compares the surface against the base revision against user docs
(`README.md`, `docs/guides/**`, or workspace `docsPaths`; skill files and
`docs/agents/**` never count as user docs): removing a public surface item
that user docs still name blocks `pr create` (`docs_drift_blocked`, naming
file and line), while adding a new public surface item mentioned in no user
doc emits one advisory warning line and passes. Repositories without a
detectable surface keep the existing `Docs` line check untouched.

`pr create` also classifies diffs by the kind of code changed to name the
test recipe it needs — parsing (generated cases compared with a real parser),
state and order of events (exhaustive or model checking), host events (a
captured real payload through the registered entry point), cleanup and locks
(crash and race cases), and bug fixes (`fix:` title or `fix/`/`bugfix/`/`hotfix/`
branch: a test seen failing first) — reporting whether a test file changed
and, for a `fix:` PR, warning when no failing `workit check` run preceded a
passing run in the ledger on the branch (`testGuidance` in `--json`; warn-first,
non-blocking). `workit fanout brief` surfaces the same test-kind recipe on
matching slices.

The gate only reads the changelog; entries are written by
`pr create --changelog` or `workit changelog apply` (with no PR yet), which
merge into Unreleased and never rewrite or reorder existing entries, apart
from moving shipped ones into their releases.

### PR description template

`workit pr template` prints the template the PR body fills and where it came
from: the repo's GitHub or GitLab template when it has one, else Workit's (the
workspace's `prTemplate` changes the choice:
[configuration](configuration.md#pr-description-template)). Workit's starts with
one to three sentences on what was wrong and what happens now, then **Proof**
and **Not tried**; a **Risk** heading is added only when there is one.

When a template is chosen (the repo has one, or `prTemplate` is `workit` or a
path), `pr create` checks the body (`--body`, `--body-file` or the `--fill`
one) before it opens anything. In a repo with no template and no `prTemplate`
setting nothing is checked, and Workit's template printed by `pr template` is
only a suggestion. The check:

- Each Markdown heading of the template must appear as a heading in the body
  (any level, case ignored). Headings in code fences or comments do not count.
- An HTML comment (`<!-- … -->`) copied from the template counts as unfilled:
  replace it with the content it asks for. Checkboxes need not be ticked.
- A ticked box whose text holds the command of a configured check, or
  `workit check <name>`, keeps its tick only when that check passed on the head
  as `workit check <name>`; otherwise `pr create` and `pr edit --body-file`
  untick it and print a note. What stands around the command does not matter:
  quotes, a prompt sign, `CI=1`, "no errors", the next indented line. A box in
  a code fence counts too, so write an example of one unticked. A command of one
  word (`pytest`, `make`) is not looked for, since a sentence can hold that word:
  only `workit check <name>` names such a check. A box that names no configured
  check stays as written. Workit never ticks a box itself.

A body that misses a heading or keeps a comment exits 3 with
`pr_template_unfilled` (`data.reason`, `missingHeadings` and `leftComments` in
`--json`), opens nothing, and names the missing headings and the template. With
`prTemplate: repo` and no repo template, or a path the repo lacks, `pr create`
and `pr template` exit 3 with `pr_template_missing`, naming the paths searched
and the `workit workspace set <ws> prTemplate=workit` that switches to Workit's.
There is no flag to skip the check: set `prTemplate` instead. The release PR
that `workit release finish` opens on a non-git-flow repo carries a generated
body and is not checked.

When the PR changes a visible surface (`.tsx`, `.jsx`, `.vue`, `.svelte`,
`.astro`, `.html` or a stylesheet, outside `docs/`, tests, fixtures and stories;
a file that was only moved or removed does not count) and the
body has no picture or video, `pr create` prints one `note:` asking for one
(`data.pictureAdvice` in `--json`). A word on it under **Not tried**
("no screenshot: …") answers it. It never refuses, and terminal output is not
detected. A log goes in the body as text and passes the same
secret check as every outgoing text.

#### The proof block

`pr create` and `pr edit` write what the ledger holds for the PR's head between
two marker comments:

```md
<!-- workit:proof -->
Head 4be1c2d: lint, typecheck passed; test failed · Review: verified (live), not by the author
<!-- /workit:proof -->
```

- Checks: the last run of each configured check on that exact commit with a
  clean tree. Ad-hoc runs (`--name <n> -- <cmd>`) are left out. A check that the
  checks config committed at that commit does not name reads
  `1 private check passed`, without its name; with no committed config the
  built-in names (`test`, `lint`, `typecheck`, `check`, `packaging`) are shown.
- Review: the verdict the merge gate reads, its kind and whether the author
  gave it. A verdict on another commit reads `carried from` or
  `stale: reviewed` with that commit. Its text (`--how`) is never published.
- Each write takes out every block and writes one, where the first marker was,
  else at the end of the **Proof** section, else at the end of the body. A marker
  is Workit's only when it is alone on its line, and a marker line in a code
  fence counts too; one in a sentence or behind `> ` is text and stays. A write
  takes out at most the marker lines and the single line between a start line and
  the end line right after it: when more lines stand there, they stay, below the
  new block.
- The block comes from this machine's ledger only, so a block that another of
  your machines wrote is replaced: refresh it on the machine that ran the checks.
- With no check recorded for the head it reads `No check recorded for <head>`.
  With no review either, a body that has neither the markers nor a **Proof**
  heading goes out as it is.
- `pr edit` refreshes the block a PR has; after a push, `workit pr edit --pr <n>`
  needs no other flag, and says `already current` when nothing changed.
  `ledger verdict` refreshes it too when the ledger knows an open PR of the
  branch (or `--pr` names it) and that PR is at the judged head. The verdict is
  stored and printed first; the refresh waits at most 6 seconds for the forge,
  and when it fails one `note:` says why and the exit code stays the verdict's.
- A [shared workspace](#shared-workspaces) gets no block: it would name Workit.

The markers are a convention, not a signature: someone who edits the body on
the forge can change the block until the next write. The body is read right
before the write, so an edit made on the forge in that moment is overwritten. Of
two verdicts recorded at once, the block can show the earlier one until the next
write.

### Shared workspaces

Some team repos must not mention Workit. Mark the workspace with
`workit workspace set <ws> shared=true` and `pr create` and `pr edit` print one
`warning:` line on stderr for each place the PR names Workit (a whole word, any
case): the title, the body with its line numbers, and each new `.md` or `.mdx`
file the branch adds since its base. A whole word means no letter, digit or
underscore, in any script, touches it: `Workité` and `workit_cli` pass. A URL, a
hyphenated name such as `my-workit-fork` or a code span holding `workit` is
flagged on purpose, since the team reads each one. `pr edit` scans the title
only when you pass `--title`. Each line asks you to reword. The PR still
opens or updates: it is a warning, never a block. What Workit writes itself does
not count: the `Workit-Session:` trailer and `<!-- workit… -->` markers. With
`--json`, `data.sharedWarnings` lists each line that names it as
`{ place, line, text }` (`place` is `title`, `body` or the doc's path). Turn
commit trailers off too with `trailers=false`
([trailers](configuration.md)).

### Linking issues

`workit pr create --issue <id>` (repeatable) links the PR to issues. A
YouTrack id or URL is a YouTrack issue ([YouTrack guide](youtrack.md)), an issue URL names its forge, and a
number is an issue on the workspace's GitHub or GitLab tracker
([`issues.provider`](configuration.md#issue-tracker)), else on the PR's forge:

| `--issue`                                                            | Body line                                                 |
| -------------------------------------------------------------------- | --------------------------------------------------------- |
| `#42`, `42`, `https://github.com/o/r/issues/42` on a GitHub PR       | `Closes #42` (`Refs #42` with `--refs`)                   |
| `owner/repo#42`                                                      | `Closes owner/repo#42`                                    |
| `7` on a GitLab MR                                                   | `Closes #7` in the MR description                         |
| `7` on a GitHub PR with GitLab issues (`issues.repo: group/project`) | `Related to: https://gitlab.com/group/project/-/issues/7` |
| `IRPT-74`, `https://you.youtrack.cloud/issue/IRPT-74`                | `Related to: <baseUrl>/issue/IRPT-74`                     |

A closing keyword does not cross forges, so an issue on the other forge is a
`Related to:` line with its URL.

- Without `--issue`, a [fanout](#parallel-slices-fanout) slice's `issue`
  links by itself, else the branch name does when the workspace tracker has
  `link: true` ([issue tracker](configuration.md#issue-tracker)), as before.
- Each link of a PR the command opened is a `pr.linked` ledger row, and
  `pr status` lists them (`issues:` line, `issues` in `--json`). A PR that
  was already open keeps its body: the output says so and names
  `workit pr edit`.
- With `backlink: true` the PR URL is commented on each linked issue, at
  most once per PR, with the workspace's verified forge credential or the
  YouTrack API. A YouTrack backlink follows `youtrack.writes`: with `ask` it
  is `pending` on a request to approve, and after the user's yes the next
  `workit pr create` or `workit pr edit` of that PR posts it once; with
  `auto` it needs `WORKIT_YT_WRITE=1`.
  An issue on another forge host is not commented on; it is reported as
  `skipped` with a note.

### Issues and findings

`workit issue` reads and writes GitHub and GitLab issues, so an agent never
needs a raw `gh issue close` that the host's permission mode blocks:

```sh
workit issue view <n>
workit issue comment <n> --body-file <f|->
workit issue close <n> --reason completed|not-planned [--comment <text> | --comment-file <f|->]
workit issue create --title <t> --body-file <f|-> [--label|--add-label <l>]…
```

Issues live on the workspace tracker (`issues.provider` github or gitlab,
its `issues.repo`), else on the checkout's forge. `--repo <owner/name>` picks
another repository on the same host. Outside a git checkout `--repo` names
the forge too: the repository on the workspace provider's host (github.com by
default), so `workit issue create --repo owner/name …` works from any folder a
workspace covers; from a folder no workspace covers it is refused, naming a
checkout of the repo or a covered folder to run it from. YouTrack and other hosts are refused,
because no account is verified there. A comment, close or create with
`--repo` outside the workspace's own forge owners (the owner of the
checkout's forge or push repository, of the workspace tracker, or the
workspace's `vcs.account`, and the repositories its `remotes` claim) is
refused with `outside_owner` unless the workspace lists the repository in
[`externalRepos`](grants.md#external-repositories); reading with `issue view`
is never refused. Comment, close and create need the
`pr` grant, the same one as `pr edit` and `pr reply`, and each writes an
`issue.commented`, `issue.closed` or `issue.created` ledger row. `close`
posts the comment first and then re-reads the issue to confirm the close.
The comment is recorded as soon as it is posted. If the close then fails, the
error says the comment is posted and the issue is still open. A retry from
the same session does not post the same comment again.
GitLab has no close reason, so there the reason is kept in the ledger row
only. A rule about how agents should behave belongs in an issue like this,
not in a host memory, which only one host reads.

`workit finding record --queue` files the finding as a new tracker issue, and
`--queue <n>` adds it as a comment on open issue `<n>` (a closed one is
refused). The payload is validated before anything is posted. The issue or
comment URL is stored in the finding's refs as an `external` ref.

`workit finding resolve` without `--task` goes to whichever task of the
checkout holds the finding, so a lead can resolve a helper's finding. What
each disposition needs:

| Disposition | Needs                                                                                              |
| ----------- | -------------------------------------------------------------------------------------------------- |
| `fixed`     | a `workit check` that passed after the finding was recorded and is still current on the tree       |
| `dismissed` | a reason                                                                                           |
| `deferred`  | a reason; `decisionIds` may name the user's decision                                               |

A `fixed` finding finds its check by itself, names it in the resolution and
stays fixed when the branch moves on. `workit task close --outcome verified`
is refused while a finding is open ([review](review.md)).

A helper (a worker launched by OpenCode) can resolve a finding it recorded
itself while the finding is open, as `fixed` or `dismissed`. A finding recorded
by someone else, and any deferral or reopening, is left to the lead. A child session of any host
(`<lead>:<child>`, or a subagent the hook stamped) cannot dismiss or defer a
finding it did not record, from the CLI either. Once the
lead resolves or reopens a helper's finding, the lead owns it and the helper
can no longer resolve it.

A payload with wrong keys is refused with the fix for each key and one valid
payload for that action (`Example: {"action":"resolve",…}`). A worker
assignment outside the task scope is refused with the first path that does
not fit and the lead paths it was checked against.

### Babysitting a PR

With a workspace `defaultEndpoint` of `green` or `merged`
([grants](grants.md#default-endpoint)), an agent that opens a PR keeps
babysitting it without asking. `pr status` names the step in `babysit`:

| `babysit`         | Means                                                                                | The agent                                                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wait`            | checks pending                                                                       | runs `workit ci wait`, in the background where the host allows                                                                                      |
| `wait-forge`      | CI done, but the PR is in a merge queue or the forge is still computing mergeability | runs `workit ci wait` in the background: it polls until the forge settles or its timeout passes                                                  |
| `fix-ci`          | a gating check failed                                                                | one `workit ci rerun --failed --reason flake\|infra` for a clear flake or infra failure; otherwise reproduces with `workit check`, fixes and pushes |
| `address-threads` | unresolved threads or changes requested                                              | lists them with `workit pr threads`, fixes or replies with a reasoned dismissal (`workit pr reply`)                                                 |
| `update-branch`   | conflicts or a rebase the forge requires                                             | rebases its own branch (or `workit stack sync`) and pushes with `--force-with-lease`                                                                |
| `mark-ready`      | a draft with nothing else open (even with a review pending)                          | runs `workit pr ready`                                                                                                                              |
| `ready`           | nothing left for the agent; a human approval may still be pending                    | stops (`green`), or lands with `workit pr merge` once the verdict is accepted (`merged`)                                                            |
| `merged`          | the PR is merged                                                                     | observes it with `workit verify-delivery merge`                                                                                                     |

A branch that is only behind its base reads `ready`: `behindBase` is
information, so a busy base never starts a rebase/CI loop or drops approvals.

`babysit` is `null` for a closed, unmerged PR: the agent stops and reports.
It also stops early for a new consequential choice, a host denial, a review
comment that needs a product decision, a required update that repeats because
the base keeps moving, or after 3 failed fix attempts on the same check.
`green` never merges, and `merged` without the `merge` grant behaves as
`green`.

GitHub is read through `gh api`, GitLab through `glab api`. The forge is
picked from the push remote, and the workspace account's credential is passed
on every call without switching your active login. A login that is not the
workspace `vcs.account` is `blocked` (exit 3) with a hint. A linked worktree
outside every workspace glob (`~/.codex/worktrees/…`, `../x`) uses the
workspace of the checkout it was added from. A worktree inside a glob takes
that glob's workspace, even when it differs from the main checkout's: the
worktree's own path wins. A remote whose forge differs
from the workspace `vcs.provider` blocks the PR and CI verbs (`forge_mismatch`)
until a workspace with a narrower glob names the right provider.

GitLab has no per-job required checks. When an MR's pipeline has a failing
job, Workit reads the project's "Pipelines must succeed" setting
(`only_allow_merge_if_pipeline_succeeds`): with it on, every job that may not
fail is required; with it off, failing jobs are optional and
`--allow-failing` can pass them; unreadable, they stay required. Approval
rules reach the gate through the MR's `detailed_merge_status`
(`not_approved` reads as review required). External status checks (GitLab
Ultimate) are not read.

## Stacks

`workit stack` manages plain base-branch chains (root PR on the trunk, each
child PR on its parent branch) on GitHub and GitLab.

```bash
workit stack plan [--name <n>] [--trunk <b> | --track <t>] [<bottom> … <top>]   # record the chain (default: the current branch's)
workit stack status [--name <n>]         # per PR: READY | WAITING | ADVANCE | COMPLETE
workit stack sync [--name <n>] [--local] [--dry-run] [--force <branch>]
workit stack restack [--name <n>] [--dry-run] [--force <branch>]   # sync, then delete the merged branches locally
workit stack land [--name <n>] [--dry-run] [--max <n>] [--method squash|merge|rebase] [--unverified --reason <why>] [--base-red-ok --reason <why>] [--others-pr --reason <why>] [--allow-failing <check>… --reason <why>] [--timeout 20m] [--interval 30s]
```

- The order is stored in `<git common dir>/workit/stacks/`, shared by every
  worktree. One command at a time may change a stack; a second answers `busy`.
- `pr create` on a branch a recorded stack places on an open parent opens the
  PR against that parent when `--base` is absent, and refuses another `--base`
  with `not_stack_parent` and a `Retry as:` naming the parent. The stack's
  bottom branch, and a branch in no stack, choose their base as before. A
  parent whose PR merged is no base, also before `stack sync` records it: the
  PR opens on the branch that PR merged into (the trunk, a branch below, or
  another branch such as `develop`), with a note; when that branch is gone it
  is refused with `parent_base_gone`. When a lookup fails the parent stays the
  base and the output says so.
- A merge record belongs to a PR and a head commit, not to a branch name. When
  a landed branch is made again, `stack plan --name <stack>` plans it as a new
  branch once it has its own PR or another branch is built on it. Until then,
  and for a commit forgotten on a landed branch, the record stays, the rest of
  the stack still lands, and `plan`, `status`, `sync` and `land` name the work
  in a note (`notes` in `--json`; `land` is then not `complete`). A head the
  forge rebased or amended before the merge is not new work. A PR lookup that
  fails keeps the record and says so; the plan is refused when another branch
  is built on the unread work.
- `sync` restacks each remaining branch onto its parent after a merge (squash
  merges always need this), in the worktree that has it checked out or a
  temporary one, never moving your checkout. A restacked branch must carry the
  same change, or it is `blocked` with `content_changed` and stays local
  unless you pass `--force <branch>`. When the child holds commits of a branch
  below it, the refusal names them: once they have landed, `--force` is enough;
  if not, look at them first, for they go out with the child. The refusal's
  `to undo:` line takes the child back to its old tip, and git refuses it once
  the child has another commit. A commit made on
  the child meanwhile stays in it. The branch must be judged again
  unless `workit ledger check` still accepts the verdict on its old head. On a conflict, resolve,
  `git rebase --continue`, then `workit stack sync` again; when a changelog is
  part of it, mend it with the printed command and `sync` goes on with the
  rebase itself. Branches with merge
  commits are refused.
- `sync` also notices a parent landed by squash on its own (its change has
  the same patch-id as one trunk commit) and rebases the child onto the trunk
  with only the child's commits. It also finds the parent's merged PR when the
  stack was recorded without PR numbers (as `fanout worktree create` records
  it) and retargets the child PR onto the trunk (`retargeted PR #n <parent> ->
  <trunk>`); `stack status` reads that parent as landed and names `stack sync`.
- `land --others-pr --reason <why>` lands PRs another author opened, as
  `workit pr merge --others-pr` does; without it they are refused.
- `land --allow-failing <check> --reason <why>` (repeatable) passes a failing
  optional check on the PRs whose head runs that check, through the same gate
  as `workit pr merge --allow-failing`. A PR without the check is not refused
  for it. Every PR it lets through records its own `merge.waived` row once it
  merges, and lists it under `waived` in `--json`. A required check is never
  waived: naming one that any PR runs as required refuses the whole land
  (`waiver_refused`, exit 3), with nothing merged. A name that no PR of the
  land runs is refused (`unknown_check`, exit 2).
- `land` re-reads a PR whose mergeability the forge is still computing, as
  `pr merge` does; still unknown, it stops at `not_ready` with `babysit:
  "wait-forge"` in `stoppedAt`: wait a minute and land again.
- A restacked branch with the same patch-id and diff keeps its verdict, also
  when its new base changed other lines of the same files and the rebase was
  clean; CI always runs again.
- After a parent PR lands by squash, run `workit stack restack`. A squash
  merge leaves the child carrying the parent's pre-squash commits, so a plain
  rebase onto the trunk would replay them. `restack` reads the merge from the
  forge, rebases the child with `git rebase --onto <trunk> <old parent tip>`
  (only the child's own commits move), lease-pushes it, retargets its PR to
  the trunk, then deletes the merged parent branch locally. It deletes only
  branches the stack recorded, never the trunk or a protected branch, only
  while the local tip is still the head the stack last saw and no worktree
  has it checked out, and only when no commit can be lost: the tip is on the
  trunk, is the head the PR merged at, or is contained in the branch's
  current remote tip. Otherwise it keeps the branch and says why. Each
  deletion prints the sha (`git branch <name> <sha>` restores it, and for 14
  days `workit gc --restore <name>` too) and is
  recorded in the ledger (`stack.branch.deleted`). A failed sync deletes
  nothing. Remote branches are left to the forge's delete-on-merge. Plan the stack (`workit stack plan`) before the parent
  merges: the recorded parent tip is what `--onto` replays from.
- `land` first runs a pre-flight. It judges every PR it would land (every
  open PR of the stack, or the first `--max <n>`) before it merges anything.
  A refusal it can know then stops the land with nothing merged, and every
  refused PR is named with its reason under `preflight` in `--json` (the
  first is `stoppedAt`):

  ```text
  landed nothing
  pre-flight refused 2 of 3 PRs; nothing merged:
    PR #12 (feature/b): needs_verdict - PR #12 has no accepted independent verdict for …
      unblock: an independent session verifies feature/b and runs: workit ledger verdict verified …
    PR #13 (feature/c): merge_refused - others_pr: PR #13 is by ana, not octo (the forge login); …
      unblock: only if the user asks you to land it: workit stack land --others-pr --reason "<why>"
  ```

  The pre-flight covers a missing or stale verdict (`no_verdict`,
  `needs_verdict`), a failing check or a mergeability the forge still cannot
  tell after the re-reads (`not_ready`), a PR that does not target the trunk
  (or, above the root, its parent) (`base_not_trunk`), another author's PR without
  `--others-pr`, `waiver_refused` and the merge grant. A PR above the root is
  judged as it will be at its turn: its parent base counts as the trunk, and
  CI still running is not a refusal, since the land restacks the PR and waits
  for its CI. To land the verified PRs at the bottom while the ones above
  still wait, pass `--max <n>`. `--dry-run` prints the same pre-flight and
  records nothing.
- After the pre-flight passes, `land` merges from the root, one PR at a time
  through `pr merge`'s gates, and judges each PR again at its turn. Some
  refusals only show up then: a head that moved, a forge that refuses the
  merge, or CI that fails after the restack. Such a refusal stops the land at
  that PR. `landed` and the error (`landed before the stop: PR #11 …`) say
  which PRs already merged. Under `merge: true`, `--unverified --reason
  "<why>"` also lands the unverified PRs and records a bypass row for each.

## Parallel slices (fanout)

`workit fanout` records the slices one lead fans out to parallel workers,
shows how each is doing, makes their worktrees, and gates their fan-in. It never spawns agents: the host's own
subagents do that.

```bash
workit fanout plan <plan.json> [--name <n>] [--trunk <b> | --track <t>] [--take-lead]  # register slices; refuse gaps and overlap
workit ledger standing add "<order>" | list | clear [<id>] [--fanout <n>] # the lead's standing orders for every worker
workit ledger standing add --stop ["<note>"] | add --clear [--fanout <n>] # the stop line for running workers, and lifting it
workit fanout brief <slice> [--name <n>] [--mode new|resume] [--attempt <n>] [--host <h>]  # the complete worker brief, verbatim
workit fanout status [--name <n>] [--stuck-after 30m] [--offline]        # per-slice dashboard, STUCK, landing order
workit fanout worktree create <slice>… [--name <plan|plan.json>]       # each slice's worktree, scratch dir, links, WORKTREE line and spawn
workit fanout worktree create <slice> [--branch <b>] [--base <b>] [--tier <t>]  # one unplanned slice (a one-slice plan named after it)
workit fanout worktree release <slice> [--name <n>] [--force]           # stop its processes, record git status, then remove it
workit fanout check [<slice>…] [--name <n>] [--base <ref>] [--offline]  # fan-in gate, landing order
```

- The plan file lists slices: `id`, `branch`, `tier` (`mundane`, `standard`,
  `hard`), `scope` (globs: `*`, `**`, `?`, `{a,b}`; a plain path also covers
  what is below it; `.` is the whole repository; escape literal brackets as
  `\[` and `\]`, e.g. `app/\[id\]/page.tsx`, written `"app/\\[id\\]/page.tsx"` in
  JSON; any other backslash is read as a Windows separator, and `\*`, `\?`,
  `\{`, `\}` or a mix of both readings is refused: use `/`), optional
  `owns`, `dependsOn`, `base`, `worktree`, and the brief: `goal`, `acceptance`, `verify`, `forbidden` (plus `reason` (required under the default `delegation: inline-first`, see [configuration](configuration.md#delegation)) and optional
  `context`, `timebox`, and `issue`: one id or a list, linked by the slice's
  `pr create`). The shape is in the fanout skill's
  `references/brief.md`. It is stored in `<git common dir>/workit/fanouts/`,
  shared by every worktree, and each plan appends a `fanout.planned` ledger
  row.
- The trunk is `--trunk`, else the plan's `trunk`, else, with
  [release tracks](configuration.md#release-tracks), the PR target of the
  checkout's line, as for `stack plan`. When the line cannot be told apart
  `plan` is `blocked` until you pass `--track <name>` or `--trunk`. Without
  tracks it is origin's default branch, else `main`.
- One lead owns a plan: a re-plan replaces
  the whole file, and is refused as `busy` when another re-plan changed it
  meanwhile.
  Each slice records a `hash` of its definition: goal, acceptance, verify,
  forbidden, scope, owns, branch, base and dependencies, but not tier, reason,
  timebox, context, issue or the worktree path. A re-plan that leaves a slice's hash
  unchanged continues its run; one that changes it starts a new run for that
  slice alone, so ledger rows from before the change no longer link a merged
  PR to it or count as its worktree. Liveness (`STUCK`, last activity) still
  reads every row on the branch, and editing one slice never unlinks a merged
  sibling. A new plan (not a re-plan) under a name that still has standing
  orders in force warns and lists them, with `workit ledger standing clear
--fanout <n>` to drop them if they belong to an earlier run.
- `"fanIn": "integration"` is the one-PR mode: the trunk is an integration
  branch (planning refuses it on origin's default branch), each worker rebases
  onto the integration tip (`workit git rebase --onto`) before reporting, and
  the lead lands slices with fast-forward merges, then ships the integration
  branch as one PR. The default, `"prs"`, is one PR per slice, and workers
  never merge.
- `ledger standing add "<order>"` records a standing order (a `standing` row)
  for the fanout that `--fanout` names, else the one `fanout` commands would
  pick; `add --fanout` must name an existing plan. An order is one line (a
  newline or control character is refused). The plan records its lead, the
  session that first made it (`leadSession`); only that session may add or
  clear orders, and `brief` and `list` count only the orders a lead
  recorded, so no worker, verifier or hand-written row can inject one. `list`
  shows the orders in force; `clear <id>` ends one and `clear` ends them all
  (a `standing.cleared` row).
- Workers already running get each change on their next hooked tool call,
  once: the orders added and the orders cleared since they last looked
  (their brief's orders are not repeated). A worker is a subagent or child
  session of the lead, a session acting as `<lead>:<x>` or `<lead>-w-<slice>`,
  or any session on a slice's branch; the lead itself gets nothing. Claude
  Code and Codex carry it as the pre-tool hook's `additionalContext`, Antigravity with the next
  model call of a session on the slice's branch, and OpenCode in the child's
  system context on every model call while the change stands. A call with nothing new costs two small file
  reads (`<git common dir>/workit/standing/`) and never loads the runtime.
- `standing add --stop ["<note>"]` is the stop line: an order every running
  worker gets on its next tool call telling it to start nothing new, stop
  what it started (dev servers, browsers, watchers), commit only finished
  work and report to the lead now. Briefs rendered while it stands carry it
  too. `standing add --clear` lifts it (only the stop orders; the others
  stay) and tells running workers the stop is lifted.
- Sessions change with each new conversation. A lead that resumes in a new
  session runs `fanout plan <plan.json> --take-lead`: the plan records the
  current session as `leadSession`, keeps the previous lead in `formerLeads`
  (its orders stay in force until the new lead clears them; it can no longer
  add any), and the ledger gets a `fanout.lead.changed` row (`from`, `to`).
  `--take-lead` is refused without a `WORKIT_SESSION_ID` and from a worker or
  verifier id (`<lead>-w-<slice>`, `+try<n>`, `<lead>-v<n>`, or any id with a
  colon: the Claude Code hook's `<lead>:<agent id>` and `--as` ids). A
  re-plan from another session without the flag keeps the lead and notes how
  to take it.
- A plan recorded before lead sessions has `leadSession: null`. Its standing
  orders count from any session, and `standing add` and `clear` fall back to
  refusing the worker and verifier ids above. `--take-lead` gives it a lead.
- `brief <slice>` prints the worker brief: MODE, GOAL, SCOPE (with `owns`,
  branch and base), CONTEXT, ISSUE (when the slice has one), ACCEPTANCE,
  VERIFY, TIER, TIMEBOX (default 30
  minutes), SCRATCH, FORBIDDEN, the fan-in rule, REPORT, the standing orders
  in force, the worker's `WORKIT_SESSION_ID` (`<lead session>-w-<slice>`) and
  the worker rules. MODE is `resume` when the branch exists, else `new`
  (`--mode` overrides; `resume` needs the branch). SCRATCH is the worker's
  own dir outside every working tree, `<state>/scratch/<repo>/<slice>`
  (`~/.local/state/workit/scratch/…` by default; `+try<n>` for an attempt), so
  Prettier, ESLint or Jest in the worktree never see it and no repo has to
  ignore a Workit file. The verifier SPAWN line still sends a judge's probes
  to `<worktree>/.workit-scratch`, which `info/exclude` hides from git.
  `--attempt <n>` (1-9) renders one attempt
  of a race on branch `<branch>-try<n>` (refused when another slice has that
  branch), worktree `<worktree>+try<n>` and session `<lead>-w-<slice>+try<n>`.
  The lead needs a `WORKIT_SESSION_ID` (it refuses without one); a worker id
  longer than 128 characters hashes its slice part.
- Slices are independent PRs off the trunk by default. A slice with exactly
  one `dependsOn` is stacked on that slice's branch, and `worktree create`
  records it as a `workit stack` (a second child of one parent starts its own
  stack); `fanout status` lists each stack (`stack <name>: a -> b`) and names
  `workit stack sync` once a parent has landed. Once every dependency
  has landed (a merged PR, or git finds the squashed change on the trunk),
  `worktree create` starts the dependent slice from the trunk instead of the
  dependency's pre-squash tip, says so in a note, and its brief names the
  trunk as the base. `check` then diffs such a child against the trunk, so a
  landed parent's files never read as edits outside the child's scope.
- `plan` exits 2 (`invalid_input`) and lists every empty or placeholder brief
  field, unknown or cyclic dependency and bad glob. It exits 3 (`blocked`)
  when two slices may write the same file. It checks the trunk's files plus
  one sample path per glob and brace alternative (`src/new/**` ->
  `src/new/<any>`, `src/{a,b}/**` -> `src/a/<any>`, `src/b/<any>`), so overlap
  in directories nobody has created yet is caught, and paths that differ only
  in case count as one file. A scope path that differs only in case from a
  trunk file or directory (`src/API` against `src/api`) is `blocked` too. Each overlap comes with a fix: an
  owner (`owns`) for lockfiles, manifests, barrels and CI config, otherwise a
  `dependsOn` that serializes the slices. Overlap between slices that already
  depend on each other, or with exactly one owner, is accepted.
- `check` reads the slice branches as git has them locally (fetch first). Per
  slice it flags files changed since its base outside its scope (a file
  another slice owns counts as outside), conflicts with the trunk, and
  conflicts with each sibling branch from `git merge-tree`. A sibling
  conflict is charged to the slice that lands later. A slice whose
  dependency is not ready waits. Two siblings that change one file under
  different case are flagged too, as is a file a slice adds that the trunk
  spells differently only in case (a case rename that removes the trunk's
  spelling is fine). Merge checks need git 2.38 or newer.
- A slice that already landed is done: `check` and `status` skip it and its
  dependents stop waiting. Landed means its PR merged (squash merges
  included, even after the branch was deleted), asked through `gh`/`glab`.
  A merged PR whose branch is gone counts only when the ledger links the
  branch to the slice: a `worktree create` row made under the slice's current
  hash, or a row such as a verdict recorded on the merged head since that
  hash was first planned. An older branch, or an older fanout of the same
  name, is not taken for it. Without the forge (`--offline`, no CLI, no login, or after
  the first timeout or unavailable answer in a run) git decides: the branch
  tip is on the trunk and its reflog shows a commit made on the branch (a
  branch only fast-forwarded to a newer trunk does not count), or its change
  has the same patch-id as a trunk commit (a squash merge that applied
  cleanly). A landing whose changed paths read on the trunk exactly as before
  it (a revert) is not landed, and the slice's notes say so. Exit 0
  means every checked slice is ready or landed and `next` names the landing
  order: dependencies first, then plan order.
  Exit 3 names the first blocked slice and how to unblock it. The verdict per
  slice is shown; `pr merge` still enforces it.
- `status` reads side effects only, never worker reports. Per slice: the
  branch head and its age, the PR and its CI (when the forge answers), the
  ledger verdict on the current head, and landed. A slice is `STUCK` when it
  started, has no accepted verdict, and nothing moved for longer than
  `--stuck-after`, else its `timebox` (`45 minutes`, `2h`, `1h30m`), else
  30 minutes: no commit or branch update, no ledger row for its branch or
  slice. The
  landing order lists slices with an accepted verdict and, with the forge,
  an open PR whose checks pass, each after the dependencies it waits for;
  `spawnable` lists slices that can start now (every dependency landed, or a
  stacked child whose only open dependency is its verified parent). Without
  `gh`/`glab` it still answers (exit 0), says the forge is off, and its next
  step asks for a PR (`workit pr create`) before any merge. When a slice's PR
  merged on the forge while the local remote-tracking trunk is not fetched,
  `status` and `check` fetch that one ref once per run before judging a
  revert, so a merged slice is not called reverted on a stale trunk; if the
  fetch fails the slice stays landed and a note says to run `git fetch`.
- `--name` on `brief`, `check`, `status` and `worktree` takes the plan's name
  or its file (`--plan` is the same flag): a file no plan holds yet is
  registered first, as `fanout plan <file>` would. A file already registered
  (a plan with its name, or holding the same slices, under any `--name`) is
  used as stored, keeping the `--trunk` given at plan time; a file that grew
  slices re-registers under that name and trunk. A name no plan has registers
  the one file in `workit dir plans` whose name starts with it. "No fanout
  plan named X" lists the registered names. `fanout plan` refuses a slice
  branch the workspace branch policy refuses and names the allowed one.
  With no plan recorded, `fanout status` says so and exits 0; a bare
  `worktree create` of a slice no plan holds is refused when several plans
  could be meant (a typo never makes an unplanned slice), and `status` prefers
  the lead's real plan over its unplanned one-slice plans.
- `worktree create` takes several slices and prints, per slice, its
  `WORKTREE: <path>` line and the spawn that carries it: Claude Code's
  `SPAWN: Agent subagent_type: "workit:implementer", run_in_background: true,
  description: "<slice>", prompt: "…"` (with `model` and `effort` only when the model or
  effort configured for the implementer at the slice's tier differs from its
  agent file), elsewhere the prompt for the
  host's implementer subagent. The prompt is the WORKTREE line first, then
  `WORKER`, `TIER`, `TIMEBOX` and "Run `workit fanout brief <slice> --name
  <plan>` and follow it exactly.", so the brief never passes through the lead's
  context. It stops at the first slice that fails, after printing the ones
  made; `--json` is the slice's data with `prompt` and `spawn`, or
  `{ "worktrees": [...] }` for several. One slice with `--branch <type>/<slug>`, or
  with no `--name` where no registered plan holds it and none would be picked
  for this checkout (a typo in a planned slice stays an error), is unplanned: it gets a
  one-slice plan named after it on that branch, else the first of
  `feature/`, `feat/`, `fix/<slice>` the branch policy allows (optional
  `--base`, `--tier`), whose brief says the lead's prompt states the
  task; a slice a registered plan holds is made from that plan, and two or
  more slices need a plan file.
- `worktree create` (on every host; Claude Code's implementer no longer uses
  its native isolation) adds the slice's worktree at its planned path. A new
  slice starts at its base and gets its branch through `workit git branch`
  (branch policy applies); an existing branch is checked out as it is (`MODE:
resume`). It also makes the worker's scratch dir for its temp files,
  `<state>/scratch/<repo>/<slice>` (mode 0700, the same `<repo>` name as the
  worktree's dir), outside the worktree: nothing Workit adds there shows in
  `git status --ignored` or in a repo tool's scan. Writing there is never
  denied to a confined implementer: it is outside every checkout.
  The worktree then gets its own `node_modules` from the frozen install of
  its own lockfile, run in the worktree by that lockfile's package manager:
  `bun install --frozen-lockfile` (`bun.lock`, `bun.lockb`),
  `pnpm install --frozen-lockfile`, `yarn install --immutable` (Yarn 2+) or
  `--frozen-lockfile` (Yarn 1), `npm ci`. It is the plain install the repo's
  own developers run (its lifecycle scripts, no more), its output goes to
  `deps-install.log` in the scratch dir, and after `--install-timeout`
  (default `5m`) its whole process tree is killed: the package manager runs
  as the leader of its own process group, so its lifecycle scripts and
  helpers go with it (`taskkill /T /F` on Windows). A shared `node_modules` can drift from
  what the lockfile installs, even with identical lockfiles, and a test that
  reads installed packages then fails only in slice worktrees (#934). The
  output says `deps own install (<command>)`, `--json` has
  `deps: { mode, from, command, fallback }`, and the brief's `DEPS:` line
  says it too.
  When the package manager is not on PATH, or the install fails or times
  out, the partial `node_modules` is removed and the worktree is linked as
  with `--deps link` instead, loudly: `deps LINKED from <checkout> (<why>)`,
  `deps.mode: "linked"` with `deps.fallback` in `--json`, a
  `LINKED, not installed` note, and a `DEPS: LINKED` line in the brief that
  the verifier SPAWN line repeats, so a failure that reads installed packages
  is reproduced on an own install before it fails the candidate. A worktree
  without a lockfile is linked the same way, and a repo with neither a
  lockfile nor `node_modules` gets nothing.
  `--deps link` (for a repo whose install is too slow to run per slice)
  links instead of installing. A workspace sets either choice, and the
  timeout, for every create with `fanout.deps` and `fanout.installTimeout`
  ([configuration](configuration.md#fanout-worktree-dependencies)); the flags
  override them. Where the main checkout has `node_modules`
  (also `packages/*/node_modules`) that git ignores, the worktree gets its
  own: relative links such as workspace packages (`../../packages/<name>`)
  and `.bin` entries resolve inside the worktree, installed packages link to
  the main checkout's (about 20 ms for this repository, no install). Tests in
  the worktree then import its own workspace packages, not the main
  checkout's. When git does not ignore `node_modules`, nothing is linked and a
  note says so. Nothing is linked either when a lockfile (`bun.lock`,
  `pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`) differs between the
  main checkout and the worktree: a stale main checkout would hand the slice
  the wrong versions. Nor when the main checkout's `node_modules` were
  installed for an older `bun.lock` (it was pulled without `bun install`):
  every top-level package `bun.lock` pins must be installed at that version.
  The output (and `install` in `--json`) then names the exact command to run,
  such as `bun install --frozen-lockfile --cwd <worktree>`, and the brief's
  `INSTALL:` line repeats it until the worktree has `node_modules`.
- An implementer subagent is confined to such a worktree by Workit's
  pre-tool hooks (Claude Code; Codex when it names the agent on the tool call;
  Antigravity when the call that starts it names the role): its first edit or mutating git command inside one binds it
  (`worktree.bound` ledger row), and afterwards a change outside it is denied
  naming the worktree. Before it is bound, a change outside every Workit
  worktree is denied, so it never edits the lead's checkout. Files outside any
  repository stay host policy. What the lead owns is always denied to it:
  `git worktree add|remove|prune`, branch deletes, moves and force-resets,
  `update-ref`, `symbolic-ref` writes, tag deletes, delete pushes, force
  pushes with a refspec, refspec pushes with `:` or `+`, `git replace|filter-branch|gc|prune|repack|sparse-checkout`,
  `git config` and `git remote` writes, `git stash drop|clear`, and `workit
fanout plan|worktree` (also behind `--json`, `--cwd`, `--session`). A
  command whose writes Workit cannot read (`python -m <module>`, `xargs rm`,
  `find -delete`, or a `python -c`, `node -e` or `node -p` script that may
  write, delete, run a command or load code) counts as a change in the
  directory it runs in. An inline script that only reads (f-strings, template
  literals, whole-line comments and division included) changes nothing when
  it imports only the modules Workit reads: `json`, `re`, `pathlib`,
  `os.path`, `sys.argv`/`stdin`/`stdout`, Node's `path`, `url`, `util` and
  `fs` reads (`readFileSync`, `readdirSync`, `statSync`, `existsSync`…),
  among others; any other import, a module used other than as `name.member`,
  `process` past `argv`/`env`/`cwd`/`stdout`, `awk` that runs a command or
  prints to a file, `sed` with `w` or `e`, `deno eval` and `tsx -e` count as
  writers, and so do wrappers whose command Workit does not follow (`flock`,
  `ssh`, `watch`, `strace`). A verifier or reviewer refused this way is told
  which import or name it was, and is told to retry from its scratch dir
  when the script reads no relative path, else to read with `cat`, `jq`,
  `grep` or the Read tool. A link inside the worktree may not point outside
  it. A refusal is two lines: what was refused, then the exact `Retry as:` call
  (an interpreter run elsewhere becomes `cd <worktree> && …`) or why none
  exists. After a `cd -`, `cd "$VAR"` or
  `popd` Workit cannot follow, a write is denied until it names an absolute
  path, `git -C <worktree>` or `workit <verb> --cwd <worktree>`. This guards against
  hand edits and is not a sandbox: writers such as `tar -C`, `unzip -d`,
  `curl -o`, `ed` or `sqlite3` and script files an interpreter runs are not
  judged, so the merge gate and a non-author verdict still check the diff.
- `worktree release` refuses while the worktree has uncommitted changes, unless
  `--force`, or is on a commit that no branch holds, even with it. It records
  the worktree's `git status` in the ledger (`fanout.worktree.releasing`),
  locks the worktree in git, hands over its own `.workit-scratch` and deletes it,
  and then ends the worker's out-of-tree scratch dir: only a real directory this
  user owns under `<state>/scratch`, never through a symlink. What either held is
  [packed and kept](cleanup.md#old-notes). The branch is
  kept. `fanout.worktree.released` comes last, so a release that stopped goes on
  when it runs again. When the worktree is gone already, it records that the
  slice is over and leaves the scratch dir in place. When the plan file is gone
  or broken, `--name <plan>` still finds the slice in the ledger.

  It removes only a worktree that `create` made for this fanout, slice and
  path, even with `--force`. Its ledger row says so, no later release removed
  it, and git's admin dir for the worktree (`.git/worktrees/<id>`) holds the
  random token `create` wrote there and has the id and inode the row recorded.
  Right before each delete it checks again that the admin dir's lock carries
  the row's token, that the worktree's `.git` file points to that admin dir,
  and that the admin dir points back to the worktree. Whatever fails this stays
  on disk, and the command says what stands there: a worktree removed by hand
  and re-added at the path, a clone, a plain directory, the main checkout. For
  a row written before the token, `--force` is refused. An empty directory that
  existed before `create` is left in place.

## Heavy checks share the machine

Parallel agents run their checks on one machine. Workit runs each heavy check
(`test`, `build`, `packaging`, or an ad-hoc `--heavy` command) under a
machine-wide lease and weighted budget, so two test suites never start at
once, and on Linux it gives each one its own memory and CPU limit. Light
checks (`lint`, `typecheck`, `format`) and light ad-hoc commands (a formatter,
one linter or one test file) run at once. The queue, the budget, stuck
holders, exit codes and every `resources` field are in
[the heavy-check lease](checks.md#the-heavy-check-lease).
