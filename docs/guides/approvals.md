# Approvals

Some Workit actions need your yes even when an agent runs them. A yes typed in
the chat never counts: your host's prompt, a window Workit opens or your own
terminal records it.

Workit never makes you run a CLI command by hand where your host offers a
native prompt, desktop apps included: the host asks you on the agent's own
call. Where the host has no prompt Workit can use, Workit
[asks you in a window](grants.md#when-a-window-asks-you); only where none can
open does it fall back to a terminal.

## One click on the action itself

A YouTrack write (`workit youtrack note`, `time`, `meeting`, `update`,
`create`) and `workit release notes approve <version>` (under
`releaseNotes: review`) ask you on that very call:

- **Claude Code** (`default`, `acceptEdits`, `plan` and auto mode): the
  permission prompt on the `workit youtrack …` call shows the whole text it
  will post, every line of it. Yes posts it in that call,
  once. There is no id and nothing to type.
- **OpenCode** (TUI and desktop app): OpenCode's own permission prompt on the
  `workit youtrack …` call shows the whole text, whatever your permission
  rules say ("always" does not skip it). Allow runs that one call and posts
  it; Reject runs nothing.

Your yes covers that one call with exactly that text and those files. It is
used once and lasts two minutes. In `bypassPermissions`, `dontAsk`,
`claude -p` or the SDK nobody sees a prompt, so nothing is approved and the
call says which mode it ran in. A yes the host did not bind to this exact
call is refused with `approval_not_bound`.

The agent pastes you the draft in chat, in full, before asking. Each call
prints the text it would post (a comment, a new issue's description, a
time-log text or release notes) under a `show this to the user verbatim`
marker with its sha256; after a revision the print starts with a line diff
from the text printed last (`-` removed, `+` added), then the new full text.
`workit release notes draft` and `show` print release notes the same way.

A YouTrack write shows before it asks (#1196): the agent first runs the same
call with `--show`, which prints the draft and posts nothing. A call whose
exact text no `--show` printed (a text changed since counts as new) is
refused with `draft_not_shown` and the `--show` call to run, and the host
asks nothing for it. See [YouTrack](youtrack.md#show-then-post).

The agent must run the call as its own plain command, with no pipe, chain,
redirect, `cd`, variable or `bash -c` around it; otherwise the host cannot
show it to you, and Workit denies the call and names the plain form. A
trailing read-only filter (`2>&1 | tail -5`, `| head -n 20`) is fine: it only
shortens the output, and the prompt still shows the call. Only the
host's prompt can approve a call: a command or file of the agent's that names
Workit's approval ticket is refused.

To run in another checkout, the agent passes `--cwd` instead of `cd`, either
before or after the verb: `workit release --cwd <repo> notes approve <v>` and
`workit --cwd <repo> release notes approve <v>` are asked on the same way,
showing that checkout's draft. With several `--cwd`, the last one counts, as
it does for the CLI. A `cd <dir> && workit release notes approve <v>` call is
denied and Workit names the plain form `workit release --cwd <dir> notes
approve <v>` (a relative `--cwd` after the `cd` is resolved against that
directory). A YouTrack write after a `cd` gets the same plain form, `workit
youtrack --cwd <dir> note …`, so a relative `--file` still resolves in that
directory. When a word after the `cd` may read the directory (a `$`, a glob,
`<(…)`, `~+`), the named form keeps `cd <dir> &&` as written instead, and
you spell those words out; a `cd` dir that is not one certain word (`cd $D`,
`cd r*`, `cd {a..b}`) is named as `--cwd <dir>` for you to fill in. The plain form copies each word as you wrote it, a multi-line
`--markdown` included. When an earlier step in the command writes the file
the call reads (`cat > $F <<EOF … EOF; workit youtrack note X-1 --file $F`),
Workit names only that file and asks you to run that step as its own call
first, then the plain call; a variable the command itself set is named as
`<path of $F>` for the agent to spell out.

Your yes covers one draft in one checkout: the one the prompt showed. If the
call then runs in another checkout, even one whose draft has the same text,
it records nothing (`approval_not_bound`) and names the plain retry. The
prompt only appears when the command's own text names the directory: a
`--cwd` the shell fills in (`~/repo`, `$DIR`) or a call with unusual
whitespace or control characters is denied, and Workit names the plain form
with `<dir>` for the agent to spell out as a full path.

If `workit release notes approve` still refuses in a Claude Code or OpenCode
agent shell (`approval_refused`: no host prompt asked you), its unblock names the
plain retry first: the same call as its own command,
`workit release notes approve --cwd <repo> <v>`, so the host asks you with
the draft. When the checkout has no draft for that version yet, it says to
run `workit release notes draft <v>` first. Only if no prompt shows the draft
does it fall back to asking you to run the call in a terminal outside the
agent. A `--package` call, a mode where nobody sees a prompt, and the other
hosts go straight to the terminal.

A command Workit asks you to paste works from any directory: one that acts on
a checkout names it (`--cwd <path>`, or `cd <path> && …` for git), and one
with several steps stops at the first that fails. On Windows such a line says
which shell it is for (PowerShell or Git Bash).

## Voiding a verdict on OpenCode

`workit ledger void <id> --reason "<why>"` is your act, never an agent's. On
OpenCode (TUI and desktop app) the agent may run it as its own plain call:
OpenCode's permission prompt shows the verdict id, the checkout and the
reason, and your Allow voids that one verdict in that call (it is used once
and lasts two minutes); Reject voids nothing. A changed reason or another
checkout needs a new yes (`approval_not_bound`). An OpenCode shell no prompt
asked still refuses (`void_refused`) and names the plain call to run instead.
On the other hosts the agent's call
[asks you in a window](grants.md#when-a-window-asks-you), or you run the void in
your own terminal.

## One merge the workspace does not grant, on OpenCode

When a workspace does not grant `merge`, `workit pr merge` on OpenCode (TUI
and desktop app) is asked in OpenCode's own permission prompt when the agent
runs it as its own plain call: the prompt names the workspace, the PR (or
the branch whose PR it merges), the checkout and the call. Your Allow merges
that one PR in that call; Reject merges nothing. The yes stands in for the
grant only: CI, review threads and the verdict still gate the merge,
`--unverified` stays refused, nothing is written to `workspaces.json`, and
the next merge asks again. The use is a ledger row (`approval.consumed`,
kind `merge-grant`). To let every merge through, you still run `workit
grant set <ws> merge=verified`, or allow it when the agent runs it
([grants](grants.md#when-a-window-asks-you)).
The other hosts keep the grant's refusal.

## Hosts with no prompt on the action

On Codex, Antigravity, and an OpenCode build without the shell plugin hook, the call
records one request for that text and refuses:

```text
approval_needed: nothing was posted. approve: run `workit approve` as its own call: it shows the user the full text and asks them, in a window or your host's prompt (where neither opens, they run it in a terminal); then run this call again
```

The agent runs it and Workit asks you
[in a window](grants.md#when-a-window-asks-you), or you run it in a real
terminal, outside any agent:

```bash
workit approve
```

In a terminal it shows the full request and asks you to confirm with `y`. The agent's next
run uses your yes once. When several requests wait, `workit approve` lists
them and the refusal names the one to approve (`workit approve ap_k3m7q2xa`).
Refusing the same text again reuses its request: one text, one id.

The window shows the full text. Where none can open, or the request is too long
for one, `workit approve` shows it and records nothing.

## Other approvals

A Workit verb that decides inside its run writes a request and refuses the
same way. On Claude Code and OpenCode the agent may run `workit approve
<id>` itself: the host asks you on that call and records your answer (on
Claude Code also in auto mode; on OpenCode in its permission prompt, TUI and
desktop app). Grant raises, lowering `releaseNotes` from `review`
([the release-notes gate](grants.md#the-release-notes-gate)) and the
workspace seal ask you at your own terminal or
[in a window](grants.md#when-a-window-asks-you), never through a request.

## Rules

- Workit cannot tell whether you read a host's prompt: show-then-post puts
  the exact text in the agent's output before any ask, and the prompt shows
  it in full, but a prompt answered without you (an auto-approve setting, or
  anyone else) still posts. Claude Code's `bypassPermissions` and `dontAsk`
  are the exception: Workit detects them, and the call refuses.
- One yes covers one run of exactly what you saw. A change to the subject (a
  one-byte draft edit) needs a new yes (`approval_stale`); a second run needs
  a new one too (`approval_consumed`).
- A request lasts 30 minutes; a yes recorded by `workit approve` lasts 15
  minutes; a yes on the action itself is used in that call.
- `workit approve ap_a ap_b` asks once for several requests, for example one
  per repo of a multi-repo release.
- Requests and approvals live in `<state dir>/approvals/`. Agents cannot edit
  that directory: Workit's hooks deny it on every host, and `workit setup`
  also writes the host's own deny rule for it on Claude Code and
  OpenCode (doctor row `native_deny`).

The terminal check stops an honest agent from approving its own action. It is
not a sandbox: the host's prompt on the call is the hard boundary (see
[hosts.md](../agents/hosts.md#host-parity) for each host's limits).
