# @workit-dev/cli

[![CI](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml/badge.svg)](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@workit-dev/cli.svg)](https://www.npmjs.com/package/@workit-dev/cli)
[![license: MIT](https://img.shields.io/badge/license-MIT-green.svg)](https://github.com/BrainerVirus/workit/blob/main/LICENSE)

Let a coding agent work for hours, and know what it really did. `workit` runs
the checks, the push, the PR and the merge for Claude Code, OpenCode and Codex,
and writes down what it saw. It also sets Workit up in each of them. Requires
Node.js 24+.

```bash
npx -y @workit-dev/cli@latest upgrade --cli --hosts=none --yes
workit init        # interactive setup for Claude Code, OpenCode and Codex
workit doctor      # offline installation health
workit catch-up    # what needs you, what goes on and what is new
workit help        # every verb; `workit help <verb>` for one
```

Or run the setup once without installing the command: `npx @workit-dev/cli init`.
`workit upgrade` updates the CLI and every host together (`--preview` only
looks).

Agents and hooks call `workit` from PATH. `workit doctor` warns (`workit_on_path`)
when none is found, when it does not run, or when it is older than an installed
host plugin, and prints the `npx -y @workit-dev/cli@<version> upgrade --cli --hosts=none --yes`
command for the matching version.

See the root [README](https://github.com/BrainerVirus/workit) for concepts and the
[CLI reference](https://github.com/BrainerVirus/workit/blob/main/docs/guides/cli.md), and the
[guides](https://github.com/BrainerVirus/workit/tree/main/docs/guides) for verification, delivery, grants and
configuration.
