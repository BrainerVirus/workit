# Skills, bootstrap and where a rule lives

Read before editing a skill or the bootstrap, or before adding a rule meant to
change agent behavior in installed Workit projects. `AGENTS.md` does not reach
those projects.

| Rule kind | Home |
| --- | --- |
| How agents behave in any installed project | `invariantBootstrap()` in `packages/workit-core/src/core/methods.ts` (injected on every host) |
| Method-specific behavior | the skill under `packages/workit-core/skills/` |
| Skill triggers | `WORKIT_SKILL_TRIGGERS` in `packages/workit-core/src/core/skill-manifests.ts`, the skill description and the bootstrap routing list |
| Failure guidance for one host | that adapter's messages |
| Developing and releasing this repo | `AGENTS.md`, `docs/agents/` and `CODING_STANDARDS.md` |
| Install and usage | README, `docs/guides/`, package READMEs |
| Release history | GitHub release notes and `CHANGELOG.md` |

A text that asks a person to run something builds the command with
`packages/workit-core/src/core/person-command.ts`: their terminal may stand in
any directory, and an interactive zsh reads a trailing `# note` as arguments.
A command for the agent, whose shell stands in the checkout, stays short.

## Defaults

**What helps most people is on by default**: a feature that is off reaches almost nobody. A setting is off, or
asks first, only when it

- can lose or break something,
- sends or stores more than before,
- spends another account, or publishes, or
- helps only a few projects.

Each such setting says its reason in one line beside it in the guide. A new default never changes what a person
has set, for everything or for one workspace. Whoever makes a trial the default measures it first against what
people have without it, not against perfect.

## Skills

- Skills have one source, `packages/workit-core/skills/`. Each package's
  `scripts/build.ts` generates the host copies, which are git-ignored.
  `test/workit-core/generated-copies.test.ts` fails when they drift
  and names the command that regenerates them.
- Refer to another skill as its name alone in parentheses, `(workit-bdd)`.
  The builds rewrite that form into each host's load wording
  (`renderSkillText` in `packages/workit-core/src/core/skill-manifests.ts`;
  on Claude Code, "call the Skill tool with `workit:bdd`"). A name in plain
  prose is not rewritten.
- `test/workit-core/skill-set.test.ts` keeps descriptions, trigger words and
  the routing list in step.

## Role agents

- The role agents (implementer, verifier, reviewer, decider, babysitter)
  have one source, `packages/workit-claude-code/agents/*.md`; its
  `model:`/`effort:` frontmatter is each role's default, mirrored in
  `CLAUDE_AGENT_FILES` (`packages/workit-core/src/core/role-models.ts`).
- The Codex build renders committed copies
  (`packages/workit-codex/agents/workit-<role>.toml`), and OpenCode imports the
  bodies (`packages/workit-opencode/src/v2/agents.ts`).
  `test/workit-codex/agents.test.ts` fails when a copy drifts;
  regenerate with `bun packages/workit-codex/scripts/build.ts`.
