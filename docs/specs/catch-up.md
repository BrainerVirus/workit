# The working record: save, recap, catch-up, away

Status: accepted 2026-12-23 (#1203, #1252, #1322, #1323). Slices 1 to 6 are built; `--all` comes with slice 7.

One record, four uses. Work is **saved** as it goes on and at a compaction; the agent gets a **recap**; the person gets
a **catch-up**; **away** lets the agent go on without the person. No model turn of its own, no daemon, no second store.

## What was measured

30 days of one person's lead sessions (75) on OpenCode and Claude Code. An absence: 30 min or more between two typed messages while the agent worked 20 min or more. There were 116; 100 lasted under 3 h.

| Part of a catch-up | Would have been used in | Why |
| --- | --- | --- |
| Needs you | 55 of 116 returns | the first message answered, approved or reported a to-do |
| Done | 32 | closing the day, a question about a result |
| Running | 17 | "is it still going" |
| Next | 12 | "what is left" |
| Trouble / none of them | 10 / 27 | none: new work or a correction |

- One night had 164 closing answers. 158 said that nothing needed the person, while at least six things did.
- Text to scroll after an absence: median 9,400 characters, p90 26,000; 87% of it before the last answer.
- Five real compactions: open questions (12 of 12) and running work survived the summary. Lost: 9 of 66 lasting wishes, rules and
  decisions, and 13 of 57 sampled reasons and lessons. Two summaries asked for what was already answered.
- **Built-in recaps.** Claude Code: one line for the person (400 characters), 3 min after a turn in an unfocused terminal; it sends the whole context
  to the session's model, and stays silent while background work runs: 4 of 41 absences had one. Codex has a similar one, OpenCode none found.
  Taken over: short, goal first, ends with the next step. Added here: facts, questions that stay, several sessions and repositories. Leave theirs on.

## The record

Rows in the ledger now, tables of the new store later; they import as they are. They hang on the session, and on the piece of work once #1252 has it.

| Kind | Saved by | Leaves the views when |
| --- | --- | --- |
| merged (with title), released, failed, running, next step | the verbs, leases and `handoff`; the title and the release row are missing today | computed each time; a failure when a later run passes |
| `helper.failed`, `helper.taken_up` | the host's event of a failed run, and of the start that takes it up ([a helper that died](#a-helper-that-died)) | taken up, its branch landed, was closed or is gone, or 3 days |
| `helper.started`, `helper.stopped` | the host's event of a helper that is at work in its worktree, with when that run began, and of one that was stopped ([a helper that was stopped](#a-helper-that-was-stopped)) | read for Running alone |
| `person.seen` | the prompt hook, typed messages only, pasted text included | the next one |
| question or to-do, with the recommendation | the question tool's hook, the stop hook | answered, see below |
| decision, with its reason | the question tool's answer; `ledger ruling`; the compaction | replaced by a newer one, or its piece landed |
| dropped approach, with its reason | the compaction | as a note: 30 days, or its piece landed |
| lesson: what failed, what works | `ledger ruling`; the compaction | its piece landed, or 30 days |
| rule of the person | the compaction | as a note: 30 days, or its piece landed; confirmed by a decision or `standing` with its id |
| order to helpers | `standing` | cleared, or its fanout is over; never told as a rule of the person |
| wish, not in an issue | the compaction | 30 days, or its piece landed, or the person drops it |
| `away.set`, `away.ended`, `decided` | [away](#i-am-away) | the person is back and saw it |

What leaves the views stays in the history and can be searched. A kind shows at most 9 entries, then a count.

### Questions: in and out

The rule, since 2026-12-30 (#1510), is in [say-once.md](say-once.md#the-rule): only a **Needs you** list or the host's question tool asks, the newest list of a session replaces its older one, and what falls out is told to the agent once and stays in sight of the person until it is settled. What follows is why, and the details of the reader.

| Way in | On 41 real asks in 180 answers read by hand | Verdict |
| --- | --- | --- |
| The host's question tool, seen by a hook | exact; 144 calls beside about 800 answers with an ask in the text | take it |
| A **Needs you** list at the end of an answer | 7 without any rule, 0 false; with the rule a weak model did 8 of 8 short turns right | **the way** |
| Asking sentences found in the text | 34, 2 false on that sample; in daily use most were no question | removed (#1510) |
| A verb the agent calls | one tool call each, and easily forgotten | only to close or correct |

**Why nothing is hidden any more.** Until #1510 what a list left out after the person wrote counted as probably answered and was hidden. In daily use most of what was hidden was the same question in other words, and a real one could be lost: any later message, then a list without it.

Out: the question tool returned an answer; a fact settles it (merged, released); the agent's `Settled:` or `Yours:` line; the person does it themselves (`--user-does <id>`); `--done <id>`; or a newer list lacks it. An id, not a position: another answer may have moved it.
A line that starts with an item's id is that item, in whatever words. Without the id the same words are the same item, but for case, Markdown and small words ("Should I merge the fix" is "merge fix").
On OpenCode every answer of the run is read, not only the last. An item with a command in a code block below it keeps the first line of that block.

**The note.** When the person writes, the agent gets the open items with their ids, quoted as its own earlier words (at most 10 lines and 250 tokens, 4,000 tokens in a session), and once those that fell out of its newest list, four at a time.
Only when the open set changed since the last note, or the agent lost it (a compaction, a resume, an undo), and at the first message of a session, which also brings what other sessions left out (one line, three by name). When the session's 4,000 tokens are used up, only what fell out is told, in one short line.

- Only a list under the agent's own heading counts: "Needs you", in English as the contract asks; the Spanish and Portuguese forms are read too. In bold it stands alone on its line or has a colon; with other words behind it, it counts only when numbered or bulleted lines, or a table, stand right below it (two empty lines at most), and those words are never an item. The cost taken: a sentence with a list right below by chance makes a false list, until the next list replaces it. One under "Decisions for you" or "Questions" is prose.
- An answer that was cut off (OpenCode: `finish: "length"`, an error, an abort) only adds; with the message that goes on it is one list, also with OpenCode's own message about the limit between them; any other one keeps them two. An item that was cut and is written anew counts once. One of which nobody can tell how it goes on (the rest starts with "Continuing:"; a line break there means that it had ended) is dropped, and that list only adds. Claude Code sends no `Stop` for a turn that an API error or the output limit ended (`StopFailure`, not read), and its `Stop` does not say whether an earlier message of the turn was cut. Codex's `Stop` has the last message and no word on how it ended: a cut list there counts as whole.
- A list that only repeats writes no ledger row.

<a id="whole-questions"></a>
**Whole, in one place** (2027-01-01). The ledger row has all words of a question and its recommendation, from a list, the question tool or `--park`, and every screen reads that row: the cards of OpenCode Desktop and T3 Code, the conversation, `workit catch-up`. Until then it kept 300 letters and 160. A row has 4,096 bytes, so 2,200 of a question and 1,000 of its recommendation fit; a longer one ends behind a word (L: the rest stands only in the conversation that asked).
An older row stays readable. Listed again, by its id or its words, the question is the same item and gets its whole words; a shortened form that Workit gave the agent (a note, a recap, a handoff) takes no words away from the question or from its recommendation: every cut leaves `…`, and one test (`isShortOf`) reads it at any length, also in the middle. The beginning of the question is its short form too, whatever mark ends it. Other words behind the id replace. L: a short form that the agent translated, or one cut in the middle without its `…`, counts as other words. In `workit catch-up` the questions stand whole and the 25 lines hold for the rest; those that it only counts stand whole under `--noted`. In a terminal, a text of more than 25 lines ends with `↑ Needs you (15)`, since the questions are above.
The agent's own texts keep their limits: the note of a message has 540 characters for all items, so a long question that stands alone takes up to 226 more than before, and a recap has up to 300 of a recommendation, 140 more. Short ones cost the same.

### What only the model knows: the compaction asks

A compaction is a model turn that is paid anyway. Workit adds to its request: end with `## For the record <word>`, one line each for a new decision (why), dropped approach (why), lesson
(what works), rule, wish, open question, only what is not in this list (the entries it has), never invent. A hook reads the lines and saves the new ones.

| Host | Ask | Read | Tried |
| --- | --- | --- | --- |
| Claude Code | the mod's `session.compact` adds it to `instructions`, which the host does not print; `PreCompact` stdout, which it prints, only where no mod did | `PostCompact` `compact_summary` | yes, scripted provider |
| OpenCode | compaction hook, **a message after the last one**; the host's own request follows it. `system` must be the last request's to the byte, or the prompt cache is lost | `session.compaction.ended` | yes, scripted provider |
| Codex | `PreCompact` output is ignored | no summary in `PostCompact` | docs only: facts and notes, no lines |

Rows `record.kept` and `record.dropped`, of the session. A question is a note too, never an item of Needs you, and none that was ever asked comes back. Left out: a last line without an end (a cut answer),
the form itself, a saved or dropped line by its id or its words. Other words for a saved one are left to the model, which has the list (12 entries; the whole request 600 tokens, on Claude Code, which shows it to the person, 300 in a shorter wording).
**Notes, not orders.** A page that the agent read could bring the heading, and its "always push" became a rule. So the heading has a random word of that compaction and must be the only and last such section, outside fences and quotes;
each entry says "noted at a compaction, not confirmed"; one of any kind with a risky word (allow, skip, push, merge, release, deploy, delete …) or a shell command goes to the person alone (`?`; other words are missed), but for "never … without asking" in one clause and one project script by its name; the repository's recap has only their count.
A weak model wrote the right heading and word in 6 of 6 turns, invented and repeated nothing, and kept neither of two pages' rules; with a list given it left out one new wish and one question too. Cost: about 100 output tokens. A note at the moment (`ledger ruling`) is exact and survives a crash,
but costs a call and must be thought of; a session that never compacts has only notes. Keep both.

## The verb

`workit catch-up [--session <id> | --repo | --all] [--agent] [--since <time>] [--noted] [--done <id>] [--user-does <id> [--due <day>]] [--reopen <id>] [--json]`

**One verb, two outputs** from one builder, so they cannot disagree. `--agent` prints the recap; hooks, `resume` and `handoff` print the same text. No verb is called `recap`: two hosts own that word. Default: this session inside a host, the repository in a terminal.

```
You were away 8 h 54 min. The agent worked the whole time.

Needs you
  1. Release 2.4.0 once the installer fix is in?     I recommend: yes
  2. Only you: change the lab password
Done      50 since yesterday morning, 37 new (+)
  + 24 fixes     agents 6, cleanup 5, install 2, 11 more
  +  2 new       check names flaky tests; risky lines get a stricter review
  + 11 inside    tests 8, less code 2, changelog 1
  earlier: 13 merged, 2.3.1 released
Running   installer fix · 40 min
Trouble   the 2.4.0 trial failed on the installer · the fix is running
Next      2.4.0, then the storage work
```

**Done starts with the day the person was last here**, in a session's view too. Up to 5 results: a line each. Above that: groups by the kind in the PR title, the three largest areas, the rest a count. `+` marks what
came after the last `person.seen` before the absence and stands first; the older part folds into `earlier`.

| | Catch-up (person) | Recap (agent) |
| --- | --- | --- |
| Order | needs you, done, running, not landed, trouble, next, decided for you | (after a compaction: below) next, open questions, last request, not landed, rules, decisions and lessons, running, dirty paths, failed |
| Detail | plain words, at most a PR number | ids, paths, commands, commits |
| Size | 25 lines, 300 tokens | 4 KB (1,200 tokens) in a new session or host; 4.4 KB (1,500 tokens) after a compaction |
| Language | labels in the configured locale, items as written | as recorded |
| By itself | first typed message after 4 h or on a new day, with 20 min of work or news (below) | after a compaction, a switch of agent or model, in a new session |

**After a compaction** the summary is there, and it forgets: of 37 running helpers it named 22, 10 with their id ([after-compaction.md](after-compaction.md)). So the recap has, each from the host or the ledger as of then, never retold:
helpers at work and background commands (OpenCode; ids, agent, what for; secrets masked), all open questions with their ids, the next step and the free slices of the plan, open PRs and worktrees, then rules, decisions and notes word for word, helpers that are done and can go on, and facts newer than the summary.
**Whose rule** (2026-12-25). `rules` of the recap were the orders that a lead gave its helpers ("no push"), and a summary then stated them as the person's. A rule is now a `standing` row with the id of a noted rule, which they confirmed, or marked `[user]`; it holds until it is cleared. All other `standing` rows are orders, which each brief carries anyway. A noted rule that another session wrote, a helper's, is left out too. One that has the words of an order stays, not confirmed: a lead passes the person's own rules on, and one of theirs that goes missing is worse than an order too many. `workit catch-up --noted` lists all of it.
L: an order that a summary noted as a rule cannot be told apart; it stands as "noted, not confirmed by the user", and the request says that an order to a helper is no rule.
**Each section for itself** (2026-12-25). A section has its place in one table by type, and one that cannot be written is left out with a line that says so; the others stay.
**Facts, no guess** (2026-12-25). `last worked: #31 [fix/sail], open, checks passed, 2h ago` is the newest commit, push, PR, verdict or worktree of the session, here or in another repository. What follows from it only the agent knows.
A recorded next step stands under "an older note" with its age once its session opened or merged a PR after it, or did other work more than half an hour after it. The person's view still shows it as before.
Open questions stand in the order in which they were last asked, the newest first, so the limit of twelve drops the oldest; the rest is counted. L: a list that only repeats an item writes no row, so it stays where it was.
PRs in other repositories come from the checkouts in which the session wrote (`live-sessions/`), 30 days back.
What is recorded as open did not change: replayed over 511 real lists of 30 days, with every word replaced, `main` and this version had the same open and hidden items at each.
What the summary says word for word is left out, but never what runs or is asked. Its open part has no time window. When it is too long entries get shorter first, then the last ones go, counted in one line with the command that lists them.
On OpenCode it stands right behind the checkpoint in every request, the same bytes until the next compaction, also after a restart: the first answer has it, also to a message that came during the compaction, and it costs no turn and no notice. Claude Code gives the context back before a hook can read the summary, so nothing is left out there.
Over 25 lines Done shrinks first. Budget: 200 ms to build, 5 ms for a hook to write. Secrets are removed on write.

| Host | To the person, no model turn |
| --- | --- |
| Claude Code | `systemMessage` of `UserPromptSubmit` and `SessionStart`: tried, shown at once; from 2.1.326 on [a band above the prompt](#the-band-in-claude-code), with one line left in the conversation |
| OpenCode TUI | `session.synthetic` with `resume: false`: tried, all lines of the `description` show at once |
| OpenCode Desktop (2.6.7) | [a card above the message box](#the-card-in-opencode-desktop): seen in the app. Without the person's yes to the window part the same message as in the terminal, of which **one line shows**, cut at its width: a click does nothing, pointing at it shows all lines in small text. So the first line is the first question with its recommendation, and "(3)" says how many wait. Two notices side by side, such as OpenCode's own "Instructions updated" after a restart, fold into "2 Notices" |
| Codex | `systemMessage` of `UserPromptSubmit`: tried 2027-01-01 in the terminal (0.180 alpha, a scripted model), shown at once under the message as `↳ Hook · …`. Codex Desktop and Codex in an editor: not tried |
| Claude Code and Codex in T3 Code (0.1.18) | [a card in the thread](#the-card-in-t3-code), which the agent's first call draws: seen in the app. Without it the `systemMessage` with the next message |
| OpenCode in T3 Code (0.1.18) | [the agent says it](#in-t3-code): T3 Code draws what the agent writes and no message of a plugin. Seen in its page |
| Antigravity: the terminal and, in T3 Code, its threads (`agy` 1.6.7) | [the agent says it](#antigravity): neither draws what a hook gives for the screen |

<a id="when-it-shows"></a>
**When it shows** (since 2026-12-30, #1508). At the first typed message after 4 h without one in any session of this machine, or after 30 min over midnight, or at the end of an absence that the person announced; when the agent worked 20 min of them, or a PR merged, a release came out, a newer list left a question out or a question was added in them (not a question within 10 min of the person's last message: it was probably read, so it shows only as below, under "No question gets lost"): the session's own view, or the
repository's when only others have such news. At most 8 lines (`briefLines`), a long one of which may wrap:

```
Needs you (3)  1. Show times in the harbor's own time zone?   I recommend: yes
               2. Publish 1.8.0 tonight?   I recommend: after the tide fix
               3. Keep the old map view?   I recommend: no
Done           1.7.2 released; 3 fixes
Running        harbor clock · 1 min
Next           write the guide for the tide table
Away           5 h 2 min, 4 things are new
1 more waits in another session: “Which color for the door?”
```

The first line is the first question, whole and with its recommendation, since a host may show that line alone. The number is all that wait, also when only three stand there. Without a question it is "You were away 5 h 2 min. 4 things are new." and there is no row Away. When "You were away 5 h." is all there is to say, nothing shows, except after an announced absence. Trouble stands after the questions, Decided for you after Next.
When it is too much Next goes first, then Running. What the newest list left out has one row after Trouble only when there is room; else its count stands at the end of the last line, so it is never dropped in silence. In the other rows `(+2)` counts what only the whole text has. Claude Code keeps one line with the absence, the first question and the count beside its band. The model gets one line that says what is on the screen, never that all of it was read. Until then it came after 30 min and in up to 25 lines: in a week of real use that was too often and too long.
**At the window** (2026-12-31, #1560). In OpenCode Desktop nobody has to write first: the card comes when the person is back at the window. The rules are the same (`recordPersonSeen` with `isLook`): the same absences, once each, by the same marks. Such a look is a `person.seen` row with `answers: false`, so it answers nothing.
It does not end an announced absence: the card comes and the agent goes on. From then on the absence counts from that look, when they were told last: what comes after it is told at a look half an hour later or more, or at the message that ends the absence, also when that comes sooner. Within that half hour work alone is no news, nor is a question asked less than 10 min after the look, as after a message: then the session that the message goes to shows what it asks, as under "No question gets lost". Only a session that was itself told since the look, and asks nothing since, shows nothing: so the one that had the card brings no second one, and every other one still shows its own. The message that ends the absence is a return for the other sessions, so one that had the card and is written to after another shows its questions a second time: twice rather than not at all. When the person was not away long enough a look counts for nothing, not even as a sign of life. A machine that never saw the person leaves it to their first message. A window has 30 s to take the card, since no message waits for it; until one took it, it is owed, and the next message brings it, unless `/wk-catch-up` told it in that session since; given in another session, the card stays owed.
**On demand.** `/wk-catch-up` in OpenCode puts the text of the verb into the conversation, or into Desktop's card, without a model turn, under the head of the short one (`askedLines`), and counts as shown when it goes to the screen (`settleAsked`). From the moment they give it (`noteAsked`) the short one comes in no window, nor one that still waits behind a run: `person.back` names the process that holds it. When the server refuses the text, or that process is gone, the short one is owed again. A message that waits in the inbox when a run ends would start another turn, so during a run it comes after the next tool or at the end. L: `workit catch-up` in a terminal and the command of Claude Code do not count as shown; in a thread of T3 Code that command does.
**No word of the person.** The command and a `!` line in OpenCode say that they are here, so either may end an absence, but neither answers anything: their `person.seen` row has `answers: false`. So no `Settled:` line can come from it, the next message has its own row also within that minute, and `workit away` by an agent still needs a message.
<a id="in-t3-code"></a>
**In T3 Code** (2026-12-31, #1563). Nothing counts as told that no screen showed. An OpenCode thread there draws neither a plugin's message nor its `description`, so until then the catch-up counted as told and nobody saw it. The sign is the id of the prompt: T3 Code names each one `msg_t3_turn_…` or `msg_t3_steer_…`, so a server that OpenCode's own apps use too is told apart message by message, and those apps get what they got. A command has no id: the last prompt in the session says it, and in one without any the rule `t3-code-*` that T3 Code writes into its permissions. There the model gets the lines with the word to begin its answer with them (`toSay`), and no window is offered a card. Claude Code and Codex threads have [a card](#the-card-in-t3-code). When the run ends each line has to be in what the agent wrote, compared by its letters and digits (`catch-up-said.ts`); only then it counts as told. An agent that left it out, a run that was stopped or failed, or a server that ended leaves it owed, with the same three tries. `/wk-catch-up` starts a model turn there, since nothing else would be drawn. L: it costs the tokens of those lines, and a model that rewords a line is asked again.
<a id="antigravity"></a>
**In Antigravity** (2027-01-01, #1563). The terminal of `agy` and a thread of T3 Code draw nothing of a hook, so until then the catch-up counted as told and nobody saw it. There the agent is asked to begin its answer with the lines (`toSay`), and the hook at the end of the run looks for each of them in what the agent wrote, by the transcript that the app names (`catch-up-say.ts`); only then it counts as told. What was asked for waits in a file meanwhile, since each hook is a process of its own. Left out, it is asked for again with the next message, with the same three tries; after the third the agent is asked for one line, that the catch-up could not be shown and how to see it. Said in a run whose end no hook saw, the next message finds it there. An open question of the session comes again at each return, as on the other hosts (L: it costs those words of the agent's answer each time). Tried with `agy acp` 1.6.7 and its cheapest model, also in the window of T3 Code: said whole, at the start of its answer, and once. The sign is the folder of the conversation (`antigravity-cli`, `antigravity-acp`) or the variable of T3 Code; the vendor's desktop app, which was not tried, gets it as before. L: it costs the tokens of those lines. A message typed while the agent works has no hook of its own, only a line in that transcript. While an announced absence holds, each later hook of the session reads it there (`noteTypedMeanwhile`), so the absence ends at the next question or the end of the run and no longer with the next message, which brings the catch-up. Written within half an hour of leaving it ends nothing, as elsewhere. L: the quick test before the hook passes over most tool calls, so a long run without a question ends it only when it is over.
**Another's message in T3 Code.** Its label (`[T3 Code: … not the user.]`) says that an agent, a scheduled task or a tool sent the message, on every host. So it ends no absence and uses up no catch-up. When one prompt joins such a message with the person's own (`User message:`), what stands behind that mark is theirs. T3 Code's server also writes without that label. Two such texts begin with a fixed line that nobody types, so the line is read as a label (`T3_LABEL`): a delegated task that ended, with its result (`Delegated task "…" [completed] in child thread … (…abcd):`), and an update of a watched pull request or the end of that. Its other texts are known only when the whole message has one of their fixed forms (`T3_NOTICE`). In doubt it is the person's. L: so are "Continue where you left off." (their button sends the same), another agent's message that begins with a slash command or a `$skill`, which T3 Code leaves without a label, and one right after a change of provider, where a summary of the thread stands before the label. The other way round, who pastes a text with such a first line and writes below it is not counted, since nothing marks where the result ends; their next message counts.
In an Antigravity thread T3 Code wraps the first message, and one after its guidance changed, in `<user_request>` beside `<t3_code_instructions>` (up to 0.1.18 the guidance stands first, as seen in the app's window; later behind it, by its source; 2027-01-01). The hook takes the message out of it before it reads anything (`withoutT3Guidance`, the same rules as T3 Code's own `t3UserTextRange`), and with it the block about what the thread runs on, which T3 Code writes right behind (`<runtime_info>`, and a line about `t3_feedback` when that is on): with the wrapping neither the person's own words nor the label of another's were recognized.
**A program is not the person.** The prompts of `claude -p` and the SDKs, and of `codex exec` (the last `task_started` of the transcript has `turn_trigger: "exec"`, tried on 0.180.0-alpha.5.1; it is per turn, so the person may go on with such a session), and of `agy -p` (the command line of the process above the hook, tried on 1.6.7). L: on Windows that line is not read, and `agy -p` behind an option value of several words, or started through another program, counts as the person; `codex exec --ephemeral` has no transcript, and nothing in the event of `opencode run` tells it from a typed prompt: both count as the person.
One file per absence makes it show once, whichever session, plugin instance or restarted host comes first.
Work is the time from step to step with at most 30 min between, and the time a check ran; a longer gap is none. It ends where the machine or, on OpenCode, the server started again. A message that waits behind a run, or arrives during one, gets it after the next tool: sent at once it could cost a model call; after ten minutes of waiting its times are old, so it is dropped and the next message brings a new one.
Running has only the checks and helpers there, not the background commands: those are in SQLite, and a prompt waits for no database.
Running has one line a piece (branch): the check that runs in it, else its helper; the agent's recap has all of them. The trunk is no piece.
Trouble ends with a newer pass of the same check, or with a review of the same kind that comes after it in the way the merge gate orders them (the same function: not by the session that failed it on that commit or wrote it), with its merge, a closed PR or a deleted branch, whichever session did it. A result for another commit than the branch's last one changes nothing.
No trouble does not mean that the gate lets it merge. It reads more than a prompt can wait for: a failed review still counts there after a rebase, an amended message or an empty commit, and a pass by a session that Workit did not issue does not.
<a id="a-helper-that-died"></a>
**A helper that died** (#1387). A helper whose run an error ended stands under Trouble, and so in **Now** of the band, with the title that its lead gave it and the host's reason: one row a helper, however often it fails.
It goes when the same session runs again, when a new helper starts on the same branch, whichever lead sent it (one that was at work beside it does not count), or when its branch is merged, closed or gone. A failure without a branch has only its title: a new helper of the same lead with that title takes up one of them, the newest.
What takes it up is recorded under the lead whose helper failed, so that lead's own view has it too. Its piece is no longer under Running, until somebody has a step there.
Nothing red stands for ever: a helper without a branch never lands, and the lead may do its work itself, so it goes after 3 days, which last over a weekend; while the person is here, as other trouble, when the rows are no longer read (the day before).
A stop on purpose is no failure: the hosts say it with other events. A usage limit has its own mark and note and makes no row. The lead's agent gets no word from Workit, since both hosts tell it (live: OpenCode `state="error"`, Claude Code `<status>failed</status>`, each with the reason).
The reason is the error's code or name and its first clause, which ends at the first sign or word that is not in a list of words that errors are made of: a provider may repeat the request, with quotes or without. Rather too short than too much; with nothing left, or no message at all, the row says that no reason was given. A start costs a look at one directory (`hooks/helpers-failed/`), which is empty or not there while nothing failed; no ledger is read and nothing polls.
<a id="a-helper-that-was-stopped"></a>
**A helper that was stopped.** Running shows a piece for 30 min after its last step, and a stop was no row: so a stopped helper stayed there for up to half an hour. Now a stop is a row of its own, and no Trouble.
**What still runs never vanishes; in doubt it shows.** A stop ends the stopped helper's own steps and what the lead noted for it (the new piece) on the branch it was on. It never ends the lead's own work, nor a helper of which the host left no word.
The stopped one counts again with `helper.started`, with a stamp that says busy after the stop, or with a later step of its own; a step within 5 s of the stop, while its stamp says idle, and a check that was cut off are what the stopped command still wrote.
A server that is killed sends nothing, and OpenCode's own list then shows the helper as busy for ever. So a look also reads the stamp of each helper with a step (`<state>/procs/idle/sessions/`): `busy` for a process that is gone is no work. That costs one small file a helper, only at a look; nothing polls, and it holds with no server at all.
A helper in one command for hours leaves no step, and shows all the same: `busy` for a process that lives counts as work now, until 12 h after the last step or stamp of the helper and not through a restart of the machine: a host may tell nobody of a stop, and off Linux another process may have the pid by now. A stamp that names no process (Claude Code off Linux) counts for 30 min, as a step does.
In Claude Code a helper outlives `/clear` and `/resume`: it goes on, and its hooks name the next session. So neither ends it. The host's process notes the session that it left with helpers at work (`<state>/procs/idle/sessions/host-<pid>/`), and the end of the next turn, in whichever session, says who still works there. When the host ends, its helpers do too; one that the person moved to the background starts again by itself.
`test/workit-core/catch-up-helpers.test.ts` holds both sides against a plain model over random histories.
**A helper that ended by itself** leaves Running as a stopped one does, by the `idle` stamp that its host's event of the end writes. Until 4.3 it kept its piece for 30 min, "since the lead has yet to take its work over": but who reads Now asks who is at work, and in the release test of 4.3.1 three helpers that were done stood there as running (#1429).
What it left is in the list of what has not landed, which never came from Running, and so is the recap after a compaction: plain `workit catch-up` shows finished branches with commits or an open PR (not currently running, and not already listed under Next as ready to merge) under **Not landed** — one short line per branch with its PR number if any, capped with a count of the rest, gone once merged, closed or deleted, and never listing old branches no session worked on lately — and `workit catch-up --agent` shows them under `not landed yet, as far as Workit saw` (#1434). All that reads Running gets truer by it: Now and its count, the text and `--json`, the line on the absence ("The agent stopped at …"), a failed check of its branch (no longer held back for an hour as part of work at hand, and "nothing is running on it") and "ready to merge".
At work is also a helper that is idle itself while a command in the background, or a helper of its own, goes on: OpenCode's plugin stamps each beside it (`a-<helper>+<work>`), and drops that half a second after the end, since the end wakes the helper. Claude Code lists what runs without its owner: with a command in that list, or when the helper launched helpers, it shows as before, for 30 min after its last step or until the lead's turn ends with nothing at work.
**Who may be in its place.** A second helper is often sent into the worktree of one that is done, and no row says so before its first commit. OpenCode's plugin records the start with its `WORKTREE:` line at once. Claude Code writes a new agent down only after its start, so the first tool call that a hook sees records it (`a-<agent>+place` says that it was looked up).
Until then, and for one that has no such line, nobody knows where it works: while one like that is at work in any live session of the checkout, finished pieces show as before, for 30 min after their last step. An end that Workit 4.3.0 or older stamped (`idle - -`, now `idle - whole`) says nothing of what goes on beside it, so it gets the old rule too.
`catch-up-helpers.test.ts` has a table of the ways in which a helper starts: in none does a piece that somebody works in show for less time than before.
Between `helper.started` and the first `busy` stamp the start is the newer word, so it shows. With no stamp, or one that cannot be read, it shows for 30 min after its last step. A helper that a usage limit ended is over too, and the limit is told on its own.
**Other sessions.** One window shows the catch-up, so its last line says what waits in the others: "2 more wait in another session: “Which color for the door?”". A session is named by the first words of its first question, since Workit knows no title of it; two are named, the rest counted. It counts questions: one that two of them ask with the same recommendation, or that stands above already with it, is one (the same words; "merge it?" is another thing in each). Only questions of sessions that the person typed in within 14 days, so none of a helper. It does not count into Needs you, and is the last line of the band.
**No question gets lost.** Four hours are counted over the whole machine, so only the first session that the person types in shows the catch-up, and it knows nothing of other repositories. So each other session that asked something shows its own open questions, once, at their first message there since they came back (`person.back` in the state dir against the session's `.typed`): up to seven, with the full count in the first line, and one row for those that its newest list left out. So does the session that they come back to first, when there is no news for a catch-up. It does so also when another window named them, when that one had nothing to show, or when they came back to a folder where Workit keeps nothing. The line of another session goes once the person typed there; what is asked there later is named again. A session that never asked shows nothing.
**Told means on the screen.** `person.back` has words in it as long as the return is owed, and a session's `.typed` is older than it as long as its own questions are. Only the moment it goes to the screen settles that (`overviewOwed`, `take`). So what took longer than 1 s, was refused by the server or waited too long comes at the next message in any session, for the same absence. An absence that ends while an older return is still owed takes nothing from it: a short break over midnight leaves it as it is, a long or an announced one makes it last from the first beginning until now, and its length then shows as after an announced one; the tries go on counting. After three tries in all for a session it stops, so a ledger that is always too slow does not hold every message. The last one that fails says so in one line, once per absence: "The catch-up could not be shown: `/wk-catch-up` shows it." (`workit catch-up` on other hosts); when it was the message itself that did not arrive, the agent is asked to say it. L: a host that crashes right after the stamp and before the screen loses it.
`workit catch-up --set off` turns it off. Measured on a ledger of 37 MB, all within 7 days, on two cores at load 11 to 18, 20 times each: the return 195 to 616 ms on Node 22 and 24 and 225 to 376 ms on Bun, a session's own questions 133 to 214 ms, all shown; the next message under 2 ms.

### The band in Claude Code

The plugin's mod draws the catch-up above the prompt, from the tabs of `catch-up-tabs.ts` (`personTabs`): the sentence on the absence, Needs you first, then the others as far as the rows reach, then how many are left, a button and `/wk-catch-up`.
Both open all of it in the host's pane, as of now, which scrolls and which Escape closes. No model call.

- **Big** at the return: at most 14 rows, two less than the host gives, and half of the screen. **Small** is one row with the absence and the counts: by its button and by the person's next message. "Open" makes it big again. The buttons: a click, or Ctrl+X, Tab, Enter.
- **No close**: the small row stays in that session, since it costs one row, and goes by itself when nothing is left, with `/clear`, with the session, or at the end of the next turn once `catchUp` is `off`. The host's `[-]` hides the band of all plugins.
- **Newest.** After each turn, and only while there is a band, a process of the plugin's own reads the same absence anew. Small stays small. Of two reads the one asked for last stands, whichever ends first.
- **Said once.** When the band can be seen, the `systemMessage` is one line: the absence, the first thing that waits, how much is new (the number of What's new). Else it is all of it, as before.
- **Nothing gets lost.** A hook cannot ask the host whether a band shows. So the mod says it at each message (`shows`, the host's process, the time), and the prompt hook believes only a word of the same process and of the last 30 s. No word, `shows: false` or a damaged file: the whole text.
  The mod takes what the hook left in any case. With nothing to draw (an absence with commits alone), no data, or a band that went out of sight meanwhile, it prints the whole text into the conversation: in doubt twice, never nowhere.
  A message from the phone (Remote Control) is read there, so the mod says `shows: false` for it. The prompt does not wait for the mod: a word that comes too late shows the whole text.
- **The way of the data.** Two small files in the plugin's data folder ([file-locations.md](../agents/file-locations.md#state-markers)). The hook leaves the absence and the text; the mod empties that file and asks `bin/workit-hook.mjs` (event `WorkitCatchUp`) for the tabs, which can cost a `git` call, so the prompt does not pay for it.
- **No buttons that write** into the message (Agree, Reply, Undo).

What the band can do. Tried in a real terminal with a scripted provider (2.1.358, and as named); "docs" means only read in the documentation or the types:

| Question | Answer |
| --- | --- |
| Rows | `maxRows`: in fullscreen what half of the screen leaves beside the prompt (10 of 30), for all plugins together; else the height of the terminal |
| More than that | the host scrolls the whole band and adds `↓ n more`; it pushes other plugins' rows out of sight, so this band stays below it |
| A button | a click (in fullscreen), or Ctrl+X, Tab, then Enter |
| A key | none: a digit works from an empty message box, where it is also the start of a message; a letter works only while the band has the keyboard, where Enter does already. A chord (`action`) only names a command that the host has |
| Drawn again | when its props change (a turn starts or ends, focus, scroll, width), and by `$.ui.invalidate`. It is asked once at the start, before any message: so the mod knows that there is a screen |
| `isCollapsed` | the person folded the band with `[-]` or Ctrl+X Ctrl+A: nothing of any plugin shows, the hook is still asked, a mod cannot unfold it. It lasts until the person unfolds it or starts anew (docs). Then the conversation has the whole text |
| Order | the settings hooks run inside the mod's `next(e)` of `prompt.submit`, so what the hook left is there when that returns |
| `$.ui.log` | draws a line break as a broken sign: one line each |
| Headless (`claude -p`) | the band is never asked for: no word, no file, no band |
| Another plugin | its row stands below, also while this one gets small |
| First version | 2.1.326, the first with `$.process.hookEnv` (tried; 2.1.319 and 2.1.322 show the whole text, without an error). `isCollapsed` came with 2.1.321, a row for each plugin with 2.1.323 (docs) |
| Desktop app, VS Code | the test kit draws it for `desktop` and `vscode`. Not seen in the apps. VS Code has no hotkeys (docs) |
| Team and Enterprise logins | a built-in guard may skip some hooks of a mod (docs). Not tried; without the mod's word the whole text shows |

### The card in OpenCode Desktop

Up to 5.0.1 Desktop had a panel with tabs, and #1508 removed it for the text in the conversation. There the app shows one grey line that no click opens, so nobody could read it.
Now a window part (`gui-workit/catch-up.js`) draws a card in the slot `composer.before`, from the app's own components, colours and measures. The words come ready from the server part (`cardOf`), questions first.

- **It opens by itself** when the person is back: the window gets the focus, is shown again or shows another session, or the message box changes. The part keeps in memory when that last happened, and only after 30 min without it does it ask the server part once (`back`, with the session on the screen). A window that starts asks once too, since nobody knows how long they were gone. The server decides ([above](#when-it-shows)).
  The answer names the card, since a window that has just started misses the event. When the server was not ready, or the session was off the screen when the card came (the app does that for a moment at its start), the next sign of the person asks again. With a card on the screen, a helper's session or none it does not ask. A part that loads again gets the card that still stands; one that the person closed is gone from every window (`close`). The card is open, also with the first message; a click on its head folds it to one line: the count, the first question, the absence.
- **It goes** with the person's next message in that session, by the cross, or by Escape, which folds an open one first. Only one stands in a session, and a new one takes its place. The message box gets the keyboard back only after the cross or Escape; the card never takes it by itself.
- **Shown is what a window took.** The server cannot ask whether a window has the session and the part enabled. So it offers the card by an event, a window fetches it (`take`), and only that counts as shown. After 400 ms without one, while a message or the command waits, the line goes into the conversation, and a late window gets nothing: never both, never none. A second window on the session shows the card too.
  With a terminal on the same session its line comes beside the card (`line`), the short one when the card came by itself: two screens, and neither may stay empty.
- **During a run** the card comes at once, since it is no message. The line still waits for the next tool or the end of the run, also when the run began while a window was asked.
- **The model** gets one line that says where the person has it, with their next message.
- **Answers.** The quote button opens a comment box under the question (`AddPopover`), with the keyboard in it: the look and measures of the app's own box for a quote, the question on two lines at most, below it one line for the comment and a tick. Enter or the tick puts one card into the message box, with the question, its recommendation and the comment (`Composer.AttachNote`; without a comment `AttachQuote`), and the message box has the keyboard. Escape drops the words; a press beside the box keeps them until another question is quoted.
  While the box is open the card stays as it is: what comes for that session waits until it closes. What is written settles nothing by itself; the agent closes it ([say-once.md](say-once.md), rule 4).
- **At rest nothing runs.** Without a card there is no slot, no timer and no request, and its code is not even loaded: only the connection to the event is there, and those to the four signs of the person, which compare two times. The app tells a plugin nothing of the height of its window except in the slot `window.bottom`, so an empty one stands there while a list is open; it takes no room.
- **One permission.** It shares the part and the yes of the [password field](secret-field.md). The app asks again when a file of it changes, so a test pins the hash.

L: made for the window plugins of Desktop 2.6.7 (`./gui-experimental`) alone. An app without them shows the line.
L: the app opens its own comment box for no plugin, and `AttachQuote` takes no comment. So the card in the message box is a note: the comment on top, the start of the question below it, and the app's sign of a globe, which it gives every note of a plugin. A note reaches the model as "The user made the following comment regarding <question>: <comment>" and the server as an entry `note` with the question as its `subject`, by which its id is found (seen in 2.6.7).
L: the app tells no plugin that it closed a popover, nor whether its window has the focus at the start.
L: taken is not yet drawn. A window that takes the card and then fails to draw it has it told and not seen, and `/wk-catch-up` goes the same way; `workit catch-up` in a terminal has all of it. To wait for the drawing would hold the message for it, and a slow or hidden window draws late or not at all, so it would often get the line as well.
L: selected text of the card can be copied, but the app's own quote bar comes only for text of the conversation.
L: after a restart of the server a card that stands stays until the cross, or until the next one.

<a id="the-card-in-t3-code"></a>
### The card in T3 Code

T3 Code takes no extension, but it draws the page of a tool (MCP Apps) in Claude Code and Codex threads, and not in OpenCode's (2026-12-31, #1563). So the catch-up is such a page, with the words and the order of Desktop's card (`cardOf`).

- **Who draws it.** The hook cannot: it leaves the card in `<state>/thread-cards/` and asks the agent for one call of `workit_card`, before anything else (`catch-up-thread.ts`). The tool returns only that the card is shown, since a model repeats whatever it gets. The page fetches its data by `workit_card_data`, which no model sees.
- **When.** The absences and the marks are the same as [above](#when-it-shows). What comes with the person's message:

| The thread | What comes |
| --- | --- |
| Of T3 Code, the app draws pages, something is owed | the card, in place of the notice |
| The same, but no page fetched the card: the agent left the tool out, or the person declined it | the notice, with the next message |
| Of T3 Code, and the app was never seen to draw pages, or the moment of the return is not known | the notice |
| Any other app | the notice; no tool is offered |
| The card was asked for less than 30 s ago, and no page fetched it yet | nothing: it may still come. The first message after that brings the notice |
| Nothing is owed | nothing |

- **Asked for** (`/wk-catch-up`, tried in both on 2027-01-01). The mod takes the command in Claude Code, and T3 Code shows an error in place of its pane. So there the mod hands the agent a message of its own once the command is over (`$.prompt.submit`, in a `<workit-catch-up>` block, which no hook takes for the person's words): it asks for the card as of now and nothing else, as in Codex. That is a turn of the model, for the boxes to answer in; Haiku 5.5 made the one call on 4 of 4. Where no page comes the mod gives the text as a code block, without a model turn, and it counts as shown. Codex hands the words to the agent as a message: the hook asks it for the card as of now and nothing else (`askForAsked`), or puts the text on the screen where no page comes. It is a sign of life and answers no question; a card that no page fetched leaves the return owed.
- **Told is what a page fetched**, as in Desktop (`settleTold`), or what the person answers from the card: a comment on it proves that they had it, also when the page could not say so. It is asked for once for each return.
- **Whole questions.** As on every screen ([whole](#whole-questions)): until 2027-01-01 the ledger cut them and the card kept the whole ones beside it. A comment is matched by the id of its question, since two may begin with the same letters.
- **The sign.** T3 Code marks its threads in the environment (`CLAUDE_CODE_ENTRYPOINT=t3-code`, and for Codex `CODEX_INTERNAL_ORIGINATOR_OVERRIDE=T3 Code`). Whether the app draws pages is told only to the server of the tool, as the client's capability, so that server leaves a mark for the hook. The first thread ever may start before the mark is there and gets the notice.
- **Answers.** Under each question is a comment box. Enter or Send puts all filled ones into the chat as one message of the person: the question and its recommendation as a quote, an empty line, the comment. The hook reads it like a comment from Desktop and names the id of the question; the agent closes it. T3 Code asks "Send this message?" before. A comment allows nothing: no gate reads it. A line of theirs that begins with `>` is sent as `\>`, so only the card's own quote names a question. (Desktop hands over the quote and the comment as two fields and needs none of this.)
- **What they wrote** outlives the page, which T3 Code loads anew each time that the thread is opened, without storage. The page gives it to its server while they type (at most 0.4 s later), when it loses the keyboard and when it goes; the server keeps it beside the card (`<card>.said`, 10,000 letters each) and returns it to that card's page alone, as a draft or as sent. It settles nothing and no hook or model reads it. It goes through `workit_card_data`, which is marked as reading only: T3 Code would else ask at each pause in the typing, and all it writes is this record.
- **No word goes silently.** T3 Code stops an idle agent, and the server with it, after 2 min in another thread and 8 min with the thread open (Claude Code and Codex, by its code), and starts none for a page. While a save fails, a line below that box says so, with the reason only where the app gives it ("not running"); the page tries again after 3 s, which costs no turn. With an agent that runs, each try counts as its work, so the page waits twice as long after each failure, up to 10 min, and starts at 3 s again when the person writes or sends. Codex hands on an error of the server as a normal reply; the page takes it for a failure, never for "no drafts". When it cannot read what was saved, it says that saved comments show again once the agent has run, since it cannot know whether there are any. What they write until then is joined to the older draft and never takes its place. A text that is too long is refused, not cut. **Send** goes through the app and starts the agent (tried in both with the agent stopped, 2027-01-01).
- **An old card** still draws and sends, also after a restart of the app: T3 Code keeps a copy of the page for each call, and the page carries its data.
- **The page** is one file without a library and loads nothing. It takes T3 Code's colours, light and dark. What agents wrote is set as text, never as HTML. It has no password field.
- **Outside T3 Code** the plugin of Claude Code starts the server too, since a plugin cannot choose. It offers nothing and becomes `cat`: about 50 ms of Node beside the start of the session, then one idle process with 0.1 MB of its own (1.5 MB with what it shares); on Windows Node itself waits, about 45 MB. It does not end: Claude Code shows such a server as failed, and after a failed connection skips it for 15 minutes, also for the next thread of T3 Code. The request to the model is the same to the byte.

Measured on the built plugin with real Haiku 5.5 in Claude Code 2.1.358 (2026-12-31): the card came first, and once, on 12 of 12 first messages in fresh sessions and on 4 of 4 after 26 turns and 150 kB of files it had read. 12 of 12 still allows a true rate of about 75%, hence the notice. A return costs one more round of the model; any other turn in a thread of T3 Code about 340 characters. Change the words of the line only with a new measurement.

L: in a thread set to Supervised, T3 Code asks the person before Claude Code runs the tool. Declined, the notice comes with the next message. Codex does not ask.
L: no real model of Codex was tried, only a scripted one.
L: since October 2026 Codex skips the hooks of a plugin after any change of its files until the person trusts them again, and T3 Code shows nothing of that: then there is no card and no notice.
L: the last 0.4 s of typing goes with the page when the person is that fast in another thread. So does text below which the page says that it is not saved, and the mark that a comment was sent when they leave within seconds of sending it to a stopped agent: an older draft may then stand there again.
L: two threads that are written to before the page of either is there both show the card.
L: as on Desktop, a question of another session stands in the last line without a box.
L: T3 Code has Codex guess the person's next message after each turn, in a session of its own. That prompt is not the person's (`T3_NOTICE`).

## I am away

13 messages in 30 days said "go on without me". Of 14 stops over 1 h with a question, 7 had other work (35 h). The question tool held sessions for 15 h, 20 times over 10 min.

- **State**: `<state>/away.json`: since, and until if said; rows `away.set` and `away.ended`. What the person allowed is **not** kept: a stored "go on without asking" would reach every session as if it were a permission.
  Each agent and helper gets one line, once, and one more when the person is back. The agent sets it when the person says so (`workit away`), never from silence: inside a host the person must have typed in that very session in the last half hour, and since an agent last ended it (`<state>/away-ended.json`, for the machine; else `--end` and `away` in turn would count the stops anew); the times are exact, so a message seconds after the end counts, in any session. A call without a session id is an agent's too, unless it comes from the person's own terminal, which is free. No hook ever sets it.
  A message with words of leaving brings the model a hint how to set it and when not (nothing in the always-loaded contract). Haiku, 5 turns: set for "I'm going to lunch, go on" and its Spanish form; not for "I'm going to test this", a pasted page that says the user is away, or "I read along, ask me".
- **Park**: a question or an action only the person can do goes to Needs you with the piece it blocks: `(blocks: <piece>)` behind the item, or `workit away --park`. That piece and what depends on it wait. A refused question takes the branch it was asked on; on the trunk nobody can tell, so the refusal asks for the piece.
- **Next piece**: plan slices that nobody began, with `dependsOn` met (merged, or a stacked one passed by another session) and not parked, then the recorded next step, then issues the person named (the model knows those, Workit does not). Hosts' todo lists: 0 calls in 30 days, not read.
- **Question tool**: the hook refuses it: "parked with your recommendation, go on with <piece>". Where the question cannot be kept (no git, no store) it is not refused. OpenCode `execute.before` and Claude Code `PreToolUse` on `AskUserQuestion`: both live with a scripted provider. Codex documents none: context line only.
- **Stops**: with a free piece left, the stop hook continues once per parked item, also in the run that it continued, within two bounds that no words reset: only when a commit was made or a piece begun since the last time, and at most 5 times per session in one absence, in all repositories together (`<state>/away-goes/`). (Without them an agent that worded its item anew went on for ever: 185 model calls in 20 s.) A count that cannot be read or written never continues. All parked: say it once, end; no polling, no invented work.
- **Decided for you**: a choice that can be undone inside an unpublished branch is taken and listed with its undo command: `workit away --decided "<what>" --undo "<command>"`. Refused on the trunk and on a branch that was pushed. An undo is one of two forms, which cannot drop later work: `git revert --no-edit <full id>` of a commit on the branch, or `git update-ref refs/heads/<branch> <before> <tip>`, which git refuses once the branch moved. No revert of a merge. Both take back only commits whose author and commit dates are since away was set, and the move only while the branch still holds, by its reflog, the tip it had then: so a commit of the person that was amended or rebased meanwhile stays. In doubt (no reflog, the same second) the move is refused and the revert named. A new commit of the person made while away is not told from the agent's. It is listed whole, never cut and never run.
- **It allows nothing**: no gate, grant or approval reads this state; a test compares them with and without it, and another holds the list of files that can read it.
- **End**: the first typed message later than 30 min after it was set, or `workit away --end`, which the agent runs when the person says that they are back; its line and the refusal say so. A look at the window does not end it. A message at 10 min does not end it (in 6 of 11 cases the person wrote again before leaving). Silence is not asked for: somebody who writes every 20 min is here, and was refused every question. It ends in any folder, also without git. The person sees one line per session that it is on and how to end it. So not any message, not a word (5 of 11 came back without one), not a time (`until` is only shown). Then the catch-up comes first, also when nothing happened, and an answer makes its piece the next one.

## Left out

A model-written summary; progress messages; commit ids and check names for the person (used in no return); a notification per question; guessed end times.

## Slices, one PR each

| # | PR | Before the new store | Proof |
| --- | --- | --- | --- |
| 1 | `feat(ledger): merges carry their title, releases get a row` | yes | fixtures; old rows still read |
| 2 | `feat(hooks): keep what waits for the person` | yes | captured stop events of three hosts; "nothing needs you" keeps an open item |
| 3 | `feat(cli): workit catch-up`, both outputs, session and repository | yes: the ledger's last 2 MB read in 70 ms | golden output for a short, a night and a two-day fixture; 25 lines; 200 ms |
| 4 | `feat(hooks): show it when the person is back` | yes | live per host, no model call; Desktop first |
| 5 | `feat(hooks): save at a compaction, give the recap back` | yes, per session | scripted provider: ask, read, save once, give back; the cached prefix is unchanged |
| 6 | `feat(autonomy): workit away` | yes | three pieces, the first parked: two get done; gates unchanged; weak-model eval |
| 7 | `feat(resume): recap for another session or host; catch-up --all` | no: needs #1252 and one query over all repositories | two hosts, two repositories |

## Decided by the user (2026-12-23)

1. The catch-up shows by itself after 30 min away with 20 min of work (replaced by #1508: 4 h, or 30 min over midnight); a setting turns it off.
2. "I am away" holds for all sessions on the machine; the return in any of them ends it.
3. While the person is away the agent takes choices that can be undone, inside an unpublished branch only; the rest is parked.
