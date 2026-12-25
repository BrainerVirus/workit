# @workit-dev/opencode

[![CI](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml/badge.svg)](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@workit-dev/opencode.svg)](https://www.npmjs.com/package/@workit-dev/opencode)
[![license: MIT](https://img.shields.io/badge/license-MIT-green.svg)](https://github.com/BrainerVirus/workit/blob/main/LICENSE)

[Workit](https://github.com/BrainerVirus/workit) for OpenCode 2.0.18+: let the agent work for hours, and know
what it really did.

![OpenCode Desktop with a panel above the message box: two questions, each with a recommendation and the buttons Agree and Reply](https://raw.githubusercontent.com/BrainerVirus/workit/main/docs/assets/catch-up-panel.webp)

- **When you are back**, a panel in OpenCode Desktop shows what needs you, what
  goes on now and what is new. The app asks you to
  [enable it](https://github.com/BrainerVirus/workit/blob/main/docs/guides/hosts.md#the-catch-up-panel-in-opencode-desktop). In the
  terminal you get the text in the conversation.
- **Checks and reviews on record.** The `workit` CLI runs them and writes down
  what it saw; a session that did not write the code reviews it.
- **Your limits.** Each workspace says how far an agent may go without asking.

It brings the `workit_*` tools, the skills with `/wk-*` commands and the
`workit-implementer`, `-verifier`, `-reviewer`, `-decider` and `-babysitter`
subagents. Requires Node.js 24+.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@workit-dev/opencode"]
}
```

Update with `workit upgrade` (native fallback:
`opencode plugin update @workit-dev/opencode`); OpenCode 2.x loads the
new version live, with no restart. Uninstall with `workit uninstall`.

Local checkout: run `bun packages/workit-opencode/scripts/build.ts`, then pin
`"file:///path/to/workit/packages/workit-opencode"` in `plugins`.

Effects (git, forge, files) run through OpenCode's native tools and the
`workit` CLI under OpenCode permissions plus the workspace
[grants](https://github.com/BrainerVirus/workit/blob/main/docs/guides/grants.md). The permission hook denies direct, unquoted
branch-creation commands that break the naming policy, and edits or
recognizable shell writes while the branch task has an open product choice or
needs a plan ([before-write gate](https://github.com/BrainerVirus/workit/blob/main/docs/guides/verification.md)). Tools take flat
fields. Details:
[hosts guide](https://github.com/BrainerVirus/workit/blob/main/docs/guides/hosts.md#opencode).

```bash
bun run build       # bundle dist/plugin.js (self-contained, no runtime SDK dependency)
bun run typecheck
```
