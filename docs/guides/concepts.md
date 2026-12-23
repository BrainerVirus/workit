# Core concepts

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/core-ideas-dark.svg">
  <img alt="Core ideas: one branch, one task; observed, not claimed; the author is not the verifier; you set the ceiling; review in proportion." src="../assets/core-ideas.svg" width="880">
</picture>

**Implicit task per branch.** The first note, check, ledger record or commit
on a branch creates its task; every task command without an id applies to it.
State lives in the git common directory (`.git/workit/`, shared by all
worktrees) as an append-only event log. `workit task status` shows it;
`workit handoff` prints a resume brief.

**Observed evidence (`workit check`).** `workit check test` runs the configured
command (from `.workit/checks.json`, else detected defaults such as
`<pm> run test`, `go test ./...`, `cargo test`, `pytest`) and records exit
code, HEAD and tree. Gates accept only a fresh passing run of a configured
check; a check is stale once the worktree changes. Ad-hoc
`workit check -- <cmd>` runs are recorded but never satisfy a gate.

**Ledger verdicts (author ≠ verifier).** `workit ledger verdict` records a
result (`verified`, `tests-verified`, `type-check-only`, `blocked`, `failed`)
for a branch head under the acting session. A verdict from the session that
authored the commits is never accepted. Verdicts carry across rebases when
the patch-id and diff are unchanged, and across docs-only follow-up pushes;
one verdict at the top of a stack covers its unchanged lower PRs
([carry-over](verification.md#carry-over-and-stack-verdicts)).
`workit ledger check` answers "is this head independently verified?".

**Autonomy grants.** Per-workspace grants in `~/.config/workit/workspaces.json`
set the ceiling: `push`, `pr` and `rerun` are allowed by default; `merge` needs
`true` or `verified`, and merges only with the verdict the PR's review lane
asks for; `release` (tags and forge releases) is off until you grant it. `defaultEndpoint` is where an unnamed delivery request stops:
`commit` (default), `pr`, `green` (babysit CI and threads until merge-ready,
never merging) or `merged`; `workit grant show` reports the effective one.
Raising a grant or the endpoint needs you at a terminal; agents can only lower
them. The authority fields are sealed: `workit workspace seal`, in your own
terminal, accepts a change, and until then nothing above the last seal applies
(`workit doctor` warns, `grant_seal`). See [grants](grants.md).
`workit workspace list|add|set` adds or adjusts one entry without the wizard
and never raises a grant
([configuration](configuration.md#config-files)).

**Policy.** Judge tracked work on four answers (`workit policy assess --judge
risk=trivial|normal|high behavior=yes|no product-choice=yes|no plan=yes|no`)
and Workit derives what it needs:
nothing for trivial work, an observed `workit check test` and the verdict the
change's review lane asks for, an independent live verdict and a plan for high
risk. Under the default `verification: "proportional"` the lane comes from the
diff: `none` (docs, comments, formatting, generated copies) needs no verdict,
`self` (a small change off risk paths) the author's own `--self` verdict,
`focused` and `full` (risk paths such as hooks, auth, release, migrations or
the repo's own `.workit/risk-paths`, a lockfile, or a large diff) a non-author
verdict, at task close, the Stop hook and the merge gate alike; when unsure, a
file counts as a behavior change. `workit pr status` and `workit policy
assess` show it. An open product choice or a needed plan blocks code
edits until recorded, on every host with a pre-write hook (advisory on Codex).
See [verification](verification.md). Host permissions
(allow/ask/deny, sandbox) always stay authoritative; Workit adds no consent
prompts of its own.

**Release tracks.** A repository with several release lines (say
`nun-develop` -> `nun-master` and `develop` -> `master`) lists them under the
workspace's `releaseTracks`; branch bases, PR targets, merge-back hints and
protected branches then follow the line each branch belongs to. See
[release tracks](configuration.md#release-tracks).

**Stacks.** `workit stack` manages plain base-branch PR chains on GitHub and
GitLab (no Graphite or `gh stack` needed): plan, restack after a merge, and
land the stack all or nothing: every PR is checked before any merges
(`--max N` lands just the first N). See
[delivery and stacks](delivery.md).


## What waits for you

An agent that works for hours asks things that later answers bury. Workit keeps
them, per session, in the ledger:

- the **Needs you** list at the end of an answer (the session contract asks the
  agent for it), each line with the agent's recommendation;
- the questions of the host's question tool (Claude Code, OpenCode);
- in an answer without a list, the sentences that ask you something. They are
  read from the text, so they carry a `?`.

`workit catch-up` lists what is open, each item with a short id. An item goes when

- you answer it in the question tool;
- the merge or release it asks for, and nothing else, is done in this repository;
- you wrote, and the agent's next complete **Needs you** list leaves it out;
- someone closes it: `workit catch-up --done <id>` (a position is refused, since
  another answer may have moved it).

An answer without a list closes nothing, even one that says that nothing needs
you, and neither does a list that Workit cannot read whole. When you write, the
agent gets the open items with their ids, so that it repeats what is still open
and closes the rest: only when they changed since it was last told, when a `?`
item is about to expire, or after a compaction or a resume. A `?` item that no
answer repeats during two of your messages expires at the next one: `workit
catch-up` counts those, `--expired` lists them, and `--done` closes them. A listed
item stays until it is closed.

Workit keeps the agent's words, with secrets, e-mail addresses and codes in links
masked. Your own are never kept: an answer in the question tool is stored only
when it is one of the options the agent offered.

## Daily workflow

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/daily-workflow-dark.svg">
  <img alt="A day with Workit: shape with you, implement by the agent with workit check, review by another session that records a verdict, ship by workit as granted." src="../assets/daily-workflow.svg" width="880">
</picture>

1. **Shape** (`/wk-shape`, `/workit:shape`): agree what to build and how to
   slice it. A spec or ADR is proposed only when it pays off.
2. **Implement**: build in small steps; run `workit check <name>`; commit with
   `workit git commit`.
3. **Review**: a different session (the `verifier`/`reviewer` agent, or a
   reviewer started with its own `WORKIT_SESSION_ID`) records
   `workit ledger verdict`.
4. **Ship**: `workit git push`, `workit pr create --issue <#n|ID>` (links the
   issue on GitHub, GitLab or [YouTrack](youtrack.md)), `workit ci wait`,
   `workit pr status`; `workit pr merge` only when the PR is READY, verified and
   the `merge` grant allows it, and then deletes the merged head branch
   (`--keep-branch` to opt out). `workit verify-delivery` confirms it landed.
   The PR body fills the repo's template, else Workit's (`workit pr template`);
   a workspace can require a changelog entry per user-facing PR
   (`workit pr create … --changelog "<Section>: <entry>"`). See
   [delivery](delivery.md) and its
   [changelog gate](delivery.md#changelog-gate).

For independent slices, **fanout** runs one worker per isolated worktree with
a fixed brief and file-scope manifest, and a non-author verifier per slice:
`workit fanout plan` refuses incomplete briefs and overlapping scopes,
`workit fanout worktree create <slice>…` makes each worker's worktree and
prints its `WORKTREE:` line and exact spawn, `workit fanout brief` renders the
brief with the lead's standing orders, `workit fanout status` flags stuck
workers and suggests a landing order, and `workit fanout check` gates fan-in.
See [parallel slices](delivery.md#parallel-slices-fanout).
