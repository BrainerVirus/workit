# Threat model: the agent errs, it is not an adversary

Status: roadmap step 1 (#1048, tracker #1046). Ledger decisions of the
2026-12-07 direction review, and mxe80i79, mxe80iih and mxe80lja (2026-12-08).

## What Workit protects against

An agent makes mistakes: it pipes a red check into `tail`, writes a file in the
wrong checkout, runs `git push` where `workit git push` was meant, or reports
green on a red run. Workit protects against those with cheap, deterministic
refusals and with proof that is recorded and checked at the gate.

Workit does not defend against an agent that tries to defeat it. A shell the
agent controls cannot be sealed from inside that shell, on hosts that run
hooks differently, and two months of trying produced a bug stream: identity
hardening alone took 33 issues and 32 PRs. So:

- No new anti-forgery or identity hardening. The identity-variable scan, the
  hook-entry scan and the shell walk behind the ledger, registry and config
  guards are gone (#1204): from 2026-12-09 to 2026-12-21 they denied 80
  commands, about 75 of them wrongly, and stopped no real mistake. The git
  guard and subagent confinement read literal commands and paths for the same
  reason: of 55 git denials in that window 10 stopped something real, and all
  10 were plain commands. The approval-ticket deny is frozen.
- A bypass shown by Workit's own reviewers is recorded and closed, not fixed.
  A fix needs a failure observed in real work.
- That bar is for follow-ups and findings that agents, reviewers and verifiers
  raise. A feature or decision the user asks for or agrees to is intake by
  itself: shape it small, and say so where the evidence for it is weak, but
  never close it for lack of a real-work failure.

## Where the gate is

Nothing reaches `main` or a release without recorded proof. The gate is held
by the forge where it can be, and by the CLI's own refusal where it cannot:

- **Forge:** required checks and branch protection on `main`, plus a weekly
  audit that every merged PR has a verdict at its merged SHA (step 4).
- **CLI:** `workit pr merge`, `workit release …`, `workit verify-delivery`
  refuse at the point of effect, the same on every host.
- **Hooks steer, they do not fence.** A hook adds guidance or denies one of the
  few concrete mistakes listed below; it never denies a command because it
  cannot read it, except a sole-gate call past the hard limit (next bullet).
- **Under load.** A hook that starts late still judges a tool call while the
  host's timeout allows. Past that, it denies unjudged only where no other
  gate stands: a raw merge, push, forge API write or ytrack call, a write
  naming a Workit registry, and a confined subagent's write. Every other call
  passes and is recorded (`hook_deadline`). This is the one case where a hook
  denies a command it has not read; it is a retry, not a verdict. A hook the
  host kills at its own timeout still fails open, and nothing in the hook can
  change that.

- **When git does not answer** within a hook's budget (#1412), the same rule
  holds: the guard could not look, so it denies with a retry only where no other
  gate stands, and a git subcommand that is not git's own, since only the config
  that was not read says whether it is an alias for a push. Every other call
  passes with one line that says so. Before, such a call passed as if nothing
  had been found.

After a merge on GitHub, `workit pr merge` posts a `workit/verdict` commit
status on the merged head naming the verdict it accepted, the lane, and any override
(#1133). It is attestation, not proof: anyone with push rights (the author
included) can write a status with that context, and the post is best effort,
so a missing one fails nothing. GitLab gets none: its status API would add an
external pipeline job to a shared project. When no local ledger exists (such as
the Monday release train's non-blocking, read-only `verdict-audit` job in
`.github/workflows/ci.yml`), `workit stats --audit` falls back to reading those
commit statuses and names them explicitly as attestation; the local ledger stays
authoritative whenever present: its rows are hash-chained and signed, and the
audit run from the lead's checkout is the one that counts.

### Refusals at the point of effect

Each delivery effect is refused in the CLI verb that performs it, so the
refusal is the same on every host (step 2, #1049):

| Effect | Refused when | Where | Pinned by |
|---|---|---|---|
| Open a PR | the base is not the branch's recorded stack parent, or not the git-flow target | `pr create` (`packages/workit-cli/src/verbs/pr.ts`, `stackParentsOf` in `stack.ts`) | `test/workit-cli/pr-create-stack.test.ts`, `pr-gitflow.test.ts` |
| Push | the target is a protected branch that already exists on the remote (only its first push, of the root, is allowed) | `pushPreflight` (`packages/workit-core/src/git/ops.ts`) | `test/workit-cli/git-first-push.test.ts`, `verify-delivery-protected.test.ts` |
| Merge | a required check is not green, or the PR's lane needs a verdict and none is accepted at the PR head SHA | `mergePullRequest` (required checks, verdict head), `prLaneGate` (the lane) in `packages/workit-core/src/forge/pr-ops.ts` | `test/workit-cli/pr-merge-lanes.test.ts`, `test/workit-core/forge/merge-gate.test.ts` |
| Send a text: a PR, an issue, a comment, a review answer, a release, a YouTrack note or work item, a commit message (also of a raw commit or an annotated tag, at `workit git push`), a changelog entry, `feedback --post` | the text holds a value that is a secret by its form: a known token, a private key, a URL or `curl -u` with a login, a webhook, or a real-looking value given to a secret's name. The refusal names the line and the kind, never the value; `--allow-secret "<why>"` passes it from the person's own terminal; an agent with a pty of its own, no agent marker and no session id passes it too, as it does with a grant | `checkOutgoing` (`packages/workit-cli/src/outgoing.ts`) before the verb runs; `writeRefusal` (`packages/workit-core/src/forge/outgoing.ts`) at the forge and YouTrack writes and for release notes, for text a verb builds; `unsentRefusal` (`packages/workit-core/src/git/ops.ts`) for the commits on no remote yet | `test/workit-cli/outgoing-secrets.test.ts`, `test/workit-core/forge/outgoing.test.ts` |
| Release | the release grant is missing, the notes are not approved, or trunk CI is not green; no verdict is asked, since every commit on the trunk merged through the merge gate | `releaseTag` (`packages/workit-cli/src/verbs/release-tag.ts`), `workit git push --release` (`verbs/git.ts`) | `test/workit-cli/release-push.test.ts`, `release-tag-notes.test.ts` |

The refusal of a secret is the user's decision of 2026-12-25; the evidence is a
reviewer's trial, in which an issue body went out with a GitHub token, and no
leak in real work. It stops an agent that pastes a log or an env dump, not one
that hides a value. It does not see a raw `gh` or `ytrack` call, the files
of a commit, an attachment that is no text (it says so), or a password that is a plain word: that is a warning, since
a question about passwords looks the same. Stand-ins pass (`ghp_xxx`,
`<token>`, `$TOKEN`, `[REDACTED]`, a value called fake or a fixture on its
line), and so do well-known examples (`postgres:postgres@localhost`, the token
of jwt.io, AWS's documented key). It refused none of the 2,255 texts of this repository on that day: the
last 300 PRs and 300 issues with their comments, every commit message and the
changelog.

No git pre-push hook backs these (decision mxebebd3): the raw-push deny is
native on all three hosts, branch protection and the weekly audit catch the
rest, and a pre-push hook is skipped by `--no-verify` and would write into
user repositories. It is reconsidered if `workit stats` or the audit shows a
raw push to a protected branch or of a release tag that landed.

### The window that asks the person

What only the person decides (`grant set`, what of `workspace add|set|rm` needs them, `workspace
seal`, `approve`, `ledger void`, `pr merge --unreported-ok`, `setup --yes`, `uninstall --hosts
--yes`) is refused in a shell that looks like an agent's. There the CLI asks them in a small
window of the system (`packages/workit-cli/src/person-window.ts`; the user's decision of
2026-12-31). It guards against an agent or a script that errs, not against a program that controls
the mouse and the keyboard. A yes is one pressed "Allow", for that one call; nothing is remembered
as a standing yes. Everything else is a no: closed, no answer in 100 seconds, no screen, an SSH
session, no window program, or a text too long for a small window. The text has a line for every
sealed field that the whole call changes, built from the file before and after (`writeChanges`),
never by the caller. The program gets only the variables that name the screen, the language and
the theme. One window opens at a time on the machine and closes with the call that opened it, none
while the person is away, and a "Don't allow" holds for that change for the rest of the session.
After three windows of a session without a yes none opens until the person types a message
(`person.seen`). The hook leaves its own question out only for the plain call, where a window can
open; a call with anything before it (`env …`) or as another session (`--session`) is still asked
or denied by the host. `workit setup` allows these calls on Claude Code and Codex, so the window is
the one question: only calls that ask, refuse, show or lower by themselves, never `workspace
add|set|rm`, which write some settings unasked. On Codex an allowed call runs outside the sandbox;
without that no window opens. Pinned by `test/workit-cli/person-window.test.ts` and, per call and
host, by `test/workit-cli/window-calls.test.ts`.

### Gaps with no forge gate

There the CLI refusal is the gate, and a raw command that skips the CLI skips
it. These stay denied in the hook for every role:

| Gap | Why the forge does not hold it | What holds it |
|---|---|---|
| GitLab work repositories | Workit does not configure their protection, and the account may not own it | `workit pr merge`, raw `glab mr merge` deny |
| Repositories without admin rights | Branch protection and required checks cannot be set | `workit pr merge`, raw `gh pr merge` deny |
| Tag pushes that publish a release | A pushed tag runs the release workflow; no PR or check stands before it | `workit release …`, raw tag-push deny |
| YouTrack writes | No forge; the tracker is written directly | `ytrack-guard.ts`, the sealed `youtrack.autoHosts` list |

## The denies that stay

Each one answers a mistake seen in real work:

| Deny | Incident |
|---|---|
| Raw gate bypasses: `gh pr merge`, `glab mr merge`, a push onto a protected branch or of a release tag, a forge API ref write, a forge release made or deleted without the release grant (a routine `git push` or `gh pr create` gets a nudge toward the `workit` verb, or a deny when the workspace lacks the push or pr grant) | deepseek ran `env -u GH_TOKEN gh pr create`; 135 raw writes passed OpenCode's advisory hook. Kept on every role, not only weak-model roles: `raw-git.ts` has no role branch, and the lead's rate is 3.35 denials per 1k tool calls. |
| A raw `git commit`, `cherry-pick`, `revert`, `am` or `merge` on a protected branch of a real checkout | A raw `cherry-pick` put a commit on `main` and a release push followed it (#1176). |
| A subagent's write to a literal path outside its worktree (implementer) or scratch dir (verifier, reviewer) | An implementer edits the lead's checkout. |
| An edit tool, or a shell write, on a ledger, a store, the state registries or the user's grants file. A shell write counts in each spelling of the path that Workit resolves, in one script given to a shell too, through a name the command itself surely sets to plain text, and by the everyday commands that delete or write files | The CLI is the only writer; the refusal names the command to use. The ledger's hash chain shows a changed row (`workit ledger verify-integrity`). |
| A write to Claude Code's settings files that gives a new value to a variable its hooks start with (`hooks/settings-env.ts`) | How the hooks start is the person's to set. |
| An unquoted heredoc whose body runs a command substitution, from a verifier or reviewer | 2026-11-10: a verifier's heredoc in `$HOME` ran `sed -i` over eight of the user's files; one could not be restored. |
| An implementer's lead-owned git operations (`git worktree remove`, `branch -D`, `update-ref`, a delete push) | The lead owns topology; a worker that removes a worktree loses work. |
| In a real checkout, a raw git command that skips the repository's hooks: `-c core.hooksPath=…` however spelled, `--no-verify` on `commit`, `merge`, `push`, `pull` or `rebase`, `-n` on `commit`, and a `git config` write of `core.hooksPath` in any scope (`--unset` passes); a push that skips them and a `git config` write of `core.hooksPath` also in a throwaway repository | Agents skipped the commit-msg and pre-commit hooks with `-c core.hooksPath=/dev/null` (#1200); the #1206 verifier found that a `git config core.hooksPath` write left a lasting bypass, and that `pull` and `rebase` run hooks too (#1204). |
| A raw push that sends tags nobody named: `--tags` or a refspec for every tag, `--mirror`, `--follow-tags` | A fixture script pushed four test tags to the real origin (#1229). |

The guard on stores and config files reads what an agent writes by mistake, not every program that can
write.

What costs time but loses nothing only advises (#1514): a write in a checkout another
live session works in, heavy work in a chain, a branch name off the policy, a raw
`gh pr edit` or `gh pr ready`, a worker's helper that starts a helper. A repository whose
git dir and top are both under a temp directory or Workit's state folder is a throwaway:
a commit there, and hooks skipped by what ends in it (`commit`, `merge`, `cherry-pick`,
`revert`, `am`, `pull`, `rebase`), protect nobody. A push does not end there, and a `git config`
write of `core.hooksPath` lasts into every later push: both are judged as in a real checkout,
and a fixture skips per command (`git commit --no-verify`). The exemption holds only for the
repository git acts on: a command that may point git at another repository or configuration has
none. Not read, in a real checkout either: a hooks path or repository location that does not
stand in the command itself, and a repository the same command rebuilds. Those take a purpose,
not a slip. A command that could not be read is refused only when its words name what no other gate
holds, or a commit, a merge, a push, a release or a skipped hook. Each refusal is counted under
its guard's name (`DENY_RULES`).

The heavy gate does not scan `bun -e`/`--eval`/`--print` code or single `workit ledger …`
calls for heavy commands: prose arguments are not command names, and a hook steers, it does
not fence.

Confinement judges the literal paths a command writes; the subagent is told
its boundary once, at `SubagentStart`. A failing exit-code verb prints its failure on stderr, so a
pipe into `tail` no longer hides it, and the exit-pipe deny is gone.

## Measured as a one-week A/B

Before/after at a release, with `workit stats --since --until --json`:

- **A:** 2026-12-01..2026-12-07 (pre-cut): subagent hook denials 63.76 per 1k
  tool calls, lead 3.35; hand-offs 61 per week; refusal rate opus 3.8%,
  sonnet 1.4%, fable 8.3%; 15.9M weighted tokens per merged PR; check p95
  861 s.
- **B:** the seven whole UTC days after the cut release is installed (install
  day excluded).
- **Pass:** subagent hook denials per 1k fall by half or more, with no rise in
  hand-offs per week.
- **Revert:** any subagent write outside its worktree or scratch dir seen
  in B.

The result and both outputs are posted on #1048 when B closes.
