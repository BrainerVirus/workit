# Stats: the step-0 baseline

Status: step 0 of #1047 (measure first). Decisions mxdsho0u and mxdshoc3
(Settled Q5: the baseline is `workit stats --since --until --json`; Q6: merged
PRs come from ledger `pr.merged` rows, with the coverage printed beside them).

`workit stats` prints the numbers a later change is judged against. It reads
two sources and writes neither host stores nor ledgers:

- `<state>/index.db` ([index-db.md](index-db.md)), synced on demand first, as
  `workit sessions list` does. A session belongs to the window when its
  `updated_ms` does.
- The Workit ledger of each git clone the window's sessions ran in:
  `<git common dir>/workit/ledger/ledger.jsonl`, and, for merged PRs only, of
  the [repos beside those clones](#sibling-repos).

A session OpenCode runs on the Claude Code harness counts once, under OpenCode:
the transcript copy is [not indexed](index-db.md#readers).

## `workit stats [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]`

The window is `[since 00:00 UTC, until + 1 day 00:00 UTC)`: both days count.
Without `--until` it ends now; without `--since` it starts 7 days before its
end. A date that is not a real `YYYY-MM-DD`, an unknown flag, or `--since`
after `--until` exits 2 (`invalid_input`) naming the format. `--json` is one
envelope under 2 KB (1.4 KB on the step-0 baseline window): top-3 lists and
name-to-count objects, and as many `firstReviews` rows as fit, keep it short enough for an agent to read instead of
parsing transcripts.

Every metric carries its n, so a reader sees the denominator:

| Field | Definition |
|---|---|
| `handoffs` | `total` = sum of Claude Code lead sessions' `handoffs` (`is_subagent = 0`) in `index.db` plus OpenCode lead runs' recorded `agent_handoffs` in `workit.db` for the window; `n` = Claude Code lead sessions plus OpenCode lead sessions from `byHost.opencode.since` onward (at least the distinct OpenCode sessions that recorded a hand-off); `perWeek` = total / (days / 7); `byHost` gives each host's own `{ total, n }` (and `since` for OpenCode, the UTC date from which OpenCode counting holds — past numbers are never rewritten). Codex keeps no hand-off counter (`limit`: `claude-code and opencode; codex not counted`). Both Claude Code and OpenCode use the same direction review loose pattern (`isHandoffText`), one hit per matching text block: 198 on 2026-10-28..2026-12-07, where the review's strict pattern found 98. It stays loose so one instrument measures before and after. |
| `hookDenials.lead`, `.subagent` | Over sessions with a non-null `hook_denials` (Claude Code): `denials`, `toolCalls`, `per1k` = denials × 1000 / tool calls, `n`. |
| `refusalRate` | Per model, over sessions with Workit calls: `refusals`, `workitCalls`, `rate` = refusals / Workit calls, `n`. The three models with the most Workit calls. |
| `tokens` | Over sessions whose cwd resolves to a clone with a ledger: `weightedPerPr` and `rawPerPr` = tokens / `prs`, where `prs` = distinct merged PRs (`pr.merged` rows in the window, one per PR number in a ledger and one per merge commit across ledgers) of those ledgers and of the [sibling repos](#sibling-repos), whose part is `siblingPrs`. `costMicroPerPr` = summed `cost_micro` / prs, over the `costSessions` that have one (OpenCode; no price table). `coverage`: repos with and without a ledger, sessions counted and left out (no clone or no ledger). `repos`: the three with the most weighted tokens, with their own per-PR figure. `byModel`: weighted tokens per model over every session in the window (ledger or not), most first, the three largest named and the rest as `(other)`, with `share` of their sum; `subagentShare` = subagent sessions' share of it (0 when no tokens). |
| `checks` | `p50Ms`, `p95Ms` (nearest rank) of `durationMs` of ledger `check` rows in the window, from the same ledgers; `n`. `byName`: `runs` and `hours` per check name, most hours first, the three largest named and the rest as `(other)` (a run without a name is `(ad hoc)`); `hours` = the sum of those rounded entries. `repeatGreenShare` = the hours of runs whose `tree` and `argv` already had a passing run earlier in the same ledger and window, pass or fail, over all check hours (rows without a `tree` never repeat). With no check rows: 0, `[]`, 0. |
| `verdicts` | Independent `verdict` rows in the window: `total`, `failed`, `blocked`, and the same per judge tier in `byTier` (`untagged` without one). |
| `firstReviews` | The first independent, not voided verdict of each branch in a ledger, when it falls in the window. It counts twice: for the implementer whose `helper.started` row is the last one on that branch before it, and for the judge. `rows`: per role, model and effort, `passed` (any other result), `failed` and `blocked`; the text output gives `passed / (passed + failed)` and `blocked` beside it, since a blocked review judged nothing. A role, model or effort that no row names is `unknown`. At most ten groups, those with the most reviews; `--json` drops more, the smallest first, until the envelope is under 2 KB. `leftOut` = the groups not shown. A branch name used again after its merge is one branch. |
| `sessions` | Lead and subagent sessions in the window, every host. |
| `elapsedMs` | Run time, sync included. |

Weighted tokens are input-equivalent billing units, the direction review's
(2026-12-07): input 1, cache write 1.25, cache read 0.1, output 5. Reasoning
tokens (OpenCode) count as output. A host that records only a total (Codex)
counts it at the input weight. Raw tokens are `total_tokens`.

## Workit events

`workit` in the output is what Workit recorded itself in `<state>/workit.db`
([events spec](events-db.md)) for the same window, read by
`packages/workit-core/src/stats/events.ts`: runs, the share refused (any
envelope code but `ok`), hand-offs (runs whose reason only the user can
clear) and per week, the top 3 refusal reasons, hook denials per host, and the
p95 of check duration, CPU ms and max RSS. workit.db starts empty when this
version is installed, so `since` names its first recorded run: a window
before it reads 0 runs, not a zero rate. Transcript-derived numbers above and
these do not mix: the same window measured two ways, the second exact from
the step-0 release on. A hook denial counts only when a host ran the hook:
a script that calls `dispatchHook` itself records none. `null` means workit.db
could not be opened.

## Resolving a cwd

Without spawning git: walk up from the cwd to the first `.git`. A directory is
the common dir; a file names a worktree's gitdir (`gitdir: <path>`), whose
`commondir` file names the common dir (a gitdir without one is its own). A cwd
that no longer exists resolves through its nearest existing ancestor clone.
Results are cached per cwd and per common dir for the run; the repo's name is
its work tree's parent and folder (`timezone/mfe`), since folder names alone repeat.
A subagent whose cwd resolves to no clone (its worktree was removed) takes its
lead's clone when the lead's cwd resolves; a lead never borrows.

## Sibling repos

A session often merges a PR in another repo of its workspace (an e2e suite, a
CI template) without running there. For each clone with a ledger that a session
ran in, the checkouts in the same parent folder (the first 200 folders) that
have a ledger give their `pr.merged` rows too. Their `check` rows are not read,
and they do not count in `coverage` or `repos`, so the PRs of `repos` can add up
to less than `prs`.

## Reading a ledger

Each ledger is streamed once per run in 4 MiB chunks, split on bytes; only
lines holding `"type":"pr.merged"`, `"type":"check"`, `"type":"verdict"`,
`"type":"verdict.voided"` or `"type":"helper.started"` are parsed. The last
three are read from the whole ledger, since a branch may have begun before the
window. An unreadable ledger reads as empty.

## Limits of the per-PR figure

- A lead session run from a folder above several clones (or from a removed
  worktree outside the clone), and its subagents, have no clone: their tokens are left out, while the
  clones' merged PRs still count once any session ran in them. The aggregate
  then reads low; the per-repo lines show where.
- A repo elsewhere in the workspace (not beside a clone a session ran in) is
  not looked for: its merged PRs are missing until a session runs in it.
- A repo whose PRs merge outside `workit pr merge` has sessions but 0 PRs: its
  tokens raise the aggregate, and its own line shows no per-PR figure.

## `workit stats --audit`

The weekly detective control over the merge gate (#1051; ledger decision
mxem5lal items C and D). The ledger is local, so the forge cannot check it:
this command reads both. It takes the same window flags, skips the index.db
sync, and covers only the repository that holds the cwd
(`packages/workit-core/src/stats/audit.ts`):

1. The forge's PRs merged in the window, one list call (GitHub: a search on
   `is:merged merged:<since>..<until>`; GitLab: merged MRs updated since the
   start), each with its head. This list is the denominator `n`.
2. The repo's ledger, streamed once: the last `pr.merged` row per PR (at any
   time), every `verdict` row's head, self flag and kind, and the override
   rows (`merge.unverified`, `merge.waived`, `merge.unreported_ok`) in the
   window.

Acceptance is not recomputed: after the merge the branch facts are gone and
the gate already decided. The audit trusts the `verdictId` the `pr.merged`
row recorded and checks three facts of that verdict row. Each PR gets one class:

| Class | When |
|---|---|
| `outside_workit` | No `pr.merged` row: merged on the forge, not by `workit pr merge` or `stack land`. |
| `exempt` | Lane `none`: no verdict was required. Not a miss. |
| `unknown_pre_lane` | A ledger row from before lanes (no `lane` field) whose verdict cannot be found: it may have been lane none. Not a miss. |
| `unknown_pre_status` | Under the forge commit-status source, a merged PR from before the first `workit/verdict` status existed (with none seen before the window): predates status posting. Not a miss. |
| `no_verdict` | No `verdictId`, or no verdict row with that id (an `--unverified` merge). |
| `self_only` | The verdict is the author's own (`self`), lane self included. |
| `head_mismatch` | The verdict's head is not the forge's, and neither is the `pr.merged` head: the PR merged a head the gate never read (a push after the gate). |
| covered, `fresh` | The verdict's head is the forge's. |
| covered, `carried` | The verdict's head is not the forge's, but the `pr.merged` head is: the gate judged the merged head and accepted a verdict carried to it (a rebase or a small drift). The gate held, so it counts as covered. |

`covered` is `{ total, fresh, carried }`. `rate` = covered.total /
(covered.total + misses); exempt and unknown PRs stay out of it.
`kinds` counts the covered verdicts by kind (`live`, `unit`, `review`,
`perf`); `overrides` counts the override rows in the window. When the forge
list is cut at its page cap, `truncated` is true.

The local ledger is the authoritative default whenever `<git common
dir>/workit/ledger/ledger.jsonl` exists (`source: "ledger"`). When no local
ledger exists (a CI runner) — or when `--source statuses` is passed — the audit
falls back to reading the forge's `workit/verdict` commit statuses on each
merged PR head (`source: "commit-statuses"`, printed as `source: forge commit
statuses (attestation, not ledger proof)`). `--source ledger` forces the local
ledger.

When the forge cannot be read (no login, no network), a ledger audit judges the
ledger's own `pr.merged` rows in the window against the head each recorded,
prints that ledger-only rate, and sets `denominator: "unknown"` with
`forgeError`: PRs merged outside Workit cannot be seen then.

`--json` is one envelope (`repo`, `window`, `audit`) that lists every miss as
a bare PR number: 80 merged PRs with 40 misses stay under 2 KB. The Monday
release train runs a separate, non-blocking, read-only `verdict-audit` job in
`.github/workflows/ci.yml` that writes the status-based summary to the job
summary; run `workit stats --audit` from a checkout with the local ledger for
the authoritative audit ([release.md](../agents/release.md#weekly-verdict-audit)).

## Anonymous cross-machine counters (`export`, `sync`, `--all`, `--compare`)

`workit stats` supports optional, opt-in daily rollups across one user's
machines (#1257). Nothing leaves the machine unless a destination is explicitly
configured (`workit stats sync --setup ...`) and confirmed (`--yes`), and
`WORKIT_TELEMETRY=0` or `DO_NOT_TRACK=1` guarantees zero network calls and zero
remote writes.

### Fixed integer-only monthly format (`m/<machineId>/<yyyy-mm>.json`)

Each machine generates a random opaque lowercase hex id once under
`<state>/telemetry-machine-id` (mode `0600`; never a hostname or username) and
rebuilds its monthly file deterministically from local `workit.db`, `index.db`
and clone ledgers:

```json
{
  "schemaVersion": 1,
  "machine": "<32-char random hex>",
  "os": 2,
  "arch": 2,
  "version": [4, 4, 1],
  "hosts": [[1, 0, 0]],
  "rows": [
    [20261103, 1, 25, 2, 4, 820, 1, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  ]
}
```

- `os`, `arch` and `hosts` use closed integer enums (`linux|darwin|win32|other`,
  `x64|arm64|other`, closed host ids with `[hostId, major, minor]`).
- Every entry in `rows` is an exact 18-integer tuple:
  `[dayInt, metricId, a, b, count, sum, b0..b11]` (UTC `YYYYMMDD`, closed
  metric id, closed dimension ids, count, sum, and 12 fixed histogram buckets).
- Zero strings are copied from `workit.db`, `index.db` or any ledger: model
  names map to closed model families (unknown -> `other`), check names map to
  `test | lint | types | build | other`, and repo/branch/path/ticket/prompt text
  is never read into the payload.
- Probe bursts (`> 20` hook denials in a 60-second sliding window) are dropped
  cleanly before rollup aggregation.
- A single strict validator (`validateTelemetryPayload`) runs on every write,
  import and test: any unexpected key, any non-hex or extra string, any
  non-integer/NaN/negative/out-of-range value, or any mismatched tuple or
  histogram sum is rejected. Invalid imported files are dropped and counted
  without corrupting merges.

### Commands

- `workit stats export --preview [--month <yyyy-mm>] [--json]`: builds the
  exact payload and prints the exact bytes that would be synced (local only).
- `workit stats sync [--setup dir:<path> | --setup github:<owner>/<repo> --account <login>] [--month <yyyy-mm>] [--yes]`:
  persists `telemetry` in `config.json` when `--setup` is passed, checks
  `WORKIT_TELEMETRY=0` / `DO_NOT_TRACK=1`, requires confirmation (`--yes`) on
  first sync or after any `schemaVersion` bump (recording consent under
  `<state>/telemetry-consent.json`), and replaces `m/<machine>/<yyyy-mm>.json`
  whole (for GitHub, strictly verifying `gh api user --jq .login` matches
  `--account` before any write). Because each monthly file is rebuilt
  deterministically from local stores and keyed by machine id, offline failures
  recover cleanly on a later sync with zero cross-machine conflicts.
- `workit stats --all [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]`:
  merges local + all synced valid machine files (`m/<machine>/*.json`), summing
  counts, sums and all 12 histogram buckets cleanly while keeping `workit.db`
  `checks` and `ledgerChecks` separate so check runs recorded in both stores are
  never double-counted.
- `workit stats --compare <oldVer> <newVer> [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]`:
  compares two Workit versions across synced rollups, emitting only metrics with
  `n >= 30` on the same OS and flagging regressions worse by more than 25%.

## Not in step 0

Retention, a price table, and watchers are separate follow-ups.
