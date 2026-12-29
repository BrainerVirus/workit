---
name: workit-deslop
description: Remove AI slop before a PR - dead code, comments that restate the code, filler prose - with a minimal diff and identical behavior. Use for deslop, clean up, slop, tidy before PR, remove dead code, trim the PR body.
---

# Deslop code and prose

Deslop removes; it never changes behavior. Its depth follows the review lane.
`workit pr create` runs the fast diff scan automatically, blocking on added
markers, bare suppressions and debug leftovers outside tests/CLI (never on
narration comments); `--no-deslop "<why>"` overrides with a recorded reason.

1. **Scan first, no agent:** `workit deslop scan --diff [<base>] --json`. It
   classes each added comment `narration`, `marker` (TODO, FIXME, HACK),
   `suppression` (a lint or type disable with no reason), `debug` (stray logs,
   `debugger`, `[DEBUG-` tags) or `allowed`, runs `test-audit` on changed
   tests, and prints the lane and its passes. A marker or a lint/type
   suppression raises `none` or `self` to `focused`.
2. **Run the lane's passes** (each lane adds to the one below):
   - `none` (docs only): prose. Cut filler and hedging from the PR body and
     docs; keep real symbol names and before-to-after numbers.
   - `self`: remove added markers, bare suppressions and debug leftovers, dead
     code from repo tools (`knip`, `ts-prune`, `vulture`, unused-lint rules),
     and branch-added comments that only restate code. Keep why-comments
     (safety, invariants, tradeoffs); never strip standing code comments.
   - `focused`: a fresh-eyes comment pass and a test-quality lens. Hand the
     diff, never your verdict, to a fresh reviewer (Claude Code `reviewer`;
     Codex/OpenCode `workit-reviewer`). It trims only branch-added comments off
     the keep list (never why-comments or standing code) and triages
     `workit test-audit --diff` (workit-test-audit).
   - `full`: also `workit test-audit --mutate --diff` and one architect
     sketch of the simpler shape, reported, not applied.
3. **The keep list**: why-comments (safety, invariants, tradeoffs), licence
   headers, external quirks (library/OS/spec behavior), `prettier-ignore` and
   other tool directives, lint suppressions with a reason (`-- <why>`), public
   API docs, and issue or RFC links.
4. **No workaround comments for our own code.** Fix the root in a separate
   `refactor:` commit, or open an issue and delete the comment. A "do not
   remove" note becomes a test, a type or a lint rule.
5. **Record one line per PR** when checks pass again:
   `workit deslop result --removed <n> --reshapes <n> --open <n>` writes
   `deslop: lane focused, -42 lines, 3 reshapes, 1 open` to the ledger.
   Nothing to clean is valid (`--removed 0`).

## Standing code and repo audit

- Narration in standing code is a count, never a delete list: comment deletion
  applies only to comments added by the current branch, and why-comments stay.
- `workit deslop --rules [--json]` audits agent instructions and custom skills
  for bloat (>200 lines / 8 KB), dead paths/scripts/skills, broken stubs, dead
  host paths, phantom MCP directives, duplication and prose walls.
- `workit deslop --repo [--limit <n>] [--json]` runs `--rules` plus a bounded
  scan of tracked non-vendor/non-generated code (`notLookedAt` reported;
  narration and `console.log` stay advisory counts, never a delete list).
- `workit deslop scan <dir>|--all` classes existing code (advisory counts).

## Example

Bad: stripping a standing why-comment (`// keep lock order to avoid deadlock`)
or deleting `// eslint-disable-next-line no-await-in-loop -- rate-limited`.

Good: the diff scan flags 1 marker, 1 bare `oxlint-disable` and 4 branch-added
narration comments; the marker and restating comments go, the why-comment
stays, the disable gains its reason:
`deslop: lane focused, -14 lines, 1 reshapes, 0 open`.

## Check

```sh
workit deslop scan --diff && workit check test && workit deslop result --removed <n>
```
