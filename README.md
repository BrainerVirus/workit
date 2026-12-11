# Workit

[![CI](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml/badge.svg)](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@workit-dev/cli.svg?label=workit-cli)](https://www.npmjs.com/package/@workit-dev/cli)
[![license: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="Workit: workflow rails for coding agents, and a ledger of what really happened. A check that exited 0, a verdict by another session and a merge, stamped Verified." src="docs/assets/banner.svg" width="880">
</picture>

**Workflow rails for coding agents.** The agent decides *what* to do; the
`workit` CLI does the *how* (branch, commit, push, PR, CI, stack, merge) and
writes down what it saw, so a claim is never the proof. You stay in the loop
for product calls, not for checking whether the tests really ran or the push
really landed.

One shared core ships as native integrations for **Claude Code, OpenCode
and Codex CLI/desktop**, plus a standalone CLI.

**See it first:** [how Workit works](https://brainervirus.github.io/workit/),
an illustrated tour in seven stops ([source](docs/how-it-works.html)).

## How it works

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-it-works-dark.svg"><img alt="Your agent runs in Claude Code, OpenCode or Codex; every host feeds the same workit CLI and its ledger. A raw push to main is refused, a check is recorded with exit 0, a verdict from another session is stamped Verified, and the pull request merges on the forge, where main is protected and checks are required." src="docs/assets/how-it-works.svg" width="880"></picture></p>

Your agent still decides what to do. Host hooks steer it toward Workit's verbs
and deny a short list of real mistakes; the CLI refuses at the point of effect
and writes down what it saw. The rules are the same on every host, so switching
hosts mid-task does not change what counts as done.

## Get started

You need Node.js 24 or newer. The wizard finds your coding agents, installs
Workit into the ones you pick and writes your config:

```bash
npx @workit-dev/cli init   # pick your hosts
workit doctor              # one row per check, each naming its fix
workit setup               # optional: let agents run the delivery verbs without a prompt
```

`workit setup` shows the exact change and asks once; run it in your own
terminal, not from an agent.

| Host | What it gets | Guide |
| --- | --- | --- |
| Claude Code | a plugin: hooks, skills, and verifier, reviewer and babysitter agents | [Claude Code](docs/guides/claude-code.md) |
| OpenCode (2.0.18+) | a plugin: hooks, `workit_*` tools, skills and approvals in its own prompt | [Hosts](docs/guides/hosts.md) |
| Codex CLI and desktop | a plugin with the skills, plus the CLI and `AGENTS.md` | [Hosts](docs/guides/hosts.md) |
| No host | the `workit` CLI alone; every verb works without one | [Install](docs/guides/install.md) |

Every host updates with `workit upgrade` and comes out with `workit uninstall`.
Installing a single host by hand, upgrading and the breaking changes between
majors are in the [quickstart in depth](docs/guides/quickstart.md).

## A day with Workit

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/daily-workflow-dark.svg"><img alt="A day with Workit: shape with you and the agent; implement by the agent in its own worktree, each workit check recorded; review by another session, which records a verdict; ship by workit as your grant allows." src="docs/assets/daily-workflow.svg" width="880"></picture></p>

You talk to your agent as usual; the skills load when the work fits, or by name
(`/workit:shape` in Claude Code, `/wk-shape` in OpenCode, `$workit-shape` in
Codex). Shaping settles what to build. The agent implements in small steps and
proves each one with `workit check`. A session that did not write the code
reviews it and records the verdict. Then `workit pr create`, `workit ci wait`
and `workit pr merge` take it the rest of the way, as far as your grant allows.
Independent slices can run in parallel, one worktree each
([fanout](docs/guides/delivery.md#parallel-slices-fanout)).

## Core ideas

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/core-ideas-dark.svg"><img alt="Core ideas: one branch, one task; observed, not claimed, as workit check records the real run; the author is not the verifier; you set the ceiling with grants; review in proportion, from no verdict for docs to an independent one for risky paths." src="docs/assets/core-ideas.svg" width="880"></picture></p>

Each idea in depth, with the commands that keep it, is in
[core concepts](docs/guides/concepts.md); the delivery loop step by step is in
[delivery and stacks](docs/guides/delivery.md).

## Skills

Skills load automatically when the task fits, or explicitly: `/wk-<name>`
(OpenCode), `/workit:<name>` (Claude Code), `$workit-<name>`
(Codex).

| Skill | Use it to |
| --- | --- |
| `shape` | Brainstorm, grill open choices, challenge premises, slice into PRs, propose a spec/ADR when it pays |
| `implement` | Build a change in small verified steps and hand verification to a non-author |
| `review` | Review a diff/branch/PR (intent, standards, test quality, blast radius) as a non-author verdict |
| `debug` | Find the root cause from a deterministic repro before patching |
| `ship` | Open or stack PRs, fix red CI, answer threads, land verified PRs when granted |
| `continue` | Checkpoint, hand off, and resume across sessions by re-verifying inherited claims |
| `bdd` | Turn requirements into Given/When/Then and work test-first in RED/GREEN slices |
| `test-audit` | Find tautological or low-value tests and replace them with ones that catch breaks |
| `deslop` | Remove dead code, restating comments and filler before a PR, behavior unchanged; depth follows the review lane |
| `fanout` | Run independent slices in parallel worktrees with per-slice verifiers |
| `verify-app` | Generate the project's own `verify-<app>` skill that drives the real app |
| `retro` | User-invoked: find repeated friction in recent sessions and propose cited fixes ranked by enforcer strength; never applies them |
| `architecture` | User-invoked: rank cited deepening opportunities from churn and ledger friction, grill the chosen one into slices; also restructures AGENTS.md in reviewable passes and sweeps tests; never refactors without approval |

## Read on

- **Start:** [quickstart in depth](docs/guides/quickstart.md),
  [install](docs/guides/install.md), [Claude Code](docs/guides/claude-code.md),
  [other hosts](docs/guides/hosts.md), [troubleshooting](docs/guides/troubleshooting.md)
- **Every day:** [core concepts](docs/guides/concepts.md),
  [verification](docs/guides/verification.md), [checks](docs/guides/checks.md),
  [review depth](docs/guides/review.md), [delivery and stacks](docs/guides/delivery.md),
  [changelog](docs/guides/changelog.md), [tag-driven releases](docs/guides/release.md),
  [background processes](docs/guides/processes.md), [cleanup](docs/guides/cleanup.md),
  [YouTrack](docs/guides/youtrack.md), [reporting friction](docs/guides/feedback.md)
- **Reference:** [CLI reference](docs/guides/cli.md),
  [configuration](docs/guides/configuration.md), [grants](docs/guides/grants.md),
  [approvals](docs/guides/approvals.md), [migration](docs/guides/migration.md)
- **Design:** [threat model](docs/specs/threat-model.md),
  [design record](docs/workit-next/spec.md),
  [release qualification](docs/qualification/qualification.md),
  [history](docs/archive/README.md), [changelog](CHANGELOG.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Conventions for agents and maintainers
working on this repository live in [AGENTS.md](AGENTS.md),
[`docs/agents/`](docs/agents/) and [CODING_STANDARDS.md](CODING_STANDARDS.md).

## License

[MIT](LICENSE)
