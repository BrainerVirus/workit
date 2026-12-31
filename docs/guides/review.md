# Review depth: deslop by lane

Deslop is the last cleanup before a PR: it removes comments that restate the
code, dead code, debug leftovers and filler prose, and never changes
behavior. How deep it goes follows the branch's
[review lane](verification.md#review-lanes) (`none`, `self`, `focused`,
`full`).

## `workit deslop scan`

```bash
workit deslop scan --diff              # the branch diff against its base
workit deslop scan --diff main --json  # an explicit base; the JSON envelope
workit deslop scan --lane self         # assume a lane instead of computing it
```

The scan reads the branch diff (committed, staged, unstaged and untracked
files) and needs no agent; it runs in well under two seconds. Each comment
an added line carries gets one class:

| Class | What it is |
|---|---|
| `narration` | Any comment not on the keep list: it restates or narrates the code |
| `marker` | `TODO`, `FIXME`, `XXX`, `HACK`, `TBD` |
| `suppression` | A lint or type disable without a reason: `eslint-disable`, `oxlint-disable`, `biome-ignore`, `@ts-ignore`, `@ts-expect-error`, `noqa`, `type: ignore`, `NOLINT`, coverage ignores |
| `debug` | `console.log`, `debugger`, `dbg!`, `breakpoint()`, `[DEBUG-n]` tags |
| `allowed` | On the keep list, with the entry it matched |

The keep list follows pstack's "Comment Sicko": a licence header, an external
quirk (a library, OS or spec behaving oddly), `prettier-ignore` and other
formatter or tool directives, a lint suppression with its reason
(`// eslint-disable-next-line no-await-in-loop -- the API rate-limits
parallel calls`), public API docs (a doc comment on an export or a member of
an exported type), and an issue or RFC link. Comments are found by a lexer
that skips strings, template literals and regex literals, for `//`, `/* */`,
`#` and `--` languages; Markdown and other prose files are not scanned.

The scan also runs `workit test-audit` on the changed test files and prints
the lane with the passes it asks for. A new marker or lint/type suppression,
justified or not, raises a `none` or `self` lane to `focused`: it hides a
check, so a second pair of eyes reads it. A formatter directive does not.

### Standing code

```bash
workit deslop scan src/ --json         # every line of the files under src/
workit deslop scan --all --limit 0     # every tracked file, all ranked files listed
```

With paths or `--all`, the scan needs no diff: it classes every line of each
named file, every tracked or unignored file under a named directory, or (with
`--all`) every file `git ls-files` lists. Files outside the scanner's
languages, missing paths and files over 2 MB are skipped and counted
(`skipped`). It reports the counts per file and per class, ranked by
non-`allowed` findings (default the top 20 files; `--limit 0` lists all),
with each file's findings in `--json`. It runs no test-audit and computes no
lane. The output is advisory: the classifier was tuned on added lines, so
expect false positives on old code.

## Passes by lane

Each lane runs its own passes and every pass of the lanes below it.

| Lane | Passes |
|---|---|
| `none` | Prose: cut filler from the PR body, docs and commit messages |
| `self` | The scan, then remove added markers, bare suppressions, debug leftovers, dead code from the repo's own tools (`knip`, `ts-prune`, `vulture`), and branch-added narration comments that only restate code (keep why-comments and standing code comments) |
| `focused` | A fresh-eyes pass trimming only branch-added comments off the keep list (never why-comments or standing code) and a test-quality lens (`workit test-audit --diff`, triaged) |
| `full` | `workit test-audit --mutate --diff` and one architect sketch of a simpler shape, reported, not applied |

The fresh-eyes pass goes to a reviewer that did not write the change, through
each host's own mechanism: the `reviewer` agent on Claude Code and Codex, a
child session on OpenCode, and a helper with the reviewer's role on Antigravity. It gets the diff and the keep list, not the
author's opinion of them.

A workaround comment for our own code is not kept: the root gets fixed in a
separate `refactor:` commit, or an issue carries the explanation and the
comment goes. A "do not remove" note becomes a test, a type or a lint rule.

## Test-quality rules

`workit test-audit` adds two rules that the test-quality lens reads:

- `mock-call-order`: a call count or call order asserted on a double that
  replaces the code under test's own module (`mock.module("../src/x")`,
  `jest.mock`, `vi.mock`, or `spyOn` on an internal import), and call order
  on any double. A count on an injected boundary double (a retry against a
  mail gateway) is left alone.
- `private-access`: a test that reads `obj._private` or `obj["_private"]`, or
  imports a test-only export (`__testing`, `fooForTesting`, `_internal`).

Mute one line with `// workit-test-audit-ignore <rule> -- <reason>`.

## One result line per PR

```bash
workit deslop result --removed 42 --reshapes 3 --open 1
# deslop: lane focused, -42 lines, 3 reshapes, 1 open
```

`deslop result` records the line in the ledger as a `deslop.result` row keyed
to the branch head (`workit ledger list` shows it). Without `--lane` it uses
the lane the scan computes. `--removed 0` is a valid result.

## Fixed findings stay fixed

A finding resolved `fixed` keeps its disposition and resolution when later
commits move the tree: the resolve itself needed a `workit check` that passed
after the finding. Closing the task as `verified` only needs that no finding is
open.
