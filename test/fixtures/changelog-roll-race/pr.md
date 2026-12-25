# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/
and this project adheres to [Semantic Versioning](https://semver.org/spe

> **Version model.** Semantic-release computes published versions from
> Conventional Commits. Each PR adds its entries under [Unreleased]; an
> belongs to the first `workit-dev-v*` release whose tag holds it, and
> `workit changelog roll` moves released entries into that version's
> section. A GitHub release lists its version's entries first, then the
> generated list of PR titles.

## [Unreleased]

## [4.2.0] - 2026-12-25

Leave your agent alone for an hour, and see in one look what needs you,

![The panel in OpenCode Desktop, with made-up work: two questions, each

### Added

- The catch-up panel in OpenCode Desktop has tabs right above the messag
- Made small, the panel is one bar beside whose tabs the points pass by.
- Claude Code (2.1.326 and newer) shows the catch-up right above the pro
- On OpenCode a session can go on with the next model of `models.lead` w
- A long OpenCode session can tidy up at a good moment: when a piece of
- Workit sends out no secret: a PR, an issue, a comment, a review answer
- After a compaction the agent gets back what runs, what is open and wha
- `npx @workit-dev/cli@latest init` also installs the `workit` command w
- The catch-up says when something waits for you in another session of t
- `workit requests`, a trial that is off by default, lists what you aske
- `workit requests --review` lists last week's messages beside what was
- `workit models clear <provider[/model]>` ends a usage-limit mark by ha

### Changed

- What waits for you is listed once, when it is new or changes, and Work
- Questions that may be about one thing stand in one row of the catch-up
- After a compaction the agent gets facts: what was worked on last, the

### Fixed

- **Windows:** `init`, `install`, `upgrade`, `doctor` and `uninstall` wo
- `init` and `workit install` set up a Codex that was never started, on
- `workit upgrade` removes an older npm copy of the command, after your
- A question you agreed to with **Agree** in the panel is settled when t
- The catch-up counts what is new the same way in the conversation, the
- At a usage limit, and when a session is tidied up, OpenCode shows shor
- `init` and `workit install` also copy the agent files of a new Codex s
- A question you answered in the chat no longer stays under **Needs you*
- A usage limit that was lifted early no longer sends work to another mo
- More limits are noticed, also when your own session hits them: on Open
- A token, a password or a code in a recorded next step, a title, a bran
- What Workit keeps of an agent's words masks a password after "is:" ("t
- Catch-up: Running shows one line per branch, and Trouble ends when any
- Catch-up: items show no Markdown marks, paths keep their underscores,
- `workit pr create` writes every `--changelog` entry instead of only th
- The agent hears less twice: each open question once after a compaction
- `workit uninstall` shows all its choices at once: the last one, the CL
- A heavy check on a machine with one core, or pinned to one, gets that

## [4.1.0] - 2026-12-24

### Added

- OpenCode Desktop can show the whole catch-up in a panel above the mess
- The catch-up shows by itself, once, at your first message after 30 min
- The catch-up lists what an agent decided while you were away, each wit
- A compaction keeps new decisions, lessons, rules, wishes and questions
- Servers and stacks that nobody used for 2 hours, while their session d
- `workit away`: say that you leave and the agents go on without you, in

### Changed

- An agent's `docker compose up -d` or `docker run -d` belongs to its se
- `workit upgrade` takes every part to one version, the newest that all
- `youtrack note`: `--text` is refused and `update` is named, instead of
- Internal: the store gets a health check (`store doctor`) and its nativ

### Fixed

- A decision you revoked is no longer given to the agent as in force, in
- **Needs you** no longer fills with status sentences: without a list, o
- A message with pasted text in Claude Code counts as yours: it ends awa
- On OpenCode, the agent hears that you are back also after a compaction
- `workit changelog apply` puts a blank line before every heading it add
- OpenCode: a plain subagent is never held up by another worker's unclea
- A stopped release goes on or is refused with a command that works from
- `workit stack` no longer counts a reused branch name as merged, and `p
- Cleanup: type files that Claude Code writes into `.claude-plugin/types
- `stack sync`: git refuses the printed undo command once the branch has
- `release retag`: a retag that moved nothing no longer leaves the tag's
- Without a home directory the CLI says to set HOME in one line instead

[Unreleased]: https://github.com/BrainerVirus/workit/compare/workit-dev-v4.2.0...HEAD
[4.2.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v4.1.0...workit-dev-v4.2.0
[4.1.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v4.0.0...workit-dev-v4.1.0
