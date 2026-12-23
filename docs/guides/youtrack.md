# YouTrack issues

Workit reads and writes YouTrack through its own verbs, and those verbs run
[`ytrack`](https://github.com/BrainerVirus/youtrack-cli). ytrack is required:
Workit never reads, writes, prompts for or stores a YouTrack token, and an
agent never calls the YouTrack API by hand.

```sh
workit youtrack show ABC-123 --json
workit youtrack create --project ABC --summary "Crash on start" --file notes.md
workit youtrack note ABC-123 --markdown "Fixed in #42" --minutes 30
workit youtrack time ABC-123 --minutes 45 --text "Code review"
workit youtrack meeting ABC-123 --minutes 30 --text "Planning"
workit youtrack update ABC-123 --file notes.md --attach shot.png --minutes 45 --state Done
```

## Set up ytrack

1. Install ytrack from
   [BrainerVirus/youtrack-cli](https://github.com/BrainerVirus/youtrack-cli):
   `install.sh` on Linux and macOS, `install.ps1` on Windows.
2. Log in once to your instance: `ytrack auth login --host <host>`, for
   example `ytrack auth login --host acme.youtrack.cloud`. ytrack keeps the
   token in the OS keyring.

`youtrack.json` keeps the rest of the setup (`baseUrl`, `meetingIssue`,
`timezone`, and so on). Workit passes `baseUrl` to ytrack as `YTRACK_HOST`, so
both talk to the same instance, and never passes a token. `workit setup` and
the OpenCode init action write `youtrack.json` without a token and check ytrack
instead: when it is missing they name the install, and when it is not logged in
to the configured host they name `ytrack auth login --host <host>`.

An older Workit wrote `youtrack.token` next to `youtrack.json`. Workit no
longer reads it; delete it once ytrack is logged in.

`workit doctor` shows a `youtrack` row whenever `youtrack.json` exists, a
workspace links YouTrack issues, or a legacy `youtrack.token` is left. It runs
`ytrack auth status` and passes when ytrack is logged in to every configured
host. It warns when ytrack is missing (the fix names the install), when ytrack
is logged out of a host (the fix is `ytrack auth login --host <host>`), and
when a legacy `youtrack.token` still exists (the fix is to delete it; doctor
only checks that the file exists).

## The ytrack skill for agents

ytrack carries an agent skill that teaches coding agents its commands, and
ytrack 0.6.0 and newer installs it and keeps every copy at its own version:

```sh
ytrack skill install   # ~/.agents/skills and ~/.claude/skills
ytrack skill list      # each copy, its version and state
ytrack skill sync      # bring stale copies to this ytrack's version now
```

Codex and OpenCode read `~/.agents/skills`; Claude Code reads
`~/.claude/skills`. ytrack refreshes the copies in your home directory by
itself the first time a newer ytrack runs. Workit does not install, refresh or
upgrade the skill or ytrack: like `gh` and `glab`, ytrack is a tool you
manage. Agents use `workit youtrack …` for issue work, and the `ytrack` skill
for anything those verbs do not cover.

An older Workit installed the skill into each host's own skills directory
(`~/.codex/skills`, `~/.config/opencode/skills`; Cursor's `~/.cursor/skills` and
Pi's `~/.pi/agent/skills` too, until Workit 3 removed those hosts) and recorded them in `ytrack-skill.json`. Once
`~/.agents/skills/ytrack` exists, `workit upgrade` removes those recorded
copies, so a host does not list the skill twice, and forgets the record. A
copy you installed yourself, without Workit's record, stays. `~/.claude/skills/ytrack`
is one of ytrack's own copies, so `workit upgrade` and `workit uninstall`
leave it.

`workit doctor` shows a `ytrack_skill` row when YouTrack is in use and ytrack
is on `PATH`. It reads `ytrack skill list --json` and changes nothing:

- No copy of the skill: the fix is `ytrack skill install`.
- A stale or deleted copy in your home directory: the fix is `ytrack skill sync`.
  The copies `workit upgrade` removed only add a note while a current copy is
  in `~/.agents/skills` or `~/.claude/skills`; `ytrack skill sync` forgets them.
  A stale copy in a repository names `ytrack skill install --dir <dir>`.
- A ytrack older than 0.6.0, without `ytrack skill list`: the fix is
  `ytrack upgrade` (to 0.6.0 or newer).

## Reading an issue

`workit youtrack show <ISSUE>` prints the issue's summary, state, URL, custom
fields and comments. With `--json` the data is:

```json
{
  "issueId": "ABC-123",
  "summary": "Crash on start",
  "description": "Steps …",
  "state": "Open",
  "url": "https://acme.youtrack.cloud/issue/ABC-123",
  "fields": [{ "name": "Assignee", "value": "jdoe" }],
  "comments": [{ "id": "4-1", "text": "Reproduced", "author": "jroe", "created": "2026-10-01T10:00:00Z" }],
  "source": "ytrack"
}
```

A field value is one plain value: an enum's name, a user's login, a period's
text, or a list of those. Deleted comments are left out. Reading needs no
write flag.

## Creating an issue

`workit youtrack create --project <P> --summary <s>` creates an issue in the
project with that short name or name, and prints its id and URL. The
description comes from `--description <text>` or `--file <path>`.
`--attach <file>` (repeatable) attaches files to the new issue and
`--command '<command>'` applies a YouTrack command to it, under the same one
yes. When a later part fails, the issue still exists: finish it with
`workit youtrack update <id>`, never create it again.

## Updating an issue in one go

`workit youtrack update <ISSUE>` makes a whole issue update under one yes:

```sh
workit youtrack update ABC-123 --file notes.md --attach shot.png --attach report.html \
  --minutes 165 --state Done
```

- `--markdown <text>` or `--file <path>`: one comment.
- `--attach <file>` (repeatable): files on that comment. A file the comment
  names as `![](shot.png)` shows inline in it; the others sit alongside it.
  Without a comment the files are attached to the issue itself. Two files
  with the same name are refused (ytrack keeps files by name).
- `--minutes <n>`, with `--text` and `--date` as for `time` (either one needs `--minutes`): a work item.
- `--state <S>` (the command `State <S>`) and `--command '<command>'`.

Pass at least one. Before asking, Workit checks that each file exists and that
your ytrack supports `--attach` (an older one fails with `ytrack upgrade` as
the fix); nothing is asked or posted until both hold. The request you approve
lists every part on that issue and host: the whole comment (every line, however
long), each file's name, size and content hash, the time (`2h45m`) and the state or command. After your
yes the parts run in order (comment, time, then commands) and the result lists
each one. The run stops at the first failure and says what landed and what
was not applied; rerunning skips a comment or time that landed (its marker),
but a command or a file-only attach has no marker, so check the issue first.

## Writes ask you first

Every write (`create`, `note`, `time`, `meeting`, `update`) waits for your yes, unless the
workspace sets `youtrack.writes: "auto"` for that YouTrack host
([writes without asking](#writes-without-asking)). How you give it depends on the host (#864):

| Host | How you approve |
| --- | --- |
| Claude Code (also in auto mode) | The permission prompt on the `workit youtrack …` call itself shows the full text; Yes posts it in that call, once. No id, no second command. In `bypassPermissions`, `dontAsk` or `claude -p` nobody sees a prompt, so nothing is approved and the call names the mode. |
| OpenCode, Codex | The call records one request for that text and refuses with `approval_needed`; you run `workit approve` in a terminal. |

A changed text needs a new yes, the call must run as its own plain command,
and the agent pastes you the draft in full (with a line diff after each
revision) before asking: [Approvals](approvals.md) has the details for every
host. Once the write posts, the next draft for that issue starts fresh.

### Show, then post

A write posts only a text you could have seen first (#1196). The agent runs
the same call with `--show`: it prints the whole text (the comment, a new
issue's description or else its summary, or a time entry's text) with its
sha256, tells the agent to paste it to you verbatim, and posts nothing,
reaches no YouTrack and asks nothing:

```sh
workit youtrack note ABC-123 --file notes.md --show   # prints the draft, posts nothing
workit youtrack note ABC-123 --file notes.md          # after you approve that text: asks, then posts
```

A call whose text no `--show` printed, or whose text changed since (one word
fixed is a new text), is refused with `draft_not_shown`, names both hashes
when it changed and the `--show` call to run, and posts nothing. This holds
with `youtrack.writes: "auto"` too. The host is not asked about a text that
was never shown. A post forgets the print: the same text again needs a new
`--show`. A call that posts no text of its own (a time entry with no
`--text`, a state, a command, an attachment) needs none.

The limit: show-then-post makes the agent print the exact text before any ask
exists, and the host's prompt then shows that full text, but Workit cannot
tell whether you read the prompt. A host prompt answered without you (an
auto-approve setting, or anyone else answering it) still posts.

Before asking, Workit reads the issue back:

- A comment or work item carries a marker, so a retry of a write that landed
  reports `already_done` and posts nothing.
- A comment, or a work item with the same text, minutes and day, that you
  already have on the issue is refused with `duplicate_entry` and its id.
- A call that was interrupted or lost its reply is settled by the next
  `note`, `time` or `meeting` call, which reports whether it landed
  (`earlier` in `--json`). While another call may still be sending the write,
  and for two minutes after a call that got no answer, it says so and how long
  to wait (`waiting`), and the same write is not posted again.

A PR backlink (`issues.backlink: true`) asks the same way: `workit pr create`
reports it `pending`. On Claude Code the note names the
`workit youtrack note <id> --markdown …` call to run as its own call, so the
host shows you the backlink; elsewhere, after your `workit approve`, the next
`workit pr create` or `workit pr edit` of that PR posts it once.

An agent that runs a `ytrack` write itself (`ytrack issue comment`,
`ytrack issue comment edit|update|delete|rm`, `ytrack work-item add`,
`ytrack issue create|edit|update|delete|command|attach`, or
`ytrack api` with POST, PUT, PATCH or DELETE), plain or wrapped in `bash -c`,
a chain, a pipe, `npx` or a full path, is stopped by Workit's shell hook. When
a `workit youtrack` verb does the same thing, the hook names that exact call,
which asks you first. A time log (`ytrack work-item add`) is named as its
`workit youtrack time` call even when the agent's command was not plain (a
leading `cd`, a loop, `bash -c`). Several writes on one issue chained with `&&` or `;`
(a comment with `--attach`, `ytrack issue attach`, `ytrack work-item add`,
`ytrack issue command`, or a hand-built `ytrack api` POST to the issue's
`comments` or `attachments`) are named as one `workit youtrack update` call,
so you answer one ask for the whole update. For a write no verb covers:

| Host | What happens |
| --- | --- |
| Claude Code | The permission prompt on the call: you decide it there. |
| OpenCode (TUI and desktop app) | OpenCode's own permission prompt on the call: it shows the whole command with each `$(workit dir <kind>)` resolved to its directory, the text of each file it posts (`--body-file`, `--description-file` or `-F <file>`, and `ytrack api`'s `--input` and `-F <key>=@<file>`), and each attachment by name and size. Allow runs that one call; Reject runs nothing. The prompt asks only on a call it can read in full: one plain `ytrack …` command with each option written as its own word (`-F notes.md`, `-X POST`). A chain, pipe, redirect, wrapper, variable, other substitution, `--editor`, stdin or a missing file is refused, and the agent reruns the call alone. |
| Codex | The call is refused; the agent asks you, and you run the command in a terminal if you agree. |

Reads (`ytrack issue view`, `ytrack issue comment list`, `ytrack work-item
list`, `ytrack api` GET) are never stopped. Issue ids follow YouTrack's
project short names, mixed case included (`brCLAROdevops-1362`), in every
`workit youtrack` verb, the hook and `workit_context`; `ytrack issue comment
add <id>` is read as the comment it is, and a `--duration` such as `7h30m`
maps to `--minutes 450`.

### Writes without asking

To post without asking in one workspace, set this yourself in its entry in
`workspaces.json`, naming the YouTrack hosts it may post to unasked in
`autoHosts`:

```json
{
  "name": "personal",
  "glob": "/home/*/personal/**",
  "youtrack": {
    "baseUrl": "https://sandbox.youtrack.cloud",
    "writes": "auto",
    "autoHosts": ["sandbox.youtrack.cloud"]
  }
}
```

There, a write to one of those hosts needs `WORKIT_YT_WRITE=1` instead of
your yes, and a write anywhere else asks as above:

- A `workit youtrack` verb (and a YouTrack PR backlink) posts unasked only
  when the instance it reaches is in `autoHosts`. The verbs reach the
  workspace's `youtrack.baseUrl`, else `youtrack.json`'s, and pass it to
  ytrack as `YTRACK_HOST`, so an inherited `YTRACK_HOST` cannot redirect them.
  A PR backlink reaches `youtrack.json`'s.
- A raw `ytrack` write goes through unasked only when it is a plain call of
  its own that names an allowed host with `--host` (`ytrack --host
  sandbox.youtrack.cloud issue comment DEMO-1 --body …`). A write that names
  no host is refused on every host with the exact retry that adds
  `--host <the first autoHosts entry>`; an issue URL or `YTRACK_HOST` does not
  count, because ytrack's own pick can differ from what the hook sees. A write
  with `--host` set to another host asks as with `ask`. A command that sets
  `YTRACK_CONFIG_DIR` (any assignment before the call makes it not plain), or that
  Workit cannot analyse, is refused.

Hosts match on ytrack's own host key: lower case, with no scheme, default
port, trailing `/` or `/api`, so `https://Sandbox.youtrack.cloud/` is
`sandbox.youtrack.cloud`. `autoHosts` is sealed with `writes`
([Configuration](configuration.md)): removing a host or setting `writes` to
`ask` applies at once; adding a host, or dropping `autoHosts` while `writes`
stays `auto`, waits for `workit workspace seal` in your own terminal. `"writes": "auto"` without `autoHosts` still posts unasked
to any instance, the work one included; `workit doctor` warns about it in its
`youtrack_writes` row with the fix, for example
`workit workspace set personal youtrack.autoHosts='["sandbox.youtrack.cloud"]'`.

## Logging an agent session's time

`workit sessions link <id|prefix>` ties a host session (from `workit sessions
list`) to the YouTrack issue its branch names (`feature/APP-123-login` links
`APP-123`); `--issue OPS-7` links another one instead. The link is kept in
Workit's per-user `threads.db` ([spec](../specs/threads.md#v2)).

`workit sessions time <id|prefix>` prints a draft and changes nothing: the
issue (linked, or the one the branch names), the minutes, the day of the
session's last event, whether it was already logged, and the call that logs
it. The minutes are an estimate from the session's activity: the gaps between
its events summed, each gap over 5 minutes counted as 5, rounded up.

Only Claude Code sessions can be estimated today: their transcripts carry a
time per event. A Codex or OpenCode session is refused as
`unavailable` rather than guessed from its start and end.

Logging is a YouTrack write like the others on this page and asks you first
([Writes ask you first](#writes-ask-you-first)):

```bash
workit sessions time 3f2a --log --issue APP-123 --minutes 45 --date 2026-12-08
```

The issue, minutes and day are on the command line, so the prompt shows exactly
what posts and you can change the minutes before saying yes. On Claude Code
the host asks on that call; elsewhere the call is refused with the
`workit approve` to run in your terminal, then the re-run posts. Under
`"writes": "auto"` it needs `WORKIT_YT_WRITE=1` instead. A yes runs `ytrack
work-item add <issue> --duration <minutes> --date <day>` once and keeps the
work item id it returns. Logging the same session again finds that id and
posts nothing, so a retry never doubles the time. When ytrack fails after the
write may have landed, the error says to check `ytrack work-item list <issue>`
before retrying.

## Which YouTrack a folder uses

ytrack picks its host from `--host`, a URL, `YTRACK_HOST`, then the folder's
path glob (`ytrack auth paths`), then its default host. Workit sets
`YTRACK_HOST` for its own ytrack calls only, so an agent's own `ytrack` in a
workspace reaches the right instance only when that workspace's folder is
mapped to its YouTrack host. For each workspace with a `youtrack.baseUrl`:

- `workit doctor` shows a `ytrack_paths` row: it passes when the workspace
  glob is mapped to that host, and warns when it is missing or mapped to
  another host, with the exact fix, for example
  `ytrack auth paths --host acme.youtrack.cloud --add '/home/you/work/**'`.
  An older ytrack without `ytrack auth paths` gets `ytrack upgrade` first.
- `workit setup` plans the missing `ytrack auth paths --add` calls with its
  other changes and runs them when it applies.

Neither changes `workspaces.json`.

## How the verbs run ytrack

Workit runs `ytrack issue view|create|comment` and `ytrack work-item add|list`
with `--json`, and `ytrack issue attach|command` for files and commands.

- Exit 0 is success.
- ytrack missing: the command exits 5 (`unavailable`) and the unblock names
  the install and `ytrack auth login --host <host>`. Nothing is sent.
- Exit 4 (not logged in): the command exits 5 (`unavailable`) with
  `ytrack auth login --host <host>` as the fix. Nothing is sent.
- Exit 1 with a refusal from YouTrack (HTTP 4xx), or with no connection made,
  wrote nothing.
- Any other end of a write (exit 1 or 2, or Workit's own 60 s limit) has no
  known outcome: Workit reads the issue back, and when the write is not there
  it says the write may still land and does not post it again for two minutes.
