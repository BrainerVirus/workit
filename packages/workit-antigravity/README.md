# @workit-dev/antigravity

[![CI](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml/badge.svg)](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-green.svg)](https://github.com/BrainerVirus/workit/blob/main/LICENSE)

[Workit](https://github.com/BrainerVirus/workit) for Google Antigravity (`agy`) and T3 Code: let the agent work for hours, and
know what it really did. Checks and reviews are on record, each workspace says
how far an agent may go, and when you are back the conversation shows
[what needs you and what is new](https://github.com/BrainerVirus/workit/blob/main/docs/guides/concepts.md#catch-up). The plugin
brings lifecycle hooks, skills, rules and the shared MCP server. Requires Node.js 24+.

```bash
workit install --hosts=antigravity --yes
```

Installs into `~/.gemini/config/plugins/workit` and symlinks into every
discovered T3 Code Antigravity provider directory under
`~/.t3/userdata/providers/antigravity/*/config/plugins/workit` (copy fallback on
Windows). Check status with `workit doctor`; uninstall with
`workit uninstall --hosts=antigravity --yes`.

Reads run over MCP (`workit-antigravity-mcp`); mutations run through the
`workit` CLI because MCP is read-only for unattested callers. Every shell call
acts under its own derived `ANTIGRAVITY_CONVERSATION_ID` session. Inside T3
Code, the hooks read T3's local `statev2.sqlite` read-only so `Stop` waits while
delegated children are active and `PreToolUse` gates implementer spawns and
recognizes T3 `isolation: "worktree"` checkouts.

Hooks, installation details and doctor checks are in
[the hosts guide](https://github.com/BrainerVirus/workit/blob/main/docs/guides/hosts.md#antigravity--t3-code).
Delivery limits come from the workspace
[grants](https://github.com/BrainerVirus/workit/blob/main/docs/guides/grants.md).
