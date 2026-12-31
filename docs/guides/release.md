# Tag-driven releases

Some repositories release by pushing a version tag: a GoReleaser,
cargo-dist or other release workflow runs on `push: tags` and publishes the
forge release. They use github-flow with no release branch, so the git-flow
verbs (`workit release start|finish`) do not apply. `workit release tag`
creates and pushes the tag. An agent needs no raw `git tag` and gets no
permission prompt. The workspace's `release` grant decides whether it runs
([grants](grants.md)).

```bash
workit release tag v1.4.0 --dry-run    # the steps, CI verdict and grant, nothing changes
workit release tag v1.4.0              # tag origin/main and push the tag
workit release tag v1.4.0 --wait       # wait for trunk CI, tag, then wait for the release workflow and the forge release
workit release tag v1.4.0 --float-major   # then move the floating major v1 to it, no forge release
workit release publish --draft v1.4.0 --wait   # publish the tested draft release, wait for its release: published workflow
workit release notes edit v1.3.0 --from-changelog   # backfill a published release's notes
```

## `workit release tag <vX.Y.Z>`

In order, it:

1. Refuses without the `release` grant and names it. Nothing is fetched first.
2. Fetches the remote trunk from the trunk's push remote (`origin` unless
   `main` pushes elsewhere); the checks, the push and the verification all use
   that remote, whatever the current branch tracks. The tag goes on the trunk
   tip. The forge reports CI on a branch tip only, so `--at <ref>` must name
   that tip (`at_not_tip` otherwise); only a push remote that is a local path
   takes an older commit the trunk has.
3. Reads CI on the trunk tip. Red CI (`ci_red`, with the `workit ci rerun`
   fix), CI still running (`ci_pending`) and no CI report on that commit
   (`ci_unknown`) are refused. With `--wait`, CI still running (or not yet
   reported, as right after a merge) is waited out first, within `--timeout`,
   and the tag goes on once it is green; red CI is still refused. Without
   `--wait`, the `ci_pending` refusal ends in `Retry as: workit release tag
   <vX.Y.Z> --wait` (with the `--at`, `--timeout` and `--interval` given). A push remote that is a local path has no forge, so CI is
   not read there. Past the two-minute grace, `--wait` reads an empty check
   set the way `workit ci wait --branch` does: where CI runs on the tip (or
   that is unknown) it keeps waiting.
   A trunk that deliberately runs no CI on push sets `trunkCi: if-present`
   on its own workspace entry (`workit workspace set <workspace>
   trunkCi=if-present`). It applies only to
   checkouts that entry selects, never to repositories of a narrower entry
   inside it. An empty check set then passes when no CI runs on the tip (no
   Actions run on it, or no `.gitlab-ci.yml`), and the tag's own workflow is
   the gate. Red or pending CI is still refused. Without `--wait`, a tip that
   reached the trunk less than two minutes ago is refused, since its CI may
   not have registered yet. On GitHub that time is the trunk's latest push
   in the repository's activity feed, never the commit date, so an old
   commit pushed just now still waits. When the latest push moved the trunk
   to another commit, or the feed cannot be read, the refusal is
   `ci_unknown`. On GitLab the commit date counts. The default,
   `trunkCi=required`, refuses an empty set (`ci_unknown`).
