# @workit-dev/mcp

[![CI](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml/badge.svg)](https://github.com/BrainerVirus/workit/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-green.svg)](https://github.com/BrainerVirus/workit/blob/main/LICENSE)

The MCP server of [Workit](https://github.com/BrainerVirus/workit), over stdio: the task
tools (`workit_task`, `workit_finding`, `workit_decision`,
`workit_worker`), each one depth-1 object (`action` plus primitive fields, e.g.
`workit_task {action:"start", objective:"…", paths:["src"]}`), the read-only
`sessions_list` and `sessions_show` tools (the rows of `workit sessions list|show --json`), and read-only contexts (`git`, `pr`, `youtrack`, `github_issue`,
`gitlab_issue`, `changelog`, `release`, `affected`) as
`workit://context/{kind}` resources. Requires Node.js 24+.

```bash
workit-mcp
```

The Codex and Antigravity plugins register it; Claude Code does not by default (add it to your
own settings to opt in). Mutations are unavailable to unattested callers; they
run through the `workit` CLI.
