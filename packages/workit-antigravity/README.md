# @workit-dev/antigravity

[![CI](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml/badge.svg)](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-green.svg)](https://github.com/BrainerVirus/workit/blob/main/LICENSE)

[Workit](https://github.com/BrainerVirus/workit) for Google Antigravity (`agy`): let the agent work for hours, and
know what it really did. Checks and reviews are on record, each workspace says
how far an agent may go, and when you are back `workit catch-up` in a terminal shows
[what needs you and what is new](https://github.com/BrainerVirus/workit/blob/main/docs/guides/concepts.md#catch-up). The plugin
brings lifecycle hooks, skills, rules and the shared MCP server. Requires Node.js 24+ or, on
Linux and macOS, [Workit's compiled program](https://github.com/BrainerVirus/workit/blob/main/docs/guides/install.md#the-compiled-program).
Without the program the hooks find the Node that `workit setup` recorded when the app has no `node` on its PATH.

```bash
workit install --hosts=antigravity --yes
```

Installs into `~/.gemini/config/plugins/workit` and symlinks into every
discovered T3 Code Antigravity provider directory under
`~/.t3/userdata/providers/antigravity/*/config/plugins/workit` (copy fallback on
Windows). Check status with `workit doctor`; uninstall with
`workit uninstall --hosts=antigravity --yes`.

Reads run over MCP (`workit-antigravity-mcp`); changes run through the
`workit` CLI, because MCP is read-only for unattested callers. The hooks refuse a
short list of real mistakes, such as a push to a protected branch.

In T3 Code the plugin is linked into the Antigravity providers; its threads there
were not tried yet. The Claude Code, Codex and OpenCode threads of T3 Code use the
Workit plugins of those hosts:
[what works in T3 Code](https://github.com/BrainerVirus/workit/blob/main/docs/guides/hosts.md#t3-code).

What works here and what does not, the hooks and the installation are in
[the hosts guide](https://github.com/BrainerVirus/workit/blob/main/docs/guides/hosts.md#antigravity--t3-code).
Delivery limits come from the workspace
[grants](https://github.com/BrainerVirus/workit/blob/main/docs/guides/grants.md).
