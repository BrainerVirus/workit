# Workit

[![CI](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml/badge.svg)](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@workit-dev/cli.svg?label=workit-cli)](https://www.npmjs.com/package/@workit-dev/cli)
[![license: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="Workit: let a coding agent work for hours, and know what it really did. A check that exited 0, a verdict by another session and a merge, stamped Verified." src="docs/assets/banner.svg" width="880">
</picture>

Let a coding agent work for hours, and know what it really did. For **Claude
Code, OpenCode, Codex and Antigravity**, in the terminal and on the desktop.

- **You can leave.** What only you can decide waits, with the agent's
  recommendation. When you are back, one look shows what needs you, what goes
  on now and what is new.
- **"Done" means done.** The `workit` CLI runs the checks, the push and the
  merge, and writes down what it saw. A session that did not write the code
  reviews it.
- **You set the limit.** Push, open a PR, merge: each workspace says how far an
  agent may go without asking.

You need Node.js 24 or newer, or on Linux and macOS
[no Node at all](docs/guides/install.md#the-compiled-program):

```bash
npx @workit-dev/cli@latest init   # installs the CLI, and Workit into the coding agents you pick
```

**See it first:** [how Workit works](https://brainervirus.github.io/workit/),
an illustrated tour ([source](docs/how-it-works.html)).

## Get started

The command above opens on a summary of the defaults — press Enter to jump
straight to the final confirmation, or choose each step (and revisit any
answer before confirming). `--yes` skips the terminal prompts altogether for
scripts. Then:

```bash
workit doctor   # one row per check, each naming its fix
workit setup    # optional: let agents run the delivery verbs without a prompt
```

Run `workit setup` in your own terminal: it shows the change and asks once.

| Host | What it gets | When you are back |
| --- | --- | --- |
| [Claude Code](docs/guides/claude-code.md) | a plugin: hooks, skills, and agents that build, verify and review | a band [above the prompt](docs/guides/claude-code.md#the-catch-up-above-the-prompt) (2.1.326+; older: text in the conversation) |
| [OpenCode](docs/guides/hosts.md#opencode) (2.0.18+) | a plugin: hooks, `workit_*` tools, skills, agents and approvals in its own prompt | a [card above the message box](docs/guides/hosts.md#the-catch-up-in-opencode) in Desktop, which opens by itself and has a box for your comments; text in the conversation in the terminal; `/wk-catch-up` any time |
| [Codex](docs/guides/hosts.md#codex-cli--desktop) CLI and desktop | a plugin: hooks, skills and agents, plus the CLI | text in the conversation |
| [Antigravity](docs/guides/hosts.md#antigravity--t3-code) (`agy`) | a plugin: hooks, skills and read-only tools, plus the CLI | `workit catch-up` in a terminal |
| [No host](docs/guides/install.md) | the `workit` CLI alone; every verb works without one | `workit catch-up` |

T3 Code starts your own Claude Code, Codex and OpenCode, and the Workit you installed
for them works in its threads. Some things do not work there yet:
[Workit in T3 Code](docs/guides/hosts.md#t3-code).

Every host updates with `workit upgrade` and comes out with `workit uninstall`.
More, also by hand: [quickstart in depth](docs/guides/quickstart.md).

## How it works

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-it-works-dark.svg"><img alt="Your agent runs in Claude Code, OpenCode, Codex or Antigravity; every host feeds the same workit CLI and its ledger. A raw push to main is refused, a check is recorded with exit 0, a verdict from another session is stamped Verified, and the pull request merges on the forge, where main is protected and checks are required." src="docs/assets/how-it-works.svg" width="880"></picture></p>

Host hooks steer the agent toward Workit's verbs and deny a short list of real
mistakes; the CLI refuses at the point of effect. The rules are the same on
every host, so switching mid-task does not change what counts as done. Before
Workit sends a PR, an issue, a comment, a commit message or a release note, it
reads the text: with a token, or a real-looking value for a password, it is
[refused](docs/guides/delivery.md#no-secret-goes-out) and nothing is sent.

## A day with Workit

1. **Start.** Settle with your agent what to build, as usual.
2. **Leave.** Say "I'm going to lunch, go on". The agent proves each step with
   `workit check`, and another session reviews. A question for you waits while
   other work goes on; Codex asks it as usual.
   [Away](docs/guides/concepts.md#i-am-away) allows nothing new.
3. **Come back.** At your first message the
   [catch-up](docs/guides/concepts.md#catch-up) shows what needs you.
4. **Ship.** `workit pr create`, `workit ci wait` and `workit pr merge`, as far
   as your grant allows. The pull request shows its
   [proof](docs/guides/delivery.md#the-proof-block): the checks and the review.

After a compaction the agent [gets back](docs/guides/concepts.md#a-long-session) what runs and
what is open. On OpenCode a session can [go on with the next model](docs/guides/configuration.md#usage-limit-fallback)
you named when a subscription is used up, and a command that needs a password gets it from
[a hidden field](docs/guides/hosts.md#a-password-for-one-command), never from the chat.
`workit sessions search` finds [what was said](docs/guides/configuration.md#the-words-of-your-sessions)
in your Claude Code, OpenCode and Codex sessions. Independent slices can run in
parallel, one worktree each ([fanout](docs/guides/delivery.md#parallel-slices-fanout)).

## Core ideas

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/core-ideas-dark.svg"><img alt="Core ideas: one branch, one task; observed, not claimed, as workit check records the real run; the author is not the verifier; you set the ceiling with grants; review in proportion, from no verdict for docs to an independent one for risky paths." src="docs/assets/core-ideas.svg" width="880"></picture></p>

Each idea in depth, with the commands that keep it, is in
[core concepts](docs/guides/concepts.md); the delivery loop step by step is in
[delivery and stacks](docs/guides/delivery.md).

## Skills

Skills load automatically when the task fits, or explicitly: `/wk-<name>`
(OpenCode), `/workit:<name>` (Claude Code), `$workit-<name>` (Codex), or by the
name `workit-<name>` in your message (Antigravity).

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
| `deslop` | Remove dead code, restating comments and filler before a PR, behavior unchanged |
| `fanout` | Run independent slices in parallel worktrees with per-slice verifiers |
| `verify-app` | Generate the project's own `verify-<app>` skill that drives the real app |
| `retro` | When you ask: find repeated friction in recent sessions and propose fixes; never applies them |
| `architecture` | When you ask: rank refactors that would pay off and cut the chosen one into slices; never refactors without approval |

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

## Versions

A new major version means that you have to do something: change a setting by
hand, or act to keep your data. Everything else is a minor version or a patch,
also when a part that only agents call goes away. Its old name then says in one
line what to use, and `workit doctor` names a setting that is no longer read.
What counts as public is in
[the version rule](docs/agents/release.md#when-a-version-is-major).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Conventions for agents and maintainers
working on this repository live in [AGENTS.md](AGENTS.md),
[`docs/agents/`](docs/agents/) and [CODING_STANDARDS.md](CODING_STANDARDS.md).

## License

[MIT](LICENSE)
