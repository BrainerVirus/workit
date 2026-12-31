# Migration

## 1.0.0: the packages move to @workit-dev

Workit published as `@brainervirus/workit-<pkg>` up to 14.x. From 1.0.0 the
same packages publish as `@workit-dev/<pkg>`: `@workit-dev/cli`,
`@workit-dev/core`, `@workit-dev/claude-code`, `@workit-dev/opencode`,
`@workit-dev/codex`, `@workit-dev/cursor`, `@workit-dev/pi` and
`@workit-dev/mcp`. Version numbers restarted at 1.0.0, so 1.0.0 is newer than
any 14.x. The CLI command is still `workit`, the GitHub repo is still
`BrainerVirus/workit`, and the Claude Code and Codex plugin id is still
`workit@workit`.

Move every install at once with the old scope's own upgrade, which knows both
names:

```bash
npx -y @brainervirus/workit-cli@latest upgrade
```

`workit doctor` (row `legacy_scope`) lists each install still on the old
scope (the Workit-owned CLI, a global npm copy, the OpenCode pin, the Pi
package, the Cursor MCP server and plugin, the Codex and Claude Code plugins)
and prints that command. It never compares a 14.x version with a 1.x one.

New installs use the new names: `npx @workit-dev/cli@latest init`.

## 2.0.0: raised grants need a seal

From `@workit-dev` 2.0.0 the authority fields of `workspaces.json` (grants,
`defaultEndpoint`, `verification`, `youtrack.writes`, remotes, the forge
identity) apply only once sealed. Until you run `workit workspace seal` in
your own terminal, each grant is the stricter of its current and last sealed
value (the defaults when nothing was sealed), so a `merge`, `release` or
`merged` endpoint you had raised stops applying. The upgrade that installs 2.0
offers the seal at your terminal; if you declined or upgraded from a script,
run it once yourself. `workit doctor` reports it in the `grant_seal` row.

