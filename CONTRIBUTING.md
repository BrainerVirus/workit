# Contributing to Workit

Thanks for helping. Workit is a Bun monorepo: you need the Bun version in
`package.json` (`packageManager`) and no Node. The published packages run on
Node.js 24+, which CI proves. The full development contract is [AGENTS.md](AGENTS.md) (commands
and workflow), the topic files it points to in [`docs/agents/`](docs/agents/)
(testing, hosts, release) and [CODING_STANDARDS.md](CODING_STANDARDS.md);
this page is the short version.

## Set up

```bash
git clone https://github.com/BrainerVirus/workit.git
cd workit
bun install --frozen-lockfile
bun run hooks:install   # optional: format/lint check on commit, commitlint on commit-msg
```

The pre-commit hook checks, it does not rewrite: an unformatted staged file
fails the commit and names the fix (`workit check --name fix -- bun run
format`, then `workit git add -- <paths>` and the same commit); without
Workit, run `bun run format`, `git add`, and commit again.
Re-run `bun run hooks:install` after pulling a change to `lefthook.yml` or if
a worktree's hook points at a removed checkout (one `.git/hooks` serves every
worktree of the clone). It needs `bun install` in the worktree you commit
from: the hook runs that worktree's pinned commitlint; format and lint are Bun's own.

To try your changes in a host, pin it to your checkout (see the
[Claude Code](docs/guides/claude-code.md) and [hosts](docs/guides/hosts.md)
guides). While a host has the checkout loaded, do not run root `bun run build`
or `bun run check` in it; use a separate worktree.

## Make a change

1. Branch from `origin/main` in its own worktree, as
   [AGENTS.md](AGENTS.md#workflow) shows (`workit fanout worktree create`
   picks the right root on every OS).
2. Keep the change small and focused. For larger work, open an issue first;
   a short spec or plan under `docs/` helps when the change spans several PRs.
3. Write tests for behavior (Given/When/Then is a good shape) and update the
   README or the relevant guide when user-facing behavior changes. Add a line
   for a user-visible change under `## [Unreleased]` in `CHANGELOG.md`; a
   release puts those entries at the top of its GitHub notes
   ([release](docs/agents/release.md#how-a-release-happens)). Run
   `workit changelog driver install` once per clone so a rebase or merge keeps
   both sides' entries (`bun run hooks:install` does not register it).
4. Verify:

   ```bash
   bun run lint && bun run format:check && bun run typecheck
   bun run test              # unit tier
   bun run test:packaging    # if you touched packaging, install or doctor code
   ```

   If you use Workit while developing, `workit check <name>` records the run
   as evidence you can cite in the PR.

## Commits and pull requests

- [Conventional Commits](https://www.conventionalcommits.org/): `feat`,
  `fix`, `docs`, `chore`, `refactor`, `test`, `ci`, with an optional scope
  (`feat(cli): …`). No `!` and no `BREAKING CHANGE:`
  footer without [the version rule](docs/agents/release.md#when-a-version-is-major).
- PRs are squash-merged and **the PR title becomes the commit subject**, which
  drives the release version. Keep it a valid conventional commit.
- Fill in the PR template: what was wrong and what happens now, **Proof** (what
  you did and saw), **Not tried**, and **Risk** only when there is one.
- CI (lint, format, knip, typecheck, react-doctor, actionlint, zizmor, both
  test tiers on Linux; core and artifacts on macOS and Windows) must be green. A different person or session
  than the author reviews.

Releases are automatic: semantic-release publishes from `main` when product
paths changed.

## Reporting bugs and security issues

Use the [issue forms](https://github.com/BrainerVirus/workit/issues/new/choose)
and include `workit doctor --json` output. Report a security vulnerability
privately, never in a public issue: see [SECURITY.md](SECURITY.md).
