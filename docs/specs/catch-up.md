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

**[Said once](say-once.md) holds and goes before this page**: since 2026-12-24 an item is said once and Workit keeps it. A list that leaves it out says nothing about it, nor does "nothing needs you".
Only a session that began before that, or works where Workit keeps nothing, still has the older rule: its lists repeat all, and what they leave out is **probably answered**, below.

| Way in | On 41 real asks in 180 answers read by hand | Verdict |
| --- | --- | --- |
| The host's question tool, seen by a hook | exact; 144 calls beside about 800 answers with an ask in the text | take it |
| A **Needs you** list at the end of an answer | 7 without any rule, 0 false; with the rule a weak model did 8 of 8 short turns right | **main way** |
| Asking sentences found in the text | 34, 2 false (fresh sample: 10 of 14, 0 false) | fallback, marked `?` |
| A verb the agent calls | one tool call each, and easily forgotten | only to close or correct |

**What counts as an asking sentence.** A direct question near the end, or an order or a wait in the main clause ("tell me which", "I need your approval", "once you approve it, I publish it").
Not: a relative or conditional clause, quoted words, a sentence about the list itself, "as you decided"; and in an answer that says of the whole that nothing needs the person, only a direct question or a plain order ("I need your approval to …", "tell me which").
Measured on 6,110 answers without a list (one machine, read by the author of the change): 1,231 guesses before, 1,270 after. 117 went, of them about 24 real asks, most in a relative clause ("the next step, which needs you to …")
or a wait in other words ("when you say so, it goes up"); 156 came, nearly all real ("once it's done, tell me"). Wrong among 80 statements drawn at random: 13 before, 6 after.

The rule (about 60 tokens of standing text): when something new waits for the person, end with **Needs you**, one numbered line each with
`(I recommend: …)`, once. The heading stays English, the items do not. (The older rule: when something waits, and repeat all that is still open.)