A config redirect (`WORKIT_CONFIG`, `WORKIT_CONFIG_DIR`, `XDG_CONFIG_HOME`)
no longer raises authority, and hand-editing the forge identity under a seal
blocks forge verbs until you reseal. Details: [the seal](grants.md#the-seal).

## 3.0.0: Cursor and Pi are removed

From `@workit-dev` 3.0.0 Workit supports Claude Code, OpenCode and Codex.
Cursor (renamed Grok Build on 2026-11-30) and Pi are gone: no plugin, hooks,
extension, session reader or `@workit-dev/cursor` and `@workit-dev/pi`
packages.

`workit upgrade` cleans an existing install and prints one row per host:

| Host | What upgrade removes |
| --- | --- |
| Cursor | `~/.cursor/plugins/local/workit`, the Workit entries in `~/.cursor/settings.json` and `~/.cursor/mcp.json`, Workit's block in `~/.cursor/cli-config.json`, and Workit's recorded `ytrack` skill copy |
| Pi | the `npm:@workit-dev/pi` entry in `~/.pi/agent/settings.json` `packages`, the package under `~/.pi/agent/npm/node_modules/@workit-dev/pi`, old `~/.pi/config.json` entries, and Workit's recorded `ytrack` skill copy |

A removed host shows `removed` (for example `Cursor support ended in Workit 3;
its plugin, hooks, MCP entry and permission block were removed`). A host file
Workit cannot parse is reported as `skipped` and left unchanged; the upgrade
still succeeds. Your own files, such as `~/.cursor/rules/*.mdc`, are never
touched.

- `workit uninstall --hosts=cursor|pi` still works on a leftover that upgrade
  did not clean.
- `workit setup`, `workit install` and `workit sessions … --host` refuse
  `cursor` and `pi` with `invalid_input`, naming `claude-code`, `codex` and
  `opencode`.
- Stored `cursor` and `pi` values in `index.db`, the ledger and
  `workspaces.json` still read without error.
- The MCP server (`workit-mcp`) is now registered by Codex only (since 4.4.0
  also by Antigravity, a new host there).

## 5.1.0: commands and settings that are gone

Nothing to do before the upgrade. An old name answers with one line that says what
to use, and `workit doctor` names a setting that is no longer read.

| Gone | Instead |
| --- | --- |
| the command `launch` | `workit upgrade`, then start the host itself |
| the command `breaks`, the settings `breaks` and `breaksSetAt` | [your host's own setting](concepts.md#a-long-session) for when a long session is compacted |
| the command `requests`, the settings `requests` and `requestsModels` | nothing; requests that were kept stay until you delete them, and `workit doctor` says where |
| the command `sessions ask` | `workit sessions show <id>`, then ask in that session |
| the command `sessions loop` | ask the agent to run `workit check <name>` until it passes |
| the command `sessions resume` | the host's own command, such as `claude --resume <id>` |
| the command `machine` | nothing |
| `models.enforce`, `models.allowLeadOverride`, `fanout.tierModels` | [`models.roles`](configuration.md#models-per-role) |
| the panel in OpenCode Desktop, `/workit-catch-up`, `/workit-next-model` | the [card](hosts.md#the-catch-up-in-opencode), `/wk-catch-up`, `/wk-next-model` |

## `@brainervirus` 2.x to 6.x

This section and the ones after it are versions of the old
`@brainervirus/workit-*` packages, for a machine still on one of them.

Upgrade every host together. A runtime that reads a store record written by a
newer major stops with "upgrade Workit" instead of guessing. Run `workit upgrade`:
it shows the plan, asks once and upgrades the CLI and every host
(`workit upgrade --preview` only looks).

## 3.0: OpenCode V1 removed, admin code moved to the CLI

- The plugin exports only the V2 `setup()` entry and needs OpenCode 2.0.18+.
  Register it as `"plugins": ["@workit-dev/opencode"]`; `workit setup
  --hosts=opencode` moves a Workit entry out of the deprecated `plugin` key.
- `workit cutover` and its doctor checks are removed.
- Setup, doctor, upgrade, host-install and uninstall code moved from
  `@workit-dev/core` into the CLI; deep imports of those paths break.

## 4.0: event store and implicit tasks

- Task state moves to an append-only event store under `.git/workit/`, shared
  by all worktrees. A 2.x/3.x `.workit/` store migrates automatically on the
  first CLI command in that checkout (backup kept).
- One implicit task per branch: `workit task status|start|note|close|adopt`
  need no ids. Migrated tasks are unbound; bind one with `workit task adopt <id>`.
- `state.recover` and the recovery directory are removed. `workit gc --json`
  reports `compacted`, `blobs`, `legacyRecovery`, `retried`, `failed`.

## 5.0: skill set v3

Sixteen skills became eleven; the old `wk-*` aliases are gone.

| Old skill (alias) | Now |
| --- | --- |
| `workit-challenge`, `workit-plan`, `workit-diagram`, `workit-mockup` | `workit-shape` (`/wk-shape`) |
| `workit-behavioral-tdd` (`/wk-tdd`) | `workit-bdd` (`/wk-bdd`) |
| `workit-blast-radius` | `workit-review` (`/wk-review`) |
| `workit-babysit`, `workit-green-run` | `workit-ship` (`/wk-ship`) |
| `workit-steer`, `workit-handoff` | `workit-continue` (`/wk-continue`) |
| (new) | `workit-fanout` (`/wk-fanout`), `workit-verify-app` (`/wk-verify-app`) |

`workit ledger verdict --as <role>` only keeps verifier ids distinct; it never
makes the author independent. Each verifier runs under its own session id.

## 6.0: autonomy grants replace approvals

- Removed: the approval-ticket chain (host question answers, Pi
  confirmations, CLI TTY confirmations), standing `autoApprove`, managed
  external actions (`workit action`, Pi's `workit_external_action`) and the
  writer/checkout lease.
- Authority is now your host's permission system plus per-workspace
  [autonomy grants](grants.md). A legacy `autoApprove` is read once as grants
  and folded into `autonomy` on the next `workit grant` write.
- Without a named endpoint, agents stop at a local commit unless
  `defaultEndpoint` is `pr`.

## Ledger hash chain (after 8.0)

- Rows the CLI writes now carry a `prevHash`/`rowHash` chain. Rows written
  before the upgrade read as legacy. A row appended later by an older Workit
  install (another host, a stale CLI) has no chain fields, so `ledger check`
  and `workit ledger verify-integrity` report it as `unsigned`. That is a
  warning only; upgrade every host to stop it.
- `--supersedes` now links only rows of the same branch and verdict kind, so
  old cross-branch or cross-kind links are ignored and the rows they hid
  count again. Record a fresh verdict if `ledger check` changes.

## Install and doctor (after 8.12)

- `workit init` finds adapters wherever npm put them, including the nested
  `node_modules` of a global `npm i -g @workit-dev/cli`, and accepts
  the OpenCode plugin that OpenCode installed itself. The CLI no longer pulls
  in `@workit-dev/opencode`; OpenCode installs it from the pin.
- `workit init` no longer reads adapters from the `~/.local/share/workit`
  clone: nothing kept it at the CLI's version.
- Project files (`.gitignore`, `CHANGELOG.md`, `README.md` and the rest) go to
  the git toplevel of the workspace root. Outside a repository `workit init`
  adds none and names the repositories to `cd` into.
- `workit doctor` reports some rows as `info` instead of WARN: no dev
  checkout, a Codex CLI newer than the qualified one, and a `node` on PATH
  older than Node 24 while workit itself runs on 24+. flock is checked only for a dev
  checkout. The `--json` report has the new `info` status; it counts as
  passed.