4. Refuses a tag that already exists here or on the remote (`tag_exists`):
   a release tag never moves. The tag of a run that stopped is the exception
   ([below](#a-release-that-stopped)).
5. When the repository keeps a changelog (`CHANGELOG.md` or the workspace's
   `changelogPath`), requires a `## [X.Y.Z]` section at that commit
   (`changelog_section_missing`, which names the heading it looked for: the
   tag minus the release tag prefix). To fix it, move the Unreleased entries
   into that section on a branch, merge it through a PR, then rerun. A
   `changelogPath` the commit lacks is refused `changelog_missing`, naming
   that path and whether `CHANGELOG.md` is there, unless the workspace sets
   `changelog: off` itself. With no `changelogPath` and no `CHANGELOG.md`,
   the tag goes on without a section when `changelog` is `off` or unset;
   under `update` or `create` it is refused `changelog_missing`, naming the
   file.
6. Creates an annotated tag whose message is the changelog section. No local
   branch moves, so the checkout can be on any branch, even behind.
7. Pushes the tag through `workit git push --release`, with the same grant,
   identity and remote-tip checks. When the push is refused, it deletes the
   local tag it made so a rerun can tag again.
8. With `--wait` (`--timeout`, default 30m, one deadline for the CI wait
   and this one; `--interval`, default 30s), it polls the workflow runs on the tag (GitHub Actions runs, GitLab tag
   pipelines), showing each run and its state. It fails when one fails, and
   the failure names `workit ci rerun --run <id> --reason flake` for a flake
   or an infra error (read `workit ci logs --failed` first); it
   succeeds once the forge release exists. `--wait` can outlast a shell
   timeout, so run it in the background. Before anything else, `--wait`
   checks that a workflow runs on the tag push (on GitHub, a workflow under
   `.github/workflows` whose `on:` takes the tag, filters included; on
   GitLab, a `.gitlab-ci.yml`). A workflow whose `on:` block it cannot read
   (a flow mapping, an alias, a pattern that is no valid filter) counts as
   unknown, never as none, and never stops the command. With none it is
   refused at once
   (`no_release_workflow`) and nothing is tagged: tag without `--wait`, then
   publish the forge release with `workit git push --release <tag>`.
   A tag pushed another way (`workit git push --release`, or a tag made
   without `--wait`) is waited on with `workit ci wait --tag <tag>`; a failed
   run on it is rerun with `workit ci rerun --run <id> --reason flake`.

### The tag prefix

The release tag prefix is, in order: the branch policy's
`releaseTagPrefix`, else the workspace's own (`workit workspace set
<workspace> releaseTagPrefix=` for bare-version tags such as `8.4.28-1`),
else git-flow's `gitflow.prefix.versiontag`. When none of them is set,
Workit detects the prefix from the repository's tags: it takes the newest
tag shaped `[v]X.Y.Z` (an optional suffix such as `-rc.1` allowed,
compared by `X.Y.Z`) and uses its prefix, `v` or none. On a tie, and in a
repository with no such tag, the prefix is `v`. A repository tagged
`1.14.4` and `2.0.0` therefore releases `2.1.0` with nothing set, and one
tagged `v1.0.0` keeps `v`. Set `releaseTagPrefix` when the detection
picks the wrong one, for example in a repository moving between schemes.

Every refusal and unblock names the repository's own shape
(`<version>` or `v<version>`). A tag without the prefix is
refused with the prefix named. A prefix starting with `-` is refused, since
git would read it as an option. With the empty prefix, a release tag
starts with dotted numbers (`1.2.3`, `8.4.28-1`, `2026.12.02`,
`1.2.3.RELEASE`), so a commit id, a date such as `2026-12-02` or a lone
number is no release tag.

The shell hook reads the same prefix. A raw `git push origin 2.1.0` of a
release tag is judged as a tag push, even before `2.1.0` exists locally,
and never by the branch-name policy: it is refused with the release-tag
reason and `workit git push --release 2.1.0`.

### Release settings

`trunkCi`, `releaseTagPrefix`, `changelog` and `changelogPath` are
ordinary workspace settings that you or an agent set with `workit
workspace set`. They shape the checks `workit release tag` runs. What
authorizes a release is the `release` grant, which only you raise.
`if-present` never accepts red, pending or unreadable CI, and a
`changelogPath` the commit lacks is refused.

`releaseNotes` is the exception. Under `review`, `workit release tag`,
`workit git push --release` and `workit release finish` all refuse until
you approved the current draft of the version's notes: nothing is tagged
here or on the remote. The refusal names the next call: `workit release
notes draft <version>` when there is no draft, then `workit release notes
approve <version>`, which Claude Code asks you about inline; after
the approval the same `release tag` tags and pushes. A draft edited after
your approval waits again. `--dry-run` reports the mode
(`releaseNotes` in its JSON). Under `auto` and `off` the tag goes as
before. Lowering `releaseNotes` is yours alone, per release line.
`workspace add`, `set` and `rm` refuse an agent that lowers it or remaps
which line a tag resolves to (a track's `tagNamespace` or branches, a
release package's namespace, the tag prefix, a track or package added or
removed) where a line is `review`, and ask you at your terminal; the seal
keeps `review` in force after a direct edit of `workspaces.json`, and
`WORKIT_WORKSPACE_NAME` cannot pick a laxer entry than the folder's own.
The gate also judges the tag by its name: a tag under a `review` track's
`tagNamespace` waits for approved notes even when a tag prefix from git
config (`gitflow.prefix.versiontag`), `WORKIT_PROFILE` or another entry
resolves it to a laxer line, and a tag that a `review` track without a
`tagNamespace` reads the same as the workspace line takes the stricter
`review`; a tag under no review namespace keeps its line's mode
([the release-notes gate](grants.md#the-release-notes-gate)).

Workit never creates the forge release itself. The tag's release workflow
does.

## A release that stopped

`release start`, `release finish`, `release publish` and `release retag` that
were killed, timed out or lost the network are run again as they were, and go
on from where they stopped:

- `release start` checks out the branch it made and records it.
- `release finish` skips the merges, the tag and the pushes that are done. It
  also goes on when the release merge or the tag is only on the remote, and when
  your local production branch was reset: the tagged merge goes back in, and the
  tag stays on it. Outside git-flow it pushes the branch and opens the release PR
  once; when that PR has merged it is refused and names `workit release tag`.
- `release tag` and `release package` finish when they stopped after the remote
  took their tag.

A version tag names one commit for ever, so three cases stay refusals. The first
two print a command that goes on, for this checkout, from any directory:

- `tag_exists`: the tag is here and the remote does not have it. The remote may
  have had it (a push cut short, a plain `git push`), so `release tag` and
  `release package` do not go on from it. The command deletes the local tag and
  runs the same call again, `--at` included.
- `tag_withdrawn`: this checkout pushed or retagged the tag on this remote, and the
  remote no longer has it. Workit reads the commit it named from its ledger: no
  verb publishes it on another one, or again by itself. The command puts it back on
  its own commit. When that commit is not here, or a retag may have moved the tag
  (it stopped before its record, or an older Workit made it), Workit names no
  commit: release the next version. `workit git push --release` then takes the tag
  only on the commit that retag moved it to.
  `release start` refuses such a version too. Workit knows the remote by its push
  URL (the ssh and https forms of one repository are the same): a renamed
  repository or a new remote starts clean.
- The remote cannot be read: nothing is merged, tagged or pushed. Run it again.

What Workit cannot see: `release finish` goes on from its own local tag, also when
that tag alone was pushed with plain `git push` and then withdrawn.

## `workit release tag <vX.Y.Z> --float-major`

Moves the floating major tag (`v1` for `v1.4.2`) to a released version,
the tag that consumers of a GitHub Action or reusable workflow pin
(`@v1`). Run it once the release `vX.Y.Z` is out:

```bash
workit release tag v1.4.2 --float-major --dry-run   # where v1 is and where it would go
workit release tag v1.4.2 --float-major             # move v1 on origin to v1.4.2
```

It needs the `release` grant, like the release itself, and asks nothing
else. It refuses unless `vX.Y.Z` is a full release (no prerelease or build
suffix) that the trunk's push remote already has (`not_released`) and the
fetched trunk contains (`not_on_trunk`). Then it force-updates only
`refs/tags/v1` on that remote, as a lightweight tag on the release's
commit, leased on the value it read: when `v1` moved in between, it
refuses `alias_moved` and nothing changes. It verifies the remote tag,
moves the local `v1` to match and records one `release.float_major` ledger
row with `from` and `to`. When `v1` is already there, nothing moves. It
never creates a forge release, so `v1` never takes Latest.

`workit git push --release v1` (or `v1.4`) refuses an alias tag
(`alias_tag`) and names this command: an alias never moves through a
release push and never gets a forge release. `--at`, `--wait`,
`--timeout` and `--interval` do not apply with `--float-major`.

A moved `vN` is a rewritten tag: a clone that already holds the old `vN` keeps it on a plain
`git fetch --tags`. Consumers that pin `vN` locally refresh it with `git fetch --tags --force`.

## `workit release retag <tag> <sha>|--head`

Moves a published release tag that went out on the wrong commit. Only you
run it, at your own terminal:

```bash
workit release retag 1.2.0 3f9c2e1   # or --head for the checked-out commit
```

It refuses a floating alias tag (`alias_tag`, moved with `--float-major`
instead), a tag the release branch's push remote does not have
(`not_published`) and a commit that the fetched release branch (the
line's production branch) does not contain (`not_on_release_branch`).
Then it shows where the tag is and where it would go, and asks you to
type the tag to confirm. Anything else moves nothing. In an agent's shell,
a host mode no person sees, or without a terminal, it refuses
`approval_refused` and names the exact command to ask you to run.

On your yes it rewrites the local tag (annotated with the same message
when the published one was annotated), force-pushes it leased on the
value it read (`tag_moved` when the tag changed in between, and nothing
moves), and verifies the remote tag. On GitHub it re-points the release
(`target_commitish`). GitLab's API cannot change a release's commit, so
on GitLab it says so and you check the release there. One
`release.retagged` ledger row records `from` and `to`. When the tag is
already on that commit, nothing moves.

A retag that stopped after the tag moved is finished by running it again: it
re-points the forge release without asking again.

Like a moved alias, a retagged release is a rewritten tag: clones that
already fetched it refresh with `git fetch --tags --force`.

## `workit release publish --draft <tag>`

Some repositories release in two steps, so that what ships is the build that
was tested: the tag's workflow builds the files and makes a draft GitHub
release, the files are tested, and then the draft is published. Publishing
starts the workflows on `release: published` (for example, an upload to a
package repository).

```bash
workit release publish --draft v1.4.0          # publish the draft, not as Latest
workit release publish --draft v1.4.0 --latest # publish it and mark it Latest
workit release publish --draft v1.4.0 --wait   # then wait for the release: published workflow
```

It needs the `release` grant. It refuses when the trunk's push remote has no
tag `v1.4.0` (`not_tagged`), when the tag is not on the fetched trunk
(`not_on_trunk`), when the forge has no draft release for the tag
(`no_draft_release`), when the release is already published
(`not_a_draft`), and when several drafts name the tag (`ambiguous_draft`).
GitHub's by-tag lookup never returns a draft, so the verb reads the newest
100 releases. It then publishes that draft (Latest only with `--latest`)
and records one `release.draft_published` ledger row. Its next step,
`workit verify-delivery release --tag v1.4.0 --published`, confirms from
the forge that the release is published: the by-tag read must return it,
and a draft does not count.

With `--wait`, it waits for the workflow runs that publishing started (runs
on the `release` event for the tag), then makes the same check as
`verify-delivery --published`: the remote tag and the published release. A failed
run ends the wait with `release_workflow_failed`; when `workit ci logs
--failed` shows a flake or an infra error, `workit ci rerun --run <id>
--reason flake` reruns it. When no run on the `release` event appears within
two minutes, it ends `release_workflow_missing`: the release is published,
but nothing runs on `release: published`. `--timeout` (default 30m) and
`--interval` work as with `release tag --wait`.

GitLab has no draft releases (a release is published when it is created),
so on a GitLab repository the verb refuses `no_draft_releases`.

## `workit release finish` and a base behind its remote

When a local production or merge-back branch (for example `develop`) is strictly
behind its remote, `workit release finish` fast-forwards it and says so. A local
branch that also has commits of its own (diverged) is still refused with
`branch_behind`.

A finish push is refused when somebody pushed to one of those branches after the
finish read them. Run `workit release finish <version>` again: it merges the
remote branch into the local one, which then holds only this release's merges
and what moved, and pushes. The tag stays on the release merge the first run
made, so a commit that landed on production in between is not in that release.
`--dry-run` lists these merges.

A finish merges, tags, pushes and publishes, which can outlast a host's shell
timeout: its first line (on stderr) says to run it in the background, like
the other long verbs.

## `workit changelog apply` and duplicate headings

Two `### Fixed` headings under `[Unreleased]` are left in place: a new entry
goes under the first, and the apply prints a note. `workit changelog apply
--normalize-only` folds the duplicates into one.

## `workit release notes edit <tag> --from-changelog`

Puts the version's changelog section at the top of a published release's
body, between `<!-- workit:changelog <tag> -->` markers, and keeps the rest
of the body. When the markers are already there, it replaces the text between
them; a block between the older `<!-- workit:changelog:start -->` and
`<!-- workit:changelog:end -->` markers is replaced the same way, so the body
keeps one block. A rerun with the same section changes nothing. The section is read at
the tag's commit, else on the fetched trunk, which suits a backfill of older
releases. It needs the `release` grant. It refuses when the section is
missing or the forge has no release for the tag.

## Hosts

Both verbs are `workit release` calls, so `workit setup` covers them. On Claude Code, the `Bash(workit release *)` allow rule covers
them and the auto-mode line names `workit release`. Codex has the
`workit release` prefix rule, and OpenCode's plugin allows Workit verbs. On
Antigravity setup writes no rule: its own prompt decides.