Out: the person agreed to it in the panel, or [answered it with a quote](#a-quote-that-answers); the agent's `Settled:` line; [a recorded decision](#a-recorded-decision) with its words; the question tool returned an answer; a fact settles it (merged, released); the person does it themselves (`--user-does <id>`, [say-once.md](say-once.md#the-rule)); or `--done <id>`. An id, not a position: another answer may have moved it.
In between, under the older rule: **probably answered**, below. Without a message of the person since it was last asked, what a newer list leaves out stays open, since a missed line would close a real question.
A line that starts with an item's id is that item, in whatever words: reworded without it, one to-do became two (five in one evening). The note asks for the id; without it only nearly the same words count, below.
On OpenCode every answer of the run is read, not only the last. An item with a command in a code block below it keeps the first line of that block.

**The note.** When the person writes, the agent gets the open items with their ids, quoted as its own earlier words (at most 10 lines and 200 tokens, 4,000 tokens in a session): close what is done, the rest stays open.
Only when the open set changed since the last note, a `?` item is about to expire, or the agent lost the note (a compaction, a resume, an undo).

**Expiry.** A `?` item that no answer repeats during two messages of the person is hidden at the next one, never lost: `workit catch-up` counts those,
`--expired` lists them, `--done` takes their ids.

**Probably answered** (sessions of the older rule alone). Agents rarely close what was answered in the chat: in one real panel 8 of 9 items were. That rule asks them to repeat all that is open, so what a list leaves out **after the person wrote** is hidden too (`needs.settled`, `how: "left"`):

- One message, then a list without the item: hidden. "Nothing needs you" is weaker proof and needs two messages: it often came while the person only said "I am busy". An answer with neither changes nothing.
- Without a message in between nothing changes (in real lists 4 of 6 items vanished so, at least one still open). A background result, a relayed message and a pasted text alone are none; the first message after `workit away` parked an item is none either: it was not read yet.
- Hidden means: not under Needs you in the panel, the terminal, the notes and recaps to the agent and away's list. One line counts it, `--expired` lists it, `--done` closes it. The agent hears of it once, also when the session's 4,000 tokens of notes are used up (then one line with the ids); a line with its words or its id opens it again, with its old recommendation.
- Only a whole list under the agent's own heading hides: "Needs you", also in Spanish or Portuguese. One under "Decisions for you" or "Questions" adds and hides nothing.
- An answer that was cut off (OpenCode: `finish: "length"`, an error, an abort) adds and hides nothing; with the message that goes on it is one list, also with OpenCode's own message about the limit between them; any other one keeps them two. An item that was cut and is written anew counts once. One of which nobody can tell how it goes on (the rest starts with "Continuing:"; a line break there means that it had ended) is dropped, and that list hides nothing. Claude Code sends no `Stop` for a turn that an API error or the output limit ended (`StopFailure`, not read), and its `Stop` does not say whether an earlier message of the turn was cut. Codex's `Stop` has the last message and no word on how it ended: a cut list there counts as whole.
- **One question in new words is one item**, with or without a message in between: when a whole "Needs you" list leaves an open item out and brings a new one that says nearly the same, the new words take its place under the same id (`needs-likeness.ts`).
  Nearly the same is strict, since a wrong match melts two questions: what is asked must be the same word for word, but for how it begins ("Should I", "ok to"), articles, "now" (also "as soon as it passes review", "without waiting for" for "ahead of") and a last "s". A sentence that explains ("It's shared, …") may go, but not come: a new one may say another place or thing.
  The new words are compared with the item's first ones too, so that one id cannot go from question to question. Other words bring their own recommendation or none, also behind the id. `--expired` lists the earlier words under the item (`before: …`). Items side by side in one list stay apart, and each new one takes one old one at most.
  Measured on 913 real lists of one machine: of 466 pairs of an item that went and one that came, 1 counts as one, rightly; none of 303 pairs that stood side by side, nor any of 680 made from 245 real items with a word changed or a condition added. So most rewordings still show twice, until the person writes or the agent uses the id.
- A list that only repeats writes no ledger row: the session's small file beside its marker has when that was. A stop on a ledger of 43 MB takes 2 to 7% longer.
- **Items of 4.0 and 4.1.** A repeated item left no trace there, so the proof is weaker: hidden when a later list of the session and two messages came after it, or four messages. What is first asked in the last answer stays; one that the last answers only repeated may be hidden by mistake (7 of 1,598 in the replay below). The agent hears of these once too, at its next message, so it can list them again.

Measured on past sessions of one machine (read by the author of the change), before other headings and cut answers stopped hiding, which can only hide less. Of all hidden items a random 60 were read in full, then in the sessions whose agents know the rule each hidden one that was neither reworded nor quoted by the person (106 of 228).
5 of the 228 were still open when hidden and 2 are unclear (2 to 3%); 4 of the 5 were listed again an answer or two later. With "nothing needs you" believed after one message there were 3 more.
For old rows, in 188 moments of those sessions: 0.7% hidden by mistake, 90% of the stale ones gone. In three real ledgers, without what was closed by hand: 83 open before, 9 after, and all 74 hidden ones had later been closed by hand.

<a id="a-quote-that-answers"></a>
**A quote that answers** (#1433, `hooks/needs-quoted.ts`). The person quotes an open question, or a line of one of its choices ("- A: …"), and writes "yeah" below it. The panel has their words about a second after the message arrived, without Agree. The end of that turn settles the question
(`needs.settled`, `how: "said"`, with the message's id), unless the agent asks it again, names its id, or ends with a sentence that may be about it: "which one, A or B?", "I'll wait for your answer". What the answer does not say counts for nothing, and the agent is asked for nothing: the note, the contract and the chat stay as they were.

- **Which question.** The quote has the question's own words, four or more of them, or is a line of a lettered choice that only this question offers, in an answer that asked it. Marks, spaces and line breaks do not count. A code block, a pasted text, and what the app says was quoted from a file or a terminal are no quotes.
- **What is an answer.** The item is a question, and the words below the quote begin with yes or no, name a choice ("b", "op a", "v2"), or say the question's own verb ("remove them"). Not with a question mark in them, nor with a word such as later, wait, why, first, not sure or "I will". "Yeah" to a choice between two needs a recommendation, or the line of one of them. Two questions in one quote take a plain "yes to all".
  Lists of words cannot be avoided here: "later", "okay I will" and "show it to me" are as short as "yeah". They only make it stricter: a language or a word that they lack leaves the question open.
- **In doubt** the row has the person's words and keeps its buttons, until the turn is over. Then it waits as before.
- **Nothing is lost.** The person's words are in no file: the panel has them in memory for that turn. A message in the queue changes nothing until it arrives; one that is taken back, or a run that was stopped or failed, leaves the question open. `--expired` lists what was settled so, `--reopen` opens it, and so does an undo of the message.
- **Hosts.** Claude Code and Codex settle by the question's own words at the end of the turn. The line of a choice needs the text of the answers, which only OpenCode gives.

Measured on past sessions of one machine (read only, by the author of the change): 69 lead sessions with a quote, 625 such messages, 1,180 quotes, 911 of them from an answer of the agent. 206 quoted an answer that had asked something still open; all of them were read.

| Of the 206, the quote has | Quotes | What stood below it |
| --- | --- | --- |
| words of the question or its recommendation | 134 | mostly an answer; about one in four asks back, puts it off or says something else |
| other words, and that answer asked one thing | 28 | 9 are answers to it, 19 are about something else |
| other words, and it asked several | 44 | nobody could tell which |

So "it is the only open question of that answer" is no proof and is not used: two of three would be wrong. In a replay of all 625 messages the rule finds 67 answers. Read one by one, 66 are, and one cannot be told from its words; the agent asked none of them again before the next message.
It is narrow: of the 206 it is sure of 50, and about as many real answers stay open as before. The words were chosen on these same messages, so on others it may do worse.

<a id="a-recorded-decision"></a>
**A recorded decision** (`catch-up-decided.ts`). `workit_decision` (its `presented` or `choice`), `workit task decision` and `workit ledger decision` settle an open question of the same session that they say in [nearly the same words](#questions-in-and-out) (`sameQuestion`), alone or as one of the questions in them, if the person wrote since it was asked.
Not a decider's own call (`--by decider`), nor a helper's. Of 55 decisions recorded with the tool on that machine 5 match an item of the two days before, all rightly; of 251 with the CLI none. One that sums up several questions in its own words settles nothing.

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

`workit catch-up [--session <id> | --repo | --all] [--agent] [--since <time>] [--expired] [--done <id>] [--user-does <id> [--due <day>]] [--reopen <id>] [--json]`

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
| Order | needs you, done, running, trouble, next, decided for you | (after a compaction: below) next, open questions, last request, rules, decisions and lessons, running, dirty paths, failed |
| Detail | plain words, at most a PR number | ids, paths, commands, commits |
| Size | 25 lines, 300 tokens | 4 KB (1,200 tokens) in a new session or host; 4.4 KB (1,500 tokens) after a compaction |
| Language | labels in the configured locale, items as written | as recorded |
| By itself | first typed message after 30 min with 20 min of work or news (below); a session opens | after a compaction, a switch of agent or model, in a new session |

**After a compaction** the summary is there, and it forgets: of 37 running helpers it named 22, 10 with their id ([smart-breaks.md](smart-breaks.md)). So the recap has, each from the host or the ledger as of then, never retold:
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
| OpenCode Desktop (2.6.7) | the same message: tried, **one line shows**; a click and then pointing at it shows the rest, or [the panel](#the-panel-in-opencode-desktop) all of it. So the first line has the absence, the first thing that waits and the number of new results. Two notices side by side, such as OpenCode's own "Instructions updated" after a restart, fold into "2 Notices" |
| Codex | `systemMessage`: documented, not tried |

**When it shows (slice 4).** At the first typed message after 30 min without one in any session of the repository, when the agent worked 20 min of them, or a PR merged, a release came out or a question was added in them (a guess alone is not enough, nor a question within 10 min of the person's last message: it was probably read): the session's own view, or the
repository's when only others have such news. The model gets one line that says so. One file per absence makes it show once, whichever session, plugin instance or restarted host comes first.
Work is the time from step to step with at most 30 min between, and the time a check ran; a longer gap is none. It ends where the machine or, on OpenCode, the server started again. A message that waits behind a run, or arrives during one, gets it after the next tool: sent at once it could cost a model call; after ten minutes of waiting it is dropped.
Running has only the checks and helpers there, not the background commands: those are in SQLite, and a prompt waits for no database.
Running has one line a piece (branch): the check that runs in it, else its helper; the agent's recap has all of them. The trunk is no piece.
Trouble ends with a newer pass of the same check, or with a review of the same kind that comes after it in the way the merge gate orders them (the same function: not by the session that failed it on that commit or wrote it), with its merge, a closed PR or a deleted branch, whichever session did it. A result for another commit than the branch's last one changes nothing.
No trouble does not mean that the gate lets it merge. It reads more than a prompt can wait for: a failed review still counts there after a rebase, an amended message or an empty commit, and a pass by a session that Workit did not issue does not.
<a id="a-helper-that-died"></a>
**A helper that died** (#1387). A helper whose run an error ended stands under Trouble, and so in the panel's **Now**, with the title that its lead gave it and the host's reason: one row a helper, however often it fails.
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
What it left is in the list of what has not landed, which never came from Running, and so is the recap after a compaction. All that reads Running gets truer by it: Now and its count, the text and `--json`, the line on the absence ("The agent stopped at …"), a failed check of its branch (no longer held back for an hour as part of work at hand, and "nothing is running on it") and "ready to merge". A tidy-up asks only for running checks.
At work is also a helper that is idle itself while a command in the background, or a helper of its own, goes on: OpenCode's plugin stamps each beside it (`a-<helper>+<work>`), and drops that half a second after the end, since the end wakes the helper. Claude Code lists what runs without its owner: with a command in that list, or when the helper launched helpers, it shows as before, for 30 min after its last step or until the lead's turn ends with nothing at work.
**Who may be in its place.** A second helper is often sent into the worktree of one that is done, and no row says so before its first commit. OpenCode's plugin records the start with its `WORKTREE:` line at once. Claude Code writes a new agent down only after its start, so the first tool call that a hook sees records it (`a-<agent>+place` says that it was looked up).
Until then, and for one that has no such line, nobody knows where it works: while one like that is at work in the family of a lead, the finished pieces of that lead show as before, for 30 min after their last step. An end that Workit 4.3.0 or older stamped (`idle - -`, now `idle - whole`) says nothing of what goes on beside it, so it gets the old rule too.
`catch-up-helpers.test.ts` has a table of the ways in which a helper starts: in none does a piece that somebody works in show for less time than before.
Between `helper.started` and the first `busy` stamp the start is the newer word, so it shows. With no stamp, or one that cannot be read, it shows for 30 min after its last step. A helper that a usage limit ended is over too, and the limit is told on its own.
**Other sessions.** One window shows the catch-up, so its last line says what waits in the others: "2 more wait in another session: “Which color for the door?”". A session is named by the first words of its first question, since Workit knows no title of it; two are named, the rest counted. It counts questions: one that two of them ask with the same recommendation, or that stands above already with it, is one (`isSameAsk`; "merge it?" is another thing in each). Only questions that are no guess, of sessions that the person typed in within 14 days, so none of a helper. It does not count into Needs you, and has a row without buttons in the panel and the last line of the band.
At the person's next message in such a session it shows its own open questions, once, also right after the other window: nobody told them there. So each question stands in full in one window: also a window that shows the view of the whole repository, having no news of its own, has only the line for it, and the line goes once the person typed in that session since they are back. What is asked there later is named again. A session that never asked, or asks only a `?`, shows nothing, and so does one where they typed since.
Past 300 ms it shows nothing, and it does not come back for that absence. `workit catch-up --set off` turns it off. Measured on a ledger of 43 MB at load 11 to 15: 60 of 60 shown, about 120 ms more on Node;
nothing to show costs 0 to 4 ms.

### The band in Claude Code

The plugin's mod draws the catch-up above the prompt, from the tabs of [the panel](catch-up-panel.md) (`personTabs`): the sentence on the absence, Needs you first, then the others as far as the rows reach, then how many are left, a button and `/workit-catch-up`.
Both open all of it in the host's pane, as of now, which scrolls and which Escape closes. No model call.

- **Big** at the return: at most 14 rows, two less than the host gives, and half of the screen. **Small** is one row with the absence and the counts: by its button and by the person's next message. "Open" makes it big again. The buttons: a click, or Ctrl+X, Tab, Enter.
- **No close**, as in OpenCode: the small row stays in that session, since it costs one row, and goes by itself when nothing is left, with `/clear`, with the session, or at the end of the next turn once `catchUp` is `off`. The host's `[-]` hides the band of all plugins.
- **Newest.** After each turn, and only while there is a band, a process of the plugin's own reads the same absence anew. Small stays small. Of two reads the one asked for last stands, whichever ends first.
- **Said once.** When the band can be seen, the `systemMessage` is one line: the absence, the first thing that waits, how much is new (the number of What's new). Else it is all of it, as before.
- **Nothing gets lost.** A hook cannot ask the host whether a band shows. So the mod says it at each message (`shows`, the host's process, the time), and the prompt hook believes only a word of the same process and of the last 30 s. No word, `shows: false` or a damaged file: the whole text.
  The mod takes what the hook left in any case. With nothing to draw (an absence with commits alone), no data, or a band that went out of sight meanwhile, it prints the whole text into the conversation: in doubt twice, never nowhere.
  A message from the phone (Remote Control) is read there, so the mod says `shows: false` for it. The prompt does not wait for the mod: a word that comes too late shows the whole text.
- **The way of the data.** Two small files in the plugin's data folder ([file-locations.md](../agents/file-locations.md#state-markers)). The hook leaves the absence and the text; the mod empties that file and asks `bin/workit-hook.mjs` (event `WorkitCatchUp`) for the tabs, which can cost a `git` call, so the prompt does not pay for it.
- **Not taken over from the panel**: Agree, Reply, Undo and the other buttons that write into the message.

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

### The panel in OpenCode Desktop

All of the catch-up, above the message box, as soon as the message is sent: a `./gui-experimental` part of the plugin that the app asks the person to enable, and again after each change of its files.
How it looks, its tabs, its small bar, its quotes and links, and what the app's window API can do: [catch-up-panel.md](catch-up-panel.md). Here is what it is built on:

- **Data, no words.** The message carries `metadata.workitCatchUp`, which the model does not get: a `version`, the sentence on the absence, the words of its buttons and `tabs` with `items`. They are built from the state of the text (`personTabs`), but not shortened to 25 lines: at most 30 items a tab and 48 KB, the rest counted.
  The part draws them as text only. New content needs no new file; a test holds the hash of the files, so a change that asks everybody again is a decision.
- **What it does not know shows nothing.** Another version, damaged data, an app without the part, a part that is off: the line alone.
- **The line in the conversation stays** beside the panel: a part cannot hide a notice, and the server cannot know whether the part is on.
- **Who can send one.** Of the messages only a synthetic one brings a panel, not a prompt with the same field. Whoever can call the server's own signed-in API, a plugin too, can send it: the same reach as the one line.
- **Colors.** Always the app's own; no choice of its own (decided by the user, 2026-12-24). Words have the app's strong text color, notes and states its weaker ones, as in its own todo list.

## I am away

13 messages in 30 days said "go on without me". Of 14 stops over 1 h with a question, 7 had other work (35 h). The question tool held sessions for 15 h, 20 times over 10 min.

- **State**: `<state>/away.json`: since, and until if said; rows `away.set` and `away.ended`. What the person allowed is **not** kept: a stored "go on without asking" would reach every session as if it were a permission.
  Each agent and helper gets one line, once, and one more when the person is back. The agent sets it when the person says so (`workit away`), never from silence: inside a host the person must have typed in that very session in the last half hour, and since an agent last ended it (`<state>/away-ended.json`, for the machine; else `--end` and `away` in turn would count the stops anew); the times are exact, so a message seconds after the end counts, in any session. A call without a session id is an agent's too, unless it comes from the person's own terminal, which is free. No hook ever sets it.
  A message with words of leaving brings the model a hint how to set it and when not (nothing in the always-loaded contract). Haiku, 5 turns: set for "I'm going to lunch, go on" and its Spanish form; not for "I'm going to test this", a pasted page that says the user is away, or "I read along, ask me".
- **Park**: a question or an action only the person can do goes to Needs you with the piece it blocks: `(blocks: <piece>)` behind the item, or `workit away --park`. That piece and what depends on it wait. A refused question takes the branch it was asked on; on the trunk nobody can tell, so the refusal asks for the piece.
- **Next piece**: plan slices that nobody began, with `dependsOn` met (merged, or a stacked one passed by another session) and not parked, then the recorded next step, then issues the person named (the model knows those, Workit does not). Hosts' todo lists: 0 calls in 30 days, not read.
- **Question tool**: the hook refuses it: "parked with your recommendation, go on with <piece>". Where the question cannot be kept (no git, no store) it is not refused. OpenCode `execute.before` and Claude Code `PreToolUse` on `AskUserQuestion`: both live with a scripted provider. Codex documents none: context line only.
- **Stops**: with a free piece left, the stop hook continues once per parked item, also in the run that it continued, within two bounds that no words reset: only when a commit was made or a piece begun since the last time, and at most 5 times per session in one absence, in all repositories together (`<state>/away-goes/`). (Without them an agent that worded its item anew went on for ever: 185 model calls in 20 s.) A guessed `?` never continues, nor does a count that cannot be read or written. All parked: say it once, end; no polling, no invented work.
- **Decided for you**: a choice that can be undone inside an unpublished branch is taken and listed with its undo command: `workit away --decided "<what>" --undo "<command>"`. Refused on the trunk and on a branch that was pushed. An undo is one of two forms, which cannot drop later work: `git revert --no-edit <full id>` of a commit on the branch, or `git update-ref refs/heads/<branch> <before> <tip>`, which git refuses once the branch moved. No revert of a merge. Both take back only commits whose author and commit dates are since away was set, and the move only while the branch still holds, by its reflog, the tip it had then: so a commit of the person that was amended or rebased meanwhile stays. In doubt (no reflog, the same second) the move is refused and the revert named. A new commit of the person made while away is not told from the agent's. It is listed whole, never cut and never run.
- **It allows nothing**: no gate, grant or approval reads this state; a test compares them with and without it, and another holds the list of files that can read it.
- **End**: the first typed message later than 30 min after it was set, or `workit away --end`, which the agent runs when the person says that they are back; its line and the refusal say so. A message at 10 min does not end it (in 6 of 11 cases the person wrote again before leaving). Silence is not asked for: somebody who writes every 20 min is here, and was refused every question. It ends in any folder, also without git. The person sees one line per session that it is on and how to end it. So not any message, not a word (5 of 11 came back without one), not a time (`until` is only shown). Then the catch-up comes first, also when nothing happened, and an answer makes its piece the next one.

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

1. The catch-up shows by itself after 30 min away with 20 min of work; a setting turns it off.
2. "I am away" holds for all sessions on the machine; the return in any of them ends it.
3. While the person is away the agent takes choices that can be undone, inside an unpublished branch only; the rest is parked.
