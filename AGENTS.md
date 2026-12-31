# Agent contract (workit repository)

How to work **on** Workit, a Bun monorepo: one workflow core plus host adapters and a CLI.
It does not reach installed projects; see [docs/agents/agent-rules.md](docs/agents/agent-rules.md).

## Commands

```bash
bun run check   # build + lint + format:check + both test tiers + typecheck
bun run lint; bun run format:check; bun run typecheck; bun run test  # one gate each
bun test <path> # one file; `bun run format` (`bun fmt`, never prettier) fixes formatting (not Markdown)
```

`bun run lint` also runs the repo rules (`scripts/repo-rules/`): a new hit fails naming its fix; after
fixing a baselined one, `bun run lint:rules --write` shrinks the baseline.

Development needs the Bun of `packageManager` and no Node: tests start the shipped code on Node 24+
when PATH has one, else on Bun, and say which; CI proves it on Node ([testing.md](docs/agents/testing.md#node-or-bun)).
Never run root `build` or `check` in a checkout a live host has loaded; see
[testing.md](docs/agents/testing.md#local-pins). Hosts run the released npm packages; to prove a change in a real
host, point it at a worktree only for the test and switch back ([real-host tests](docs/agents/testing.md#real-host-tests)).

## Workflow

- One worktree per change, never on `main` and never next to the checkout: `git worktree add -b feature/<slug> ~/.local/state/workit/worktrees/workit/<slug> origin/main` (`workit fanout worktree create` uses the same root); `workit gc --worktrees --apply` removes merged ones, old `~/.cache/workit-wt` ones included.
- The squash-merged PR title is the release note and its bump counts toward the weekly release train: a Conventional Commit (CI lints it).
- Check `gh api user --jq .login` before a GitHub remote mutation; `gh auth status` can disagree.
- Host tiers: Claude Code and OpenCode get a feature through their native mechanism; Codex gets skills, the CLI and AGENTS.md, with each limit recorded in [hosts.md](docs/agents/hosts.md#host-parity).
- Report verification through `workit check <name>`; a non-author session reviews. User-facing behavior updates the README or guide in the same PR.
- Intake: a request or decision of the user's is work by itself; never close or drop it for lack of a real-work failure. That rule covers only follow-ups and findings agents, reviewers and verifiers raise ([threat model](docs/specs/threat-model.md)).
- A spawned worker follows the worker orders that open its `workit fanout brief` ([`worker-orders.ts`](packages/workit-core/src/worker-orders.ts)).

## Read before

- Writing or reviewing code: [CODING_STANDARDS.md](CODING_STANDARDS.md).
- Packaging, acceptance or CI-only suites: [docs/agents/testing.md](docs/agents/testing.md).
- The program that `bun compile` makes: [docs/agents/compiled.md](docs/agents/compiled.md).
- Weak-model parity, the local eval bench and its cases: [docs/agents/eval.md](docs/agents/eval.md).
- Adapters, hooks, setup, grants, tool schemas, YouTrack: [docs/agents/hosts.md](docs/agents/hosts.md).
- Adding or reviewing a hook deny or a guard: [docs/specs/threat-model.md](docs/specs/threat-model.md).
- Files Workit keeps outside a repo (config, state, data, cache dirs): [docs/agents/file-locations.md](docs/agents/file-locations.md).
- Skills, the bootstrap, rules for installed projects: [docs/agents/agent-rules.md](docs/agents/agent-rules.md).
- Versions, release, qualification, branch prefixes: [docs/agents/release.md](docs/agents/release.md).
