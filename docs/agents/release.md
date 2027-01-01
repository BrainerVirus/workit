# Release and qualification

Read before anything that touches versions, tags, the release workflow,
release qualification, branch names or commit messages.

## How a release happens

Releases run on a weekly train (#1054): CI's scheduled run on `main`, Monday
06:17 UTC, calls the release workflow (semantic-release) once every gate passed
on that commit, including [an install, upgrade and uninstall on each
system](testing.md#install-on-every-system) and [the compiled program on six
systems](compiled.md#when-ci-proves-it), and releases everything merged since the last tag in one
version (the highest bump wins). A push to `main` runs CI only. An urgent fix
goes out early only when real work is blocked: `gh workflow run ci.yml --ref
main -f reason="<the work it unblocks>"`, which runs the same gates first. A
merge during the train's run makes semantic-release skip (the commit is no
longer the head); dispatch it then.
`packages/workit-core/scripts/analyze-release-scope.ts` picks the bump from
Conventional Commits, and only when a package's published payload changed:
anything under its `packages/<pkg>/` dir or the sources it bundles. A `docs:`
or `chore:` change there still ships as a patch. Root docs, tests and tooling
never release, and only changed packages are published.

Releases are tagged `workit-dev-v<version>` (`tagFormat` in
`release.config.cjs`; the scripts share `TAG_PREFIX` from
`analyze-release-scope.ts`). The packages published as `@brainervirus/workit-*`
up to 14.x, tagged `v<version>`; they moved to `@workit-dev/*` and restarted
at 1.0.0. semantic-release reads only tags that match `tagFormat`, so the old
`v*` tags never seed a version. A 14.x maintenance release of the old scope
comes from its own branch with its own config, never from `main`.

Never edit versions or tags by hand. Because PRs are squash-merged, the PR
title is the commit semantic-release reads. `!` in the PR title (`fix!: …`), or
a `BREAKING CHANGE:` footer that lands in the squash body, makes a major
version, so neither goes in without [the rule below](#when-a-version-is-major).

Release notes have a section for every type that can trigger a release (feat,
fix, perf, revert, refactor, docs, test, build, ci, chore), so a refactor-only
release still lists its commit. `style` and the old `chore(release)`
manifest-sync commits stay out (`presetConfig.types` in `release.config.cjs`).

A release body starts with the release's hand-written `CHANGELOG.md`
entries, between `<!-- workit:changelog workit-dev-v<version> -->` and
`<!-- /workit:changelog -->`, then the PR-title list. A release with no
new entries gets the PR-title list only. `workit changelog release`, run from
this checkout's source (`bun packages/workit-cli/src/main.ts`, never npm),
decides which entries are new. An entry belongs to the first `workit-dev-v*` tag whose
`CHANGELOG.md` already holds it, matched on its first 100 characters with
whitespace collapsed. The release's `generateNotesCmd` prints that block (`--no-write --notes-out -
--notes-format github`), and
its `prepareCmd` moves the entries from `[Unreleased]` into
`## [<version>] - <date>` in the release checkout. A release never writes back
to `main`, so `main` gets the same split, and the manifests their version, from
one PR ([after a release](#after-a-release)). Because entries are matched against the
tags, an unrolled `main` never repeats an entry a release already shipped.
`bun run lint` warns (repo rule `released-changelog`) at each such entry still
under `[Unreleased]` and names the roll command. It
is a warning, never a failure: release notes do not need a rolled `main`, and
a failure would make every open branch carry a conflicting roll after each
release. The rule reads the local `workit-dev-v*` tags and reports nothing in
a checkout without them.

An entry in the wrong place is an error, not a warning (#1398): a forge merges
the changelog without the merge driver, and after a roll it puts a new entry
under the new version with no conflict. Three things stand against it:

- `workit pr merge` compares the forge's merge with the driver's and brings the
  branch up to date first ([guide](../guides/changelog.md#without-the-driver)).
- The `changelog` gate of `fast checks` runs `workit changelog check` on the
  merged result and on each push to `main`. The job fetches one commit per
  release tag for it and fails when it cannot. `bun run lint` runs the same
  check with the tags a laptop has.
- `main` accepts only a PR that is up to date, so GitHub's merge button cannot
  merge a stale one. Its **Update branch** button merges without the driver: the
  wrong entry is then on the branch, and that branch's CI is red. If one still
  reached `main`, the push run there is red, and so is the release train until
  `workit changelog check --fix` is merged.

The roll writes nothing and exits 1 when `[Unreleased]` holds an entry that
its release's section already has (a merge put back what a roll moved), or
when the result would hold any entry or continuation line fewer times than
before (`##`/`###` headings and link definitions aside: a roll merges an
emptied group into the same-named group of a version and rewrites links).
Releases cut before this used `<!-- workit:changelog:start -->` and
`<!-- workit:changelog:end -->`; `workit release notes edit --from-changelog`
and `scripts/backfill-release-notes.ts --changelog` replace such a block, so a
body keeps one. `workit doctor` warns (`changelog_released`) with the count of
shipped entries still under `[Unreleased]`.
If `workit changelog release` fails in a release, semantic-release stops at
generateNotes or prepare, before it creates the tag, the GitHub release or
any npm publish.

GitHub rejects a release body over 125000 characters, so
`scripts/clean-release-notes.cjs` caps it. The first release (no previous
`workit-dev-v*` tag) would list every commit in the repository, so its body
only says it continues `@brainervirus/workit` 14.6.1 and links `CHANGELOG.md`
and the migration guide. Any other body estimated over 100000 characters keeps
the entries that fit and ends with a link to the full compare view. The
changelog block gets at most 24000 more characters and is cut the same way.

The GitHub release (tag, notes) is created before npm publishing, so a
publish failure can no longer leave a tag without a release. Packages are
published in dependency order. Each one goes after every `@workit-dev`
package it installs, and `workit-cli` goes last, so
`npx @workit-dev/cli@latest upgrade` never resolves a CLI whose host
packages are not on the registry yet (v13.0.0 hit `ETARGET` for 1m40s). For
each changed package, `publish-changed-packages.ts` checks a failed
`npm publish` against the registry (`npm view <name>@<version> version`). A
version already there counts as published. Otherwise it retries up to three
times, each in a new process after a 10, 30 and 90 s pause, which covers
transient errors such as sigstore's `TLOG_CREATE_ENTRY_ERROR` (409): v2.29.5
lost codex and claude-code to it twice, 10 s apart. A package that still fails
makes the job fail with a summary after the others are published. Packages
that install it are held back, because their `^X` range could not resolve, and
so is `workit-cli` after any failed package. Rerunning the failed job does not
help: the tag exists, so semantic-release finds nothing to release. The next
release ships every held-back package (see the registry baseline below), so
merging any PR that releases (a `fix:` or `feat:`, or a commit that changes a
package's payload) recovers it.

A finished `npm publish` does not make a package visible: npm answers "Your
package is being processed" and can serve it minutes later. In v1.9.1 the
OpenCode package became visible 7 minutes after its publish and 4 minutes
after the CLI, and an upgrade in that window got the previous OpenCode
package. So before it publishes `workit-cli`, the job polls
`npm view <name>@<version> version` every 15 s for every package it published
in this run, for at most 15 minutes. When the bound runs out it publishes the
CLI anyway, with a `::warning::` that names the packages still missing.

The plugins are on npm some minutes before the CLI, so `workit upgrade` does not
trust each package's own `latest`: its target is the newest version all installed
parts have (`packages/workit-cli/src/upgrade/release.ts`). A version that some
plugin lacks counts as whole one hour after its last publish, because a release
publishes only changed packages; a CLI that lacks it always holds the plugins back.

Releases that went out header-only or without a GitHub release can be repaired
with `bun scripts/backfill-release-notes.ts <from-tag>..<to-tag>`. It
regenerates the notes with the release config and prints what it would change.
Add `--apply` to edit header-only releases and create missing ones (never
marked latest). It needs `gh` authenticated with write access to the repo.

`bun scripts/backfill-release-notes.ts --changelog --dry-run` prints, for
each published `workit-dev-v*` release (or a `<from-tag>..<to-tag>` range),
whether its body would get its `CHANGELOG.md` entries and how its length
changes. With `--apply` it writes the block above the existing PR-title list
with `gh release edit`. It replaces a block that is already there, so a
second run changes nothing. A release with no GitHub release is skipped.

`bun run verify:release-candidate` checks the release candidate (CI runs it).

Adapter bundles inline workit-core (and the CLI/MCP sources) at build time.
`packages/workit-core/scripts/verify-bundle-sources.ts` fails the release when a
bundle inlined a registry copy from `packages/*/node_modules/@workit-dev`
instead of the tagged source; the release job sets
`NPM_CONFIG_WORKSPACES_UPDATE=false` so `npm version` never installs one.

## When a version is major

A major version tells a person "you have to do something" (#1516). Semantic
Versioning asks a project to say what its public API is. Workit's is:

- the documented settings and data that a person writes or keeps;
- `init`, `upgrade`, `doctor`, `check`, `pr`, `ci`, `git`, `release`,
  `handoff`, `catch-up` and `youtrack`;
- the exit codes.

| Version | When |
| --- | --- |
| Major | Only when an upgrade makes a person change something by hand, or loses data. At most a few a year, collected |
| Minor | A new feature, and also the end of a part that is named experimental or that only agents call |
| Patch | A fix, or any other change to a package |

- A pull request that removes a part is titled `feat`, without `!`: that makes the
  minor version of the table, which `chore` or `refactor` would not.
- A removed name answers for the rest of that major version with one line that
  says what to use, and exits 2. Add its row to
  `packages/workit-cli/src/removed-names.ts`.
- An old setting is ignored, with one line in `workit doctor`, never an error.
- Workit stays on 5.x while parts are removed (#1511) and while it is ported to
  Rust (#1254). It never goes back to 0.x: npm and `workit upgrade` compare
  versions, so a lower one would reach nobody.

The commit lint refuses a title with `!` (`subject-exclamation-mark`) and links
here. The PR title check is not a required one, so the owner can still merge a
major that this rule asks for; an agent never does.

## After a release

```bash
bun run after-release            # --dry-run shows what it would change
```

This one command makes a worktree on the fetched `main`, rolls the changelog,
syncs the manifests, the lockfile and the context budget, runs `workit changelog
check`, commits, pushes `chore/after-<version>` and opens the PR. Run it again
when `main` moved on: it makes the branch again from the new `main`. It stops
when that branch has a commit it did not make.

Nobody has to remember it. The release's job summary names it, and until it is
merged each CI run carries a warning with the command. If it is forgotten all
the same, the next `pr create --changelog` or `workit changelog apply` rolls the
changelog, and nothing depends on the manifests.

No workflow opens this PR (`test/artifacts/release-orchestration.test.ts` pins
that a release writes nothing back). A PR made with a workflow's own token gets
its CI only after a person selects **Approve workflows to run**, again after
each update. CI without that needs a GitHub App or a personal token as a
secret, which is the owner's choice.

## Tag rulesets

The hooks refuse a raw push of tags nobody named; the server should refuse them
too, since four test tags once reached the real origin (#1229). Two tag rulesets
are active since 2026-12-23. The owner made them, signed in as an admin of the
repository, with the calls below. An agent never runs these calls (the shell hook
denies a ruleset change), and no way on that Workit prints for this repository may
move or delete a published release tag.

1. No tag outside `workit-dev-v*` can be created or moved. Nobody bypasses it,
   because agents push with the owner's own login. The release job is not
   affected: its tags are excluded, so it needs no bypass either.

   ```bash
   gh api -X POST repos/BrainerVirus/workit/rulesets --input - <<'JSON'
   {
     "name": "Only release tags",
     "target": "tag",
     "enforcement": "active",
     "bypass_actors": [],
     "conditions": {
       "ref_name": { "include": ["~ALL"], "exclude": ["refs/tags/workit-dev-v*"] }
     },
     "rules": [{ "type": "creation" }, { "type": "update" }]
   }
   JSON
   ```

2. A release tag, once made, never moves and is never deleted. Creating one
   stays allowed. This holds for a wrong one too: a mistaken `workit-dev-v*`
   tag cannot be deleted, by anyone, until the owner disables this ruleset.

   ```bash
   gh api -X POST repos/BrainerVirus/workit/rulesets --input - <<'JSON'
   {
     "name": "Release tags never move",
     "target": "tag",
     "enforcement": "active",
     "bypass_actors": [],
     "conditions": {
       "ref_name": { "include": ["refs/tags/workit-dev-v*", "refs/tags/v*"], "exclude": [] }
     },
     "rules": [{ "type": "update" }, { "type": "deletion" }]
   }
   JSON
   ```

`gh api repos/BrainerVirus/workit/rulesets` lists them. A stray tag
outside both patterns can still be deleted. A 14.x maintenance release (`v*`) needs `refs/tags/v14.*` added to
the first ruleset's `exclude` before it runs.

## npm trusted publishing

Releases publish with npm trusted publishing: npm authenticates
`npm publish` through the release job's GitHub Actions OIDC token, so no npm
token exists in the repo or the workflow, and provenance is attached
automatically. The release job installs npm 11.21.3 (Node 24.22.3 bundles
11.19.1; OIDC needs 11.5.1 and `npm dist-tag` over OIDC needs 11.21.0) and
prints `npm --version` before releasing. Both the `release` job in `ci.yml`
and the reusable `release.yml` grant `id-token: write`, and `setup-node` gets
no `registry-url`, whose `_authToken` line would stand in for OIDC.

npmjs.com matches the calling workflow, `ci.yml`, not `release.yml`. Every
package needs this trusted publisher (package page, Settings, Trusted
Publisher, GitHub Actions):

| Field                | Value                |
| -------------------- | -------------------- |
| Organization or user | `BrainerVirus`       |
| Repository           | `workit`             |
| Workflow filename    | `ci.yml`             |
| Environment name     | (empty)              |
| Allowed actions      | publish and dist-tag |

Add it to each of the thirteen packages (the seven workspace packages plus the
six optional native platform packages):

- `@workit-dev/core`
- `@workit-dev/mcp`
- `@workit-dev/cli`
- `@workit-dev/opencode`
- `@workit-dev/codex`
- `@workit-dev/claude-code`
- `@workit-dev/antigravity`
- `@workit-dev/native-linux-x64`
- `@workit-dev/native-linux-arm64`
- `@workit-dev/native-darwin-arm64`
- `@workit-dev/native-darwin-x64`
- `@workit-dev/native-win32-x64`
- `@workit-dev/native-win32-arm64`

Then set each package's Publishing access to require 2FA and disallow
tokens, and delete the `NPMJS` repository secret and its npm token. npm also
checks that `repository.url` in each `package.json` names this repo:
`git+https://github.com/BrainerVirus/workit.git`, with `directory` set to
`packages/<pkg>` for the workspace packages (`test/artifacts/release-orchestration.test.ts`
pins it) and `crates/workit-native` for the six `@workit-dev/native-*`
packages (`crates/workit-native/scripts/pack-native-package.mjs`).

Trusted publishing cannot create a package. A new `@workit-dev` name must be
published once by hand (`npm publish --access public` from its tag, logged in
with 2FA) before its trusted publisher can be added.

### Native binaries and OpenCode Wasm in releases

Before `release`, `.github/workflows/release.yml` runs a read-only `native`
matrix job (zero OIDC permissions) that builds all six `workit-native`
targets (static musl Linux binaries via `musl-gcc`, macOS arm64/x64, Windows
x64/arm64) plus `wk_wasm.wasm` (`wasm32-unknown-unknown --release`) and uploads
seven artifacts (`native-<target>` and `native-wk-wasm`). The `release` job
downloads them into `.native-release/` and sets `WORKIT_NATIVE_RELEASE_DIR` and
`WORKIT_WASM_SOURCE` for the build, candidate verification, and publish steps:

- `packages/workit-opencode/scripts/build.ts` copies `WORKIT_WASM_SOURCE`
  (failing loudly if missing) into `assets/wk_wasm.wasm` inside `@workit-dev/opencode`.
- `packages/workit-core/scripts/rewrite-workspace-deps.ts` stamps exact semver
  `optionalDependencies` for all six `@workit-dev/native-<target>` packages onto
  `packages/workit-cli/package.json` in the release checkout only, keeping
  `main` clean so `bun install --frozen-lockfile` works before or between
  native releases.
- `packages/workit-core/scripts/publish-changed-packages.ts` validates all six
  binaries exist, stages each `@workit-dev/native-<target>@<version>` package
  with `crates/workit-native/scripts/pack-native-package.mjs`, and publishes
  all six before `@workit-dev/cli` (reusing the same retry, `onRegistry`
  recovery, provenance, and visibility-wait path).

With a system in `PROGRAM_TARGETS` ([compiled.md](compiled.md#turning-a-system-on)) the same holds for its
`@workit-dev/program-<target>` package: a job of its own builds it, and it goes out after Rust's packages and
before all others. One that fails holds the CLI back, as every package before it does.

### What each release publishes

`publish-changed-packages.ts` diffs each package from the release the
registry serves for it, not from the previous tag: `npm view <name> version`,
then the `workit-dev-v<that version>` tag. A package ships when its payload
changed since that tag, and also when the registry has no version of it, only
the `0.0.1` placeholder that reserved the name, or a version with no local
tag. So a release whose publish failed part-way (v14.5.0 to v14.5.4 failed on
a rejected token) ships the missed packages next time. Never delete or move
those tags.

The first release (no previous `workit-dev-v*` tag: semantic-release renders
`${lastRelease.gitTag}` empty) ships every package. `PUBLISH_ALL=1` or
`--all` ships every package in any release, and `PUBLISH_DRY_RUN=1` runs the
selection without publishing:

```bash
PUBLISH_DRY_RUN=1 bun packages/workit-core/scripts/publish-changed-packages.ts ""
```

## Where the version lives

A release never writes back to `main`, so it adds no commit there and open PRs
do not go `BEHIND` (strict branch protection would make each one rebase and
rerun CI). The release job sets the version in its own checkout and does not
commit it:

1. semantic-release reads the previous release from the `workit-dev-v*` tags,
   not from any manifest, and picks `X`.
2. One `@semantic-release/npm` bumper per package writes `X` into each
   `packages/*/package.json`. They never publish.
3. The prepare step (`rewrite-workspace-deps.ts`) writes `X` into the Codex
   and Claude Code `plugin.json` files and turns every internal
   `workspace:*` range into `^X`, then rebuilds the bundles with `X` in them.
4. semantic-release tags `workit-dev-vX` on the merge commit and creates the GitHub
   release.
5. `publish-changed-packages.ts` checks that every package.json, plugin.json
   and internal range says the version of the `workit-dev-v*` tag on HEAD. If any of
   them differs, it stops before publishing anything.

The committed manifests on `main` keep the version of the last sync. Nothing
compares them to a tag. They only have to agree with each other
(`test/artifacts/manifests.test.ts`). `bun run after-release` brings them up to
date with the roll. Nothing requires it.

## Qualification

Live release qualification (`docs/qualification/qualification.md`) needs
explicit authorization: never run `scripts/run-v1-evaluation.ts` or fabricate
batch results without it.

Before a release, the weak-model bench runs on free OpenCode models (and
optionally Claude Code) with the first-try gate ([eval.md](eval.md#first-try)):

```bash
bun scripts/eval/run.ts --host opencode --tier full --gate first-try --budget-runs 400
# Optional Claude subscription check:
bun scripts/eval/run.ts --model claude-haiku-5-5 --tier full --gate first-try --budget-runs 400
```

Every case tagged `firstTry` must pass 5 of 5 runs on each leg it applies to;
every other case must not drop against the committed `summary.json`. Commit
`evals/results/` with the release PR. A leg that ends `void (auth)` was not
measured: re-login and rerun it.

### Weekly verdict audit

On every Monday release train (and manual dispatch on `main`), `.github/workflows/ci.yml`
runs a separate, non-blocking, read-only `verdict-audit` job (`continue-on-error: true`,
not in `release.needs`). Because a CI runner has no local ledger, it reads GitHub
`workit/verdict` commit statuses (attestation, not ledger proof) and writes the
coverage summary and any gaps to the job summary.

For the authoritative audit from the local ledger, run from this checkout once a week
and before a release:

```bash
workit stats --audit            # the last 7 days; --since/--until for another window
```

It prints the share of the PRs merged in the window that carry a non-author
verdict the gate accepted at the merged head (fresh on that head, or carried
to it by the gate), and every miss by class
([stats spec](../specs/stats.md#workit-stats---audit)). Read each miss: an
`outside_workit`, `no_verdict`, `self_only` or `head_mismatch` PR that the
user did not merge on purpose is a hole in the merge gate, so file an issue
for it. A line that says the denominator is unknown means the forge could not
be read: fix the login and run it again.

## Branches and commits

Branch prefixes: `feature/`, `bugfix/`, `chore/`, `docs/`, `ci/`. Commit
messages are linted by commitlint once you run `bun run hooks:install`; CI
lints the PR title (`.github/workflows/pr-title.yml`).
