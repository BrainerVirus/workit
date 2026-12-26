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
asks for; `release` (tags and forge releases) is off until you grant it.
Merging and releasing wait for your grant because they publish, and are hard to take back. `defaultEndpoint` is where an unnamed delivery request stops:
`commit` (default), `pr`, `green` (babysit CI and threads until merge-ready,
never merging) or `merged`; `workit grant show` reports the effective one.
Raising a grant or the endpoint needs you at a terminal; agents can only lower
them. The authority fields are sealed: `workit workspace seal`, in your own
terminal, accepts a change, and until then nothing above the last seal applies
(`workit doctor` warns, `grant_seal`). See [grants](grants.md).
`workit workspace list|add|set` adds or adjusts one entry without the wizard
and never raises a grant
([configuration](configuration.md#config-files)).

**Review lanes.** Under the default `verification: "proportional"` the diff
decides who must verify a change: `none` (docs, comments, formatting, generated
copies) needs no verdict, `self` (a small change off risk paths) the author's
own `--self` verdict, `focused` and `full` (risk paths such as hooks, auth,
release, migrations or the repo's own `.workit/risk-paths`, a lockfile, or a
large diff) a non-author verdict, at the Stop hook and the merge gate alike;
when unsure, a file counts as a behavior change. `workit pr status` shows the
lane. When a change carries a risk its diff does not show, `workit ledger risk
high --why "<why>"` raises it to `full`.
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
  agent for it), each line with the agent's recommendation. An item is listed once, when it is
  new or changes, and all of them only when you ask;
- the questions of the host's question tool (Claude Code, OpenCode);
- in an answer without a list, the sentences that ask you something: a direct
  question, or an order or a wait such as "I need your approval". They are read
  from the text, so they carry a `?`. An answer that says that nothing needs you
  gives only its direct questions and plain orders.

`workit catch-up` lists what is open; `--agent` and `--json` give each item's short id. An item goes when

- you answer it in the question tool;
- you agreed to it with **Agree** in the panel of OpenCode Desktop and sent the message;
- your answer in the chat settled it: the agent ends its next answer with a line such as
  `- Settled: license is MIT [a1b2c3]`, which closes that item and no other. Such a line can be
  wrong: `workit catch-up` counts what was closed so while you were away, or today, `--expired` lists all of it with the agent's words, and
  `--reopen <id>` opens it again. On OpenCode, undoing your message opens it too;
- you say that you will do it yourself: the agent ends its next answer with
  `- Yours: the login [a1b2c3]`, or someone runs `workit catch-up --user-does <id>`. It is yours then: not
  counted, and the agent is told once not to list it again. With `--due 2027-01-31` (or `3d`, `friday`) it comes back once,
  a day before that day ends; without a day nothing reminds you. `--expired` lists these too, and what you closed with a click in the panel; `--done` and `--reopen` take their ids;
- the merge or release it asks for, and nothing else, is done in this repository;
- someone closes it: `workit catch-up --done <id>` (a position is refused, since
  another answer may have moved it).

An agent changes an item by its id, so that other words for it do not make a second one.
When it leaves the id out, there may be two. Questions of a session that may be about one thing
stand in one row: the newest words, and under them each other wording with its id, so that you can
see whether they are. Two that differ in a number, a name in code marks, or a "not" never share one, nor do two
of one title for which the agent recommends different things.
`workit catch-up --done <id>` in your own terminal closes the whole row and lists what it closed;
`--reopen <id>` opens one of it again. An agent closes only the id that it names.

When a list names the same command or path in code marks as an item that you answered or do yourself, or brings such an item again in
the same words, the agent hears it with your next message, and closes the repeat or leaves it open as new. Until then you see the item:
nothing is hidden because of a match. A command counts from three words on, or with a path in it, a path with its folder; `main`, `yes`
and `git push` do not.

An answer that does not name an item says nothing about it: it stays open. One that nobody
settled or repeated during six of your messages is **probably answered**. It is no longer
shown as waiting, but nothing is lost: `workit catch-up` counts such items, `--expired` lists
them, `--done` closes one, and the agent hears of each once, so that it can list it again. The
panel calls them "earlier questions, not asked again", since some may still be open; a click there shows those
that the agent had listed, and opens one again or ends it.

When you write, the agent gets the items it was not told of yet, with their ids, and only the
ids of the others: after a new item, when a `?` item is about to expire, or, then all of them,
after a compaction or a resume, and at most about 4,000 tokens in a session.

A session that began with a Workit from before this rule keeps the older one to its end: its
lists repeat all that is open, and what one leaves out after you wrote is probably answered. So does
a session in a folder where Workit keeps nothing yet.

A `?` item that no answer repeats during two of your messages expires at
the next one, and is counted and listed with the others.

Workit keeps the agent's words, with secrets, e-mail addresses and codes in links
masked. Your own are not kept for this: an answer in the question tool is stored only
when it is one of the options the agent offered.

## What a compaction keeps

When the host compacts a session, Workit adds one request to the summary that is written
anyway: end with `## For the record`, a random word made for this compaction, and one line
for each new decision (with its reason), lesson, rule, wish for later and open question. A
hook saves the new lines, secrets masked. Only a section with that word counts, as the last
thing of the summary, so a web page the agent read cannot bring one of its own.

You do not see that request in OpenCode, nor in Claude Code 2.1.326 and newer, which only says that
two hooks ran. An older Claude Code prints it after `/compact`: a text that starts with "For Workit,
which saves these lines", written for the model. There is nothing for you to do.

**These are notes, never orders.** A summary can still be wrong. So a note stands apart from
what you or a decision recorded, and says that it was noted at a compaction and not confirmed:

- `workit catch-up` shows under **Noted** how many there are, and the newest ones since you
  were last here with their ids. `workit catch-up --noted` lists all of them, and the orders to helpers at work,
  which the agent is not told as rules of yours, unless one is marked `[user]`.
- `workit catch-up --done <id>` drops one, and the same words do not come back.
- A decision or a standing order that names its id takes its place:
  `workit ledger decision "<what>" --why "<why>" --ref <id>`. Only one that says it is yours,
  `workit ledger decision "[user] <what>" …`, or a standing order counts as confirmed by you;
  any other decision with the id is the agent's own. Workit cannot tell who wrote the words:
  an agent runs the same command and can write `[user]` too, so read a decision you do not remember.
- A `?` stands before a note of any kind that names a risky step (allow, skip, ignore,
  disable, force, push, publish, merge, release, deploy, delete, without asking, `sudo`) or a
  shell command. Workit shows it to you and does not give it to the agent; the host's own
  summary, which the agent does get, keeps the line. This goes by a list of words in
  English, Spanish and Portuguese: the same said in other words is not caught.
  Two kinds still reach the agent: a line that only holds it back ("never touch X without
  asking"), and one script of the project by its name (`npm run lint`).
- It ends after 30 days, or earlier when its branch has landed. An open question is a note
  too: a compaction adds nothing to **Needs you**.

After the compaction the agent gets a recap of at most 1,500 tokens, whatever the summary says: the helpers and
background commands at work with their ids (OpenCode), the open questions (the last asked first), the next step, what was worked on last, open PRs (also of the session in other repositories) and worktrees, rules you
confirmed, decisions and notes word for word, helpers it can go on with, and what merged, came out or failed since the
summary was asked for. A recorded step from before the last work is told as an older note with its age, not as the next step. In a folder without git the recap has only the helpers and commands.

On Claude Code and OpenCode; Codex gives a hook neither the request nor the summary, so
there the agent only gets the recap. A subagent's session and a headless one keep nothing.
On OpenCode nothing is asked when fewer than 6,000 tokens are left in the model's window, not
counting the model's output reserve (at most 8,000 of it).

### A long session

A session that goes on for days reads its whole conversation again with every request. On OpenCode Workit finds a good
moment to compact it: a PR of the session merged or a release came out and nothing runs, over 200,000 tokens; any end of a
turn over 300,000; or a pause of four minutes. Never within three minutes after your last message, and only with a
model whose window is 275,000 tokens or more.

Workit does it by itself, because a smaller session gives quicker and cheaper answers. It keeps as much as OpenCode's own
compaction, not more; nothing you see goes away. Short lines tell you when, how much, and how to change it. What you
type meanwhile waits and is answered right after it; the short lines may then show late, with the message after your
next one. What you type before it began goes first, and there is no break.

- `workit breaks --set ask`: only one line says that it is a good moment, once per moment, and you type `/compact`.
- `workit breaks --set off`: nothing. OpenCode still compacts a session that is full.
- `workit breaks --set auto`: the default again. `--workspace` sets any of them for one workspace. What you set stays.

When a compaction fails, Workit tries once more after half an hour of work, then stops and tells you once; `workit breaks --set auto` lets it try again. It never starts more than one in
ten minutes in a session, and it cannot see a draft you have not sent.

When your subscription is nearly used up, a session can tidy up and go on with the next model that you named, by itself or with `/workit-next-model`. The whole conversation then goes to that model's provider: [`models.whenUsedUp`](configuration.md#usage-limit-fallback).

The conversation above stays on your screen. The numbers and the limits: [smart-breaks.md](../specs/smart-breaks.md).

### A secret for one command

When a command needs a password, a token or a login code, the agent asks for it in a hidden field, never in the chat. You see who asks,
why, and the whole command; you type the value and press **Run it**, or **Decline**. Only that command gets the value, once. The agent gets
its output with the value masked. Nothing is saved.

- The field is a dialog in OpenCode, Desktop and terminal, and a page in your browser for Claude Code and Codex. Over SSH, or when OpenCode's
  server runs on another machine, none opens: the agent gives you the command for your own terminal.
- You approve a command, not only a name: what the command does with the value is up to it. The exact forms of the value are masked in its output, a
  changed form is not.
- `workit secret set off` turns it off, with `--workspace` for one workspace alone.

What is guaranteed and what is not: [secret-field.md](../specs/secret-field.md).

## Catch up

The catch-up says in plain words what you have to know when you are back. It shows by
itself, once, at your first message after 30 minutes in which you typed in no session
of the repository and the agent worked 20 or more, a PR merged, a release came out or it
asked you something (not a `?` item alone, nor a question within ten minutes of your last
message, which you probably read); `workit catch-up` prints it any time:

```text
You were away 8 h 54 min. The agent worked the whole time.

Needs you
  1. Release 2.4.0 once the installer fix is in?   I recommend: yes
  2. Only you: change the lab password
Done       30 since yesterday, 16 new (+)
  +  9 fixes     agents 6, cleanup 2, 1 more
  +  2 new       risky lines get a stricter review; name flaky tests
  +  5 inside    tests 3, changelog 1, less code 1
  earlier: 13 merged, 2.3.1 released
Running    installer · 40 min
Trouble    installer: the review found a problem · being worked on
Next       2.4.0, then the storage work
```

- **Done** counts merged PRs and releases since the day you were last here, by the kind in their
  titles; up to five new ones get a line each. `+` marks what came after you left.
- **Running** has the checks that hold a lease, the registered background commands
  and the helpers that did something in the last half hour, the newest first.
- **Trouble** has the configured checks, reviews and PR checks whose newest run failed
  at the commit the branch still ends at. A later pass, a new commit or the merge clears
  it; on the trunk also a release. A check that fails inside a running piece counts after an hour.
- **Next** is the newest step recorded with `workit handoff --record --next`, else the PRs
  that are ready to merge: green in the last day and passed by a session that did not write
  them. What the forge itself still asks for is not known here.

A piece has the title of its PR, else the words of its branch.
You are here when you type in any session of the repository. A part that nothing is known
about is left out.

It is never longer than 25 lines: Done gives way first. The labels follow `locale` in
`config.json` (English, Spanish, Portuguese); what the agent wrote stays as written.
`workit catch-up --agent` gives an agent the same facts with ids, paths and commands,
and `workit handoff` has their open questions, running work and failures too.

It shows in one window. When something waits in another session of the repository where you typed in the last 14 days, the
last line says so, with the first words of the question; at your next message there, that session shows its own open questions.

By itself it costs no model turn: the agent only gets one line that says it was shown. In
Codex and the OpenCode terminal you see all of it. Claude Code 2.1.326 and newer shows one line and
the rest [above the prompt](claude-code.md#the-catch-up-above-the-prompt); an older one shows all of it in the conversation. OpenCode Desktop shows its
first line, with the first thing that waits for you, and all of it in a
[panel above the message box](hosts.md#the-catch-up-panel-in-opencode-desktop) once you enable that: in tabs for what needs you, what
goes on now and what is new, with links to the pull requests and releases that Workit recorded. While the agent works, it comes after the agent's next tool call. When it cannot be
ready in 0.3 seconds it does not show. Its Running part has no background commands; those
are in `workit catch-up`. `workit catch-up --set off` turns it off
([configuration](configuration.md#config-files)).

It reads the ledger back to the day before you were last here, or a week when it finds no
sign of you; when that is not far enough, Done says from when it counts. An older open
question still shows, except a `?` one: `--expired` lists those, with what was
probably answered.

## I am away

Say in your own words that you leave ("I'm going to lunch, go on"), and the agent runs
`workit away`. You can run it in a terminal too. It holds for every session on this machine:

- **A question waits, the work does not.** The host's question tool is refused, and the
  question goes to **Needs you** with the agent's recommendation and the piece it blocks.
  That piece and what depends on it wait; the agent goes on with the next free one: a slice
  of its plan, the recorded next step, an issue you named.
- **An agent that stops too early goes on**, once for each parked item, only if it made a commit or
  began a piece since the last time, and at most five times in one absence, while a piece of its
  plan is free. When all are parked it says so once and ends.
- **Decided for you**: a choice that can be undone inside a branch that was not pushed is
  taken, and listed with the command that undoes it. The command is the revert of one
  commit made since you left, or puts the branch back over such commits, and only
  while nothing came after; a commit of yours that you amended or rebased meanwhile is not one. The agent wrote it: read it
  before you run it. Everything else is parked.

**It allows nothing.** No grant, gate, approval or permission reads it: what asked you before
still asks, and what was refused still is. So a command your host asks about waits for you
too. `workit away` itself does not ask once `workit setup` wrote its rules. Workit keeps only when you
left and when you said you would be back, not what you said.

It ends with your first message later than 30 minutes after you left, or when you say you are
back: the agent then runs `workit away --end`, and you can too. An earlier message does not end
it, and neither does the time you named. One line on your screen says that it is on: in Claude
Code at the end of the answer or at your next message, in OpenCode after the next tool call or
message. A headless run and a folder without git show none. Then the [catch-up](#catch-up) comes first.

An agent can set it only in a session in which you typed in the last half hour, and once it ended it,
only after another message of yours, wherever it ended it. A call without a session id counts as an
agent's, unless you type it in a terminal of your own, which is always free. An agent that hides
its own environment and opens such a terminal counts as you, without those limits. Workit does not
know what you typed, so whether you said it is the model's judgment: a wrong one costs you a
question that waits, never a permission. On Codex, which has no question tool that a hook sees, the
agent gets the line and the stop goes on; nothing is refused. In a folder without git, or a
repository where Workit keeps nothing yet, a question cannot be kept for you, so it is asked as
usual; only a new session there hears that you are away.

## What you asked for

Off by default, because it sends and stores what you type, and is on trial. With `"requests": "silent"` in [`config.json`](configuration.md#config-files) a small model reads each message you
type to a main session in Claude Code or OpenCode and takes down what you ask for, in your own words: also a wish put as a question, something that does not work, and a rule for the work. Nothing shows in the chat, and your
agent does not hear of it. `workit requests` lists it, most of it with a short title that the small model wrote, marked as such, above your own words; `--drop <id>` closes one, and `--review` puts the last 7 days' messages beside what
was taken down, so that you can count what is missing or too much. When nothing is read, `workit requests` and `workit doctor` say why. A message that could not be read is tried again by itself on OpenCode, and at your next message on Claude Code.
Undoing a message in OpenCode, or `/rewind` in Claude Code, takes its requests back. It needs a Claude Code newer than 2.1.288. Codex has no way to do this yet.

- **What is sent, and to whom.** Your message without pasted text, code blocks and lines that start with `>`, the open requests of the repository, and the last
  600 characters of the agent's answer before it. Only to the provider your session sends the same message to anyway, with the same login: Haiku for Anthropic,
  for another one the model you name in `requestsModels`. OpenCode does not mark pasted text, so there a paste without `>` is sent.
- **What each message costs.** About 900 tokens: some $0.0001 with Haiku 5.5, on your plan or your key. A paid model never reads for a free session.
- **What is kept, and where.** On this machine, in Workit's state folder (`requests/`), in files that only you can read: each message for 14 days, and the words of a request
  while it is open and 14 days after it is closed. What has ended is deleted when a session starts, at your next message, and by `workit gc`, `workit requests` and
  `workit doctor`. The ledger only gets ids and times, no word of yours.
- **How to erase it.** `workit requests --forget` erases all of it at once, in every repository on this machine, and `--forget <id>` one request with the messages it stood in.
  Setting `requests` to `off` erases all of it at your next message; a `config.json` that cannot be read erases nothing. Without the `requests` key nothing is read,
  but what was kept stays until its end, an open request 90 days after its last change; `--forget` erases it now. What is gone shows as "(erased)".
- **Passwords.** Workit masks what it knows as a secret and leaves out a message that seems to hold a password, a key, a code or a pin. That is a help and no
  guarantee: one written in a way it does not know is kept like any other word until you erase it.

The rules and the numbers: [requests](../specs/requests.md).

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
