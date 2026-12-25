# Changelog

Workit keeps `## [Unreleased]` mergeable (the merge driver below) and moves its entries into
releases ([releasing the entries](#releasing-the-entries)).

## Merge driver

Two branches that each add an entry under `## [Unreleased]` conflict in git, because both
edit the same lines. Workit ships a git merge driver that keeps both sides' entries.

### Install

```bash
workit changelog driver install
```

This registers `merge.workit-changelog.driver` (`workit changelog merge %O %A %B`, falling back to
`git merge-file` with normal conflict markers when `workit` cannot run) in the
repo's local git config and adds `<path> merge=workit-changelog` to `.gitattributes` for each
configured changelog path (`changelogPath`, default `CHANGELOG.md`). Commit `.gitattributes` so
every clone gets the attribute; each clone runs the install once for the git config. Running it
again changes nothing.

### What the driver does

- Under `## [Unreleased]`, each `###` heading appears once. Entries keep ours first, then
  theirs; an identical entry on both sides appears once. An entry is its whole text, so two
  "Updated dependencies:" with other lines below are two entries.
- An entry one side removed from the base stays removed, also when that side removed its whole
  `###` group.
- An entry that either side moved into a `## [X.Y.Z]` section since the branches split is
  never put back under `## [Unreleased]`, so rebasing a changelog roll onto a branch that still
  lists the rolled entries keeps one copy, in its release. Releases older than the merge base
  do not count: a new entry that repeats an old one ("Dependencies bumped.") is kept. When
  entries are left out, the driver prints one line to stderr, such as
  `workit: changelog merge left 2 Unreleased entries out, already in [1.2.0]`.
- Other text under `## [Unreleased]` (above the first group, link definitions, the later lines of an
  entry) follows the same rule: what one side changed or moved into a release,
  and the other left alone, is changed or moved. The text above the entries goes by paragraph, so
  a release's introduction can move while the next one is written beside it. When both sides
  changed the same text, the driver leaves conflict markers around both and exits 1.
- Anything outside `## [Unreleased]` merges with git's normal three-way rules. When both sides
  edit the same released text, the driver exits 1 and leaves git's conflict markers, so
  nothing is lost silently.

Before a result is used, its lines are counted against the three versions, without looking at
entries or groups, and every released section has to be as the side that changed it has it, to the
byte. If a line would be lost or repeated, the driver's result is thrown away: the file
gets git's own merge, and the driver exits 1 and names the line and each entry that git would put
under a release. That is a [stop](#when-a-changelog-stops-a-merge).

Workit merges a changelog only when it reads all three versions for certain. Otherwise the result is
git's own, as without Workit, and nothing stops for it or is named as misplaced:

- It needs one `## [Unreleased]` or `## Unreleased`, above every release.
- It reads `## [1.0.0]`, `## 1.0.0`, `## v1.0.0`, `## Version 1.0.0` and `## Release 1.0.0`, with
  anything after them (a date, a link), and headings without a number such as `## Older releases`.
- Under `[Unreleased]` it reads free text, then `###` groups, each once and without a digit in its
  heading, that hold only entries with their indented lines, then link definitions. Comments may
  stand anywhere, and entries need no group when no text stands above them. Text with a number in it
  has to be a sentence: `1.0.0` by itself may be a release.
- With anything else it leaves the file to git: another release heading (`## 2026-01-01`,
  `# 1.0.0`, `### Version 1.0.0`, `**1.0.0**`), a `####` label, text or a table in a group, a
  heading twice, or a file that is not UTF-8. There a new entry can land in a release that a roll
  made, as with git alone.

`workit` must be on the `PATH` of the process that runs git.

### Without the driver

`workit git rebase`, `workit git merge` and `workit stack sync` apply the same merge themselves to
each configured changelog that both sides changed, so they need neither the installed driver nor
`workit` on the `PATH`. That holds also where git sees no conflict: after a roll, git alone puts an
entry written meanwhile under the version the roll made. Any other conflict stops them as before
(a rebase is aborted, leaves the branch where it was and names `workit git merge <base>`).

`workit pr merge` on a PR that conflicts with its base only in the changelog rebases it the same
way, pushes it with `--force-with-lease` and stops, printing `workit ci wait` and the same merge as
the next commands; any other conflict is refused with the `workit git merge <base>` that settles it.

A forge never runs the driver, so before it merges, `pr merge` also works out what the forge would
make of a changelog that both sides changed (`git merge-tree` without attributes). When an entry
would stand under another version or group than the driver puts it, `pr merge` takes the same way
as for a conflict and says so in one line (`rebased_pushed`, or `changelog_misplaced` when it may
not rebase the branch itself). This needs no tags and no setting. A PR that does not touch a
changelog costs a few local git reads, and one that alone touches it no fetch while the base tip is
here. When the base cannot be fetched to compare, it refuses with `changelog_unchecked`.

### When a changelog stops a merge

Do what the stop prints; no step needs an editor or a terminal:

```bash
workit git merge origin/main      # `workit git rebase` aborted and `pr merge` refused: both name this
workit changelog check --fix      # mends the changelog and stages it
workit git merge --continue       # checks it, and commits the merge
```

- While a merge or a rebase is stopped, `workit changelog check` compares a changelog that both sides
  changed with those two sides, not with the release tags. `--fix` keeps each release as the side that
  made it has it, and puts everything new under `## [Unreleased]`, a new wording of an entry that was
  released meanwhile included. To correct the released entry itself, do it in a commit after the merge.
- `workit git merge --continue` refuses while an entry stands in a release in which neither side has
  it, while something a side has is missing, or while an entry is there more often than on either
  side. It names the entry and the command. A changelog you mended by hand goes through when it is
  right. Where both sides rewrote the same text, conflict markers stay for you to choose: keep one
  side's words or write new ones.
- `workit stack sync` stops with its rebase in progress. After `workit changelog check --fix --cwd
  <worktree>`, as printed, run `workit stack sync` again: it goes on with the rebase, and refuses
  while the changelog is not right, also when you ended the rebase with plain git.

A changelog that only one side changed, or that merged without a stop, is not checked again.

`workit fanout check` never reports a configured changelog path as out of a slice's scope: the
lead writes that entry on each slice branch.

## Adding an entry

`workit changelog apply --entries '{"Fixed": ["…"]}'` adds bullets under `## [Unreleased]`
(`--entries -` reads the JSON from stdin, a pipe included). When `pr create` refuses with
`changelog_required`, rerun it with `--changelog "<Section>: <entry>"` instead (repeat the flag for
more entries; an unknown section in one of them stops the command before anything is written). It
adds each entry the branch does not hold yet, commits them with a conventional subject commitlint accepts, pushes and opens the PR in one call
([changelog gate](delivery.md#changelog-gate)).

Before it adds an entry, `apply` (and so `pr create --changelog`) runs the same roll as
`workit changelog roll` with the same tag prefix: `[Unreleased]` entries a release tag already
holds move into that release's section, in the same write and the same commit, so a repo whose
release never commits back to the trunk catches up with every PR that adds an entry. The output
counts them (`moved 2 shipped entries from [Unreleased] into [1.4.0]`), and `--json` returns them
as `data.rolled`. This is always on; there is no setting for it. Without release tags, in a
shallow clone or outside a git repo nothing moves and nothing is printed. When the roll would
double or drop text (see below), `apply` still adds the entry, moves nothing and prints a warning
that names the problem and `workit changelog roll` as the fix; it never blocks the PR.

## Releasing the entries

Entries written under `## [Unreleased]` stay there until something moves them. Two local verbs do
it; they read only the file and the repo's tags (`git for-each-ref`, `git show`), so they need no
forge, no grant and no Workit setup, and run headless in any CI.

```bash
workit changelog roll [--path CHANGELOG.md] [--tag-prefix v] [--preview]
workit changelog release 1.4.0 [--date 2026-11-25] [--notes-out notes.md] [--notes-format github] [--no-write]
```

- `roll` moves each `[Unreleased]` entry into the section of the first release tag whose
  changelog already holds it, dated by that tag (`## [1.3.0] - <tag date>`), and leaves the
  entries no tag holds. Text above the entries counts by paragraph. The result depends only on the tags, so it can run on any branch at any
  time, and a second run changes nothing. A clone without release tags has nothing to roll.
  `--preview` writes nothing (`--json` adds the would-be file as `data.after`).
- `release <x.y.z>` rolls, then moves the rest into `## [x.y.z] - <date>` (`--date`, default
  today in UTC) and fixes the compare links when the file has them. `--notes-out <file>` writes
  that version's entries as Markdown (`### Fixed` and its bullets) for the forge release body;
  `--notes-out -` prints them on stdout and everything else on stderr. `--notes-format github`
  puts them between `<!-- workit:changelog <tag> -->` and `<!-- /workit:changelog -->` and cuts
  them at 24,000 characters with a link to the compare view, for a GitHub release body that
  other generated notes follow; `workit release notes edit --from-changelog` later replaces that
  block in place. `--no-write` leaves the changelog as it is and still writes the notes.
- An empty `[Unreleased]` releases nothing: exit 0, the file untouched, no empty `[x.y.z]`
  heading, empty notes. A changelog with no `[Unreleased]` section says the section is missing,
  also with exit 0 and nothing written. A rerun of the same release (a retried CI job) changes nothing and
  writes the same notes, read back from the existing `[x.y.z]` section.
- Tags are `<prefix><x.y.z>`; the prefix is `--tag-prefix`, else the workspace's release tag
  prefix (`releaseTagPrefix`, or git-flow's `gitflow.prefix.versiontag`). With neither set, it
  is inferred from the repo's tags: of the tag families that hold the changelog's newest version
  heading, the one holding the most of its version headings wins (a repo with old `v14.x` tags
  and `app-v2.x` tags whose headings are 2.x gets `app-v`), else `v`. `workit doctor` uses the
  same prefix. `--path` names another changelog, such as one package's in a monorepo, relative
  to the current directory.
- Nothing is written, exit 1, when the result would double or drop text: an `[Unreleased]`
  entry its release's section already holds (a merge that put back what a roll moved) is named
  by its line (`CHANGELOG.md:12 is already under [1.3.0]`); delete it from `[Unreleased]` and
  rerun. A bad version or date exits 2.

### Checking the releases

```bash
workit changelog check [--fix] [--path CHANGELOG.md] [--tag-prefix v]
```

`check` exits 1 when the changelog no longer says what a release shipped, and names each entry,
where it belongs and what mends it:

- An entry under `## [x.y.z]` that the changelog at that release's tag does not have under any
  heading, or that an older release shipped.
- An entry the release shipped that is no longer in the file.
- Text under `[Unreleased]` that a release has word for word. Delete it there, or, when it is new,
  say it in other words: a roll would refuse it too.
- A version newer than the oldest release tag that has no tag, or whose tag has no changelog. It
  never passes unchecked: without tags, or with a release heading it cannot read (`## [1.0.0]` and
  `## 1.0.0` are read here; `## Version 1.0.0` only by the merge), it fails and says so.

A corrected entry passes: in one group, as many unknown entries as shipped ones that are gone. What
follows an entry's first 100 characters is not compared, and an entry may move to another group or
back to `[Unreleased]`. Anything else that is meant (an entry split in two, a later introduction, a
deleted entry) needs one line under the release's heading, with the number of entries the tag does
not know and of those that are gone:

```markdown
## [1.2.0] - 2026-02-01

<!-- corrected 1.2.0: 2 new, 1 gone -->
```

It accepts just that difference: an entry that lands there later changes the count, and is found.
`check` names each release it accepted that way.

`--fix` moves an entry only when it is sure: a bullet that is new to the release, or an older
release's, while everything else in that release is as it was shipped. It names the rest.

In CI, run it on the merged result (what a `pull_request` run of GitHub Actions checks out) and on
the trunk. One commit per tag is enough:

```bash
git fetch --no-tags --depth=1 origin '+refs/tags/v*:refs/tags/v*'
npx -y @workit-dev/cli changelog check --tag-prefix v
```

A flow that writes the version's section before it makes the tag (a release PR) fails the check
until the tag exists; run it on the other PRs only.

The file is replaced through a temporary file and a rename, keeping its mode and CRLF line
endings. `workit doctor` warns (`changelog_released`) when `[Unreleased]` holds entries a release
tag already shipped, with their count and the oldest release, and names `workit changelog roll`;
it says nothing without release tags, in a shallow clone or without a changelog.

CI clones are often shallow and tagless: fetch the tags first (`fetch-depth: 0` on
`actions/checkout`, `GIT_DEPTH: 0` on GitLab, or `git fetch --tags`), or `release` moves every
entry into the new version, ones an older release shipped included. Pipeline setups for
semantic-release, release-please and GoReleaser are in
[delivery](delivery.md#changelog-in-automatic-releases).
