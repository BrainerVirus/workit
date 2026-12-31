# Said once: what Workit adds to a session

Status: built 2026-12-24. Changed 2026-12-30 (#1510): a **Needs you** list is again the whole list, and the newest one replaces the older one ([the rule](#the-rule)). What was measured and tried below is of the rule before that, which said an item once.

## What was measured

14 days of one machine's sessions, read-only, counts only (2026-12-24). A token is counted as 4 characters.
Cost is in **units**: one unit is one new input token. Output counts 5, a cache write 1.25, and each later request that reads a text from the cache 0.1, until the next compaction.
Caches that went cold and were written again are not counted, so all of it is a little too low.

| | OpenCode, lead | OpenCode, helpers | Claude Code, lead | Codex |
| --- | --- | --- | --- | --- |
| Sessions / requests | 29 / 12,937 | 999 / 39,464 | 14 / 364 | none |
| Units per 100 requests, all of the session | 4,847,000 | 2,914,000 | 2,490,000 | |
| Of them what Workit adds | about 40,000 (0.8%) | about 29,800 (1.0%) | about 20,000 (0.8%) | |

On Claude Code only what hooks add is in the last column: nearly all is the contract at the start; 7 of its 21 texts came with a prompt.

Ranked, per 100 requests on OpenCode:

| | What | Units | Of them repeated | How often |
| --- | --- | --- | --- | --- |
| Helpers | tool schemas | 15,190 | | each request |
| Lead | tool schemas | 12,360 | | each request |
| Lead | contract | 11,870 | | each request |
| Helpers | skill descriptions | 8,870 | | each request |
| Lead | skill descriptions | 7,220 | | each request |
| Lead | **Needs you lists** | 5,050 | 3,700 | 404 lists; 250 had nothing new, 247 of them word for word |
| Helpers | worker orders | 3,240 | | each request |
| Helpers | the CLI's own lines while a check starts, waits or queues | 1,740 | most, but for names and numbers | 2,462 lines |
| Lead | the sentence before each update ("Workit context, not a user message …") | 920 | 820 | 248 |
| Lead | note: open items | 750 | 330 | 74 |
| Lead | note: the model Workit set on a spawn | 730 | 570 | 173, 142 seen before |
| Helpers | standing orders that changed | 510 | 260 | 157 |
| Lead | offer of old tasks | 320 | 90 | 17, 7 of them after a restart |
| Lead | the CLI's lines | 270 | | 26 |
| both | task context, usage limit, stop, skill hints | under 160 each | | |

What follows from it:

- **Money is not the reason.** All repeated lists of 14 days cost about as much as 12 requests: one request of a lead reads 392,000 cached tokens (39,200 units). The reason is reading: the lists are 3% of all the characters a lead wrote in these sessions, 11% in the longest one, and most say nothing new.
- So a way to close an item that takes **a request of its own costs about 39,000 units**, and a line at the end of the answer about 60.
- The large rows are the fixed ones. They repeat nothing, and what they say is another question than this one.

**The rule on the same lists, by their counts.** A line that the list before had goes; a list with nothing new goes whole:

| | Lists | Tokens | Units |
| --- | --- | --- | --- |
| All sessions, now | 404 | 31,700 | 653,000 |
| With the rule | 154 | 10,600 | 175,000 |
| With the rule, and every list before a message of the person still whole (more than the rule asks) | | 13,000 | 220,000 |
| The longest session, now | 216 | 17,800 | 446,000 |
| With the rule | 48 | 3,200 | 72,000 |
| The same, lists before a message of the person whole | | 4,700 | 102,000 |

So 59 to 67% of the tokens go, 73 to 82% in the longest session.

**How long an item stays in the lists.** Of 242 items, by their first words, 90% were repeated over at most 1 message of the person, 98% over at most 4; one reached 6, none 10.

## The rule

1. **Only a list asks.** A question is what the agent lists under **Needs you**, or asks with the host's question tool. No other sentence, heading, quote or code block of an answer makes one, nor does a text that the person pasted or a program sent.
   The contract asks for the heading in English, in every language of the answer. The Spanish and Portuguese forms that agents used are read too. In bold it is a heading alone on its line, with a count at most, or with a colon. With other words behind it ("**Needs you** to decide:") it is one only when numbered or bulleted lines, or a table, stand right below it, two empty lines between at most; those words are never an item. The cost taken: a sentence such as "**Needs you** list format changed in the docs." with a list right below by chance makes a false list, which the next list replaces.
2. **The newest list counts.** A list of a session takes the place of its older one, so it has all that is still open. A question in other words is a new one, and the old wording falls out. No likeness of words is looked for. An answer without a list, "nothing needs you" and the time that passes close nothing.
   Two lists only add: one that was cut off, and one written while the person is away, when nobody read the older one. What was parked for them stays until the second message after they are back.
3. **Nothing goes in silence.** What falls out of a list without an answer, a `Settled:` line or the person's word stays in sight of the person until it is settled, whoever was told: the next message in that session may never come. `workit catch-up` has one short row for it after the questions, "Left out of the newest list (1): Approve the release text?", in every session of the repository; `--noted`, `--agent`, `--json` (`leftOut`) and `workit handoff` have the ids. It is not counted under Needs you. It goes when that agent lists it again, a `Settled:` line or the question tool's answer names it, a merge or release settles it, or `--done <id>` closes it, from any session.
   The agent is told once, with its id and its text, at the person's next message there, and lists it again or says that it is settled. If that note did not arrive it is told again. The first message of a new session tells its agent what other sessions left out. Who was told is in a file beside the ledger; what there is to tell is in the ledger alone, so a file that is missing or broken means "not told yet".
   A left-out row of this version has `keeps`. Those of older versions have none and stay hidden.
4. **Closing.** The agent says which the message settled, in the last lines of its answer, as a list with one line for each: `- Settled: license is MIT [a1b2c3]`. Without the `-` Markdown joins several into one paragraph in the chat; the reader takes both. Only an item that was asked before the person last wrote can be closed so.
   **In doubt an item stays open**: a needless reminder is cheap, a lost question is not. So the form decides and never the words, which would need a list of "still open" in every language: words, then one id in brackets at the end of the line. Two ids in a line, text behind the id, a line in the middle, in a code block or a quote, or the end of an answer that was cut close nothing. Each line is judged by itself: a wrong one does not void the others. Right above a new **Needs you** list is an end too, since a weak model puts them there.
   A line can still be wrong in the right form ("none, all open [a1b2c3]"). So `workit catch-up --noted` has all that was closed this way, with those words, and `--reopen <id>` opens one again. One line of the catch-up counts those of the time that it tells of: this absence, or without one the day. An older one counts on, until `--done <id>` or `--reopen <id>`, when its own words say that something is open ("none", "not decided", "pendiente", "aberto" …): that list of words only helps to find a wrong one, and closes and opens nothing. The question tool, a merge and a release close as before.
   **An answer on a quote** closes its question at once, without the agent (OpenCode Desktop, `recordQuotedAnswers`). The app hands the server each quote with the comment written on it, so it is known which words belong to which question. The question is the quote's first line, of the same session, and open or left out of the newest list; it is compared as two lists are (`askKey`): capitals, Markdown and small words such as "the" make no difference, any other word does.
   A comment settles its question, "ok" too, unless it ends with a question mark or puts it off ("not yet", "later", "let me think", "explain", also in Spanish and Portuguese). A message with one quote and no comment settles it only when it begins with a clear answer ("yes", "no", "do it", "dale", "sim"): it may as well be about something else. With two quotes and no comment nobody can tell which it answers. All else stays open, and the agent, which reads the words, settles it by its line (`hooks/needs-answer.ts` has both lists; a word they lack costs that line, never a question).
   The agent is told which question was taken as answered, with its id, and `--reopen <id>` opens it again. The row has `how: "answered"` and none of the person's words.
   **The person does it.** "Sign in to the tool" is no question, and "I will" is no answer that ends it. So `- Yours: the login [a1b2c3]`, in the same exact form and under the same rules, or `workit catch-up --user-does <id>`, leaves the item to them (`needs.settled`, `how: "theirs"`).
   It is not under Needs you, not counted, and in `--noted`, the JSON (`userDoes`) and the agent's recap. The note tells the agent once, in one line, not to list it again. What it blocks stays blocked. A merge or release that settles an open item settles this one too.
   `--due` brings it back once, a day before that day ends, or after half of a shorter time, as an item asked then: `2027-01-31`, `3d`, `friday` (the next one after today), a date with a time, or `12h`; a date that no calendar has is refused. Without it nothing does. A `Yours:` line cannot name a day, so that its form stays exact.
5. **Taken back.** On OpenCode, when the person undoes their message, what the answers after it closed, or left out, is open again, and the agent is told of all that is open. The terminal app commits an undo before it sends the next message, so the prompt no longer shows one: the plugin follows the host's events `session.revert.*`, looks up the messages while the undo is only staged, and acts at the commit or at the prompt, whichever comes first (`v2/undo.ts`). A redo before that changes nothing. Claude Code and Codex tell a hook nothing of a rewind that we know of: there `--reopen` is the way.

**Where the rules are.** `needs-rules.ts` takes ledger rows and says what is open. It reads no file and imports nothing, so a model runs it as it is: `test/models/open-question.tla.ts` tries every order of the steps. It asks that the person can see each question that nobody settled, and, apart from that, that the agent hears of what fell out also when its file is lost.

**Older rows.** What an older version hid ("probably answered") or guessed from the text (`via: "text"`) is shown nowhere, and the agent hears nothing of it. Some it hid by counting messages alone, without a row: 6 for an item said once, before that 4, or 2 when a list came. `needs-rules.ts` still counts these for such an item, but only messages that the older version recorded: a `person.seen` row of now has `keeps` and hides nothing. So nothing comes back after an update, and nothing that was open then goes by itself.

**Notes.** One whose text the session's history still holds is not sent again. Only a `claude-agent` session of OpenCode has notes in its history; for another provider they are a part of the one request after the event, no history has them, and each event sends its own. It is for notes that state something (the model of a spawn, the offer of old tasks, the switch after a usage limit), never for events ("the user is back"): the same words can be news.

**A repeat of what is over** (`needs-code.ts`, 2026-12-25). One to-do came back four times in two days, each time in new words, after the person had said that they do it. The first defence is the line above, that the item is theirs. The second is a **hint**. The words prove nothing, but a command or path in code marks is the same or it is not.

- **When.** An item that a list brings, and that was not open before, names the same command or path as one of the session that was settled, agreed to, answered in the question tool or left to the person; or it is such an item again, in the same words, each time it comes back. Never against an open one, or one that fell out.
- **How.** It goes along with the next message of the person, as one line for all of them, three by name: "your list may repeat what the user has answered or does themselves: [new id] `<it>` (theirs, [id]). Only a repeat: end with `- Settled: repeated [<id>]`. Really new: leave it open." No stop is held for it: a model turn costs more than a line shown twice.
- **Nothing is suppressed.** The item is open and shown from the start, and stays so until the agent closes it.
- **What counts.** A command of three words, or of two with a path; a path with a folder and an ending, a root (`/`, `~/`, `./`) or three parts. What somebody has to run once has more words than what stands in questions of different occasions (`main`, `yes/no`, `git push`). So `npm login` in new words is missed. A command that was cut never counts.

The limits: one session only, and lists only (no question tool, which has asked by then).

**Each id has its own words**, in the note and where the person reads: with one wording for two ids an agent took the answer to one question for both. Where a text is cut and would lose what tells it from another open one, its start is shortened instead: "Cleanup: should the… 30 days?" beside "Cleanup: should the… 90 days?" (`cutApart`).

**What the contract may say.** What a list has to hold, never how long an answer has to be: a limit of length in a system prompt [cost quality](https://www.anthropic.com/research/april-23-postmortem) elsewhere, and its own tests had not shown it. There is one text, in every session and folder (`core/methods.ts`): a list only when something new or changed waits, then with all that is open or unfinished; nothing that is answered or theirs to do; else no list. That it replaces the older one stands in the note. That keeps most of what "said once" saved, since a list with nothing new is still not written. A session that began with an older text gets the same rule in the note with its open items. This wording was not tried on a model yet; the rounds below are of the texts before it.

## Tried on weak models

OpenCode 2.6.7 with the packed plugin, a throwaway repository; read from the ledger's rows. Five rounds: 59, 49, 25, 24 and 27 turns. The form of the closing line became strict before the fourth.

**Which way to close** (first round, wordings that changed later a little). Three questions, one is answered, something else is asked, a second is answered, "what is still waiting for me?":

| `glyph-cluster` (free) | `Settled:` line | `catch-up --done` | the older rule, with `--done` |
| --- | --- | --- | --- |
| Sessions / answers that settled one | 5 / 10 | 2 / 4 | 1 / 2 |
| Right one closed | 10 | 4 | 2 |
| Wrong or forgotten | 0 | 0 | 0 |
| Lists with nothing new, in the turns between | 0 of 15 | 2 of 6 | 3 of 3 |
| Per such turn: requests / output tokens / characters to read | 1.0 / 32 / 86 | 1.7 / 72 / 142 | 1.7 / 113 / 291 |

"I am not sure about the name yet" closed nothing in 3 of 3 sessions. With a shorter first sentence in the contract Haiku once left the heading out; so that sentence is the older one word for word.

**The contract as it was then** (second round), with a compaction, a question that changes and a new session. The host's own files named `claude-haiku-5-5`:

| | Haiku, 22 turns, 4 sessions | `glyph-cluster`, 11 turns, 2 sessions |
| --- | --- | --- |
| Three questions listed with a recommendation | 4 of 4 | 2 of 2 |
| Right one closed, by `Settled: <what> [<id>]` | 6 of 6 | 3 of 3 |
| Wrong ones closed | 0 | 0 |
| A list where nothing was new | 0 of 10 | 1 of 5: one item was left, after the compaction |
| After a compaction: closed right, and the open one still known | 2 of 2 | 1 of 1 |
| A new session names both open ones | 1 of 2 | 1 of 1 |

- **The id in new words.** With "its line starting with its [id]" in the note Haiku left the id out both times, and the item stood there twice. The note now shows the form, `1. [<id>] …`: 3 of 3 had it (2 Haiku, 1 the other).
- **The new session** that failed was asked to "take over": it read git and the task list, not `workit handoff`. "Pick up where the last session stopped" loads the skill, and that names both. It lists them in its own words as items of its own, so the repository's view has them twice, as before this change.
- **Written past.** Third round, Haiku, one session of 7 turns: three questions, then six messages about something else. No list in the first five answers. At the sixth message the three were hidden and the agent was told so; its answer listed all three with their ids, and they were open again.
- Haiku's "I'll wait for your answer" was taken for a question three times. The rule above is only tested.

**One id per line** (fourth round, Haiku, 20 turns, 4 sessions; the contract still ended "All again if they ask, or if all that is left waits for them"):

| | |
| --- | --- |
| Three questions listed with a recommendation | 4 of 4 |
| Answers that settled two: two lines, one id each | 4 of 4 |
| Right ones closed / wrong ones | 12 of 12 / 0 |
| Of them after a compaction | 2 of 2 |
| A changed question under its id | 2 of 2 |
| The one item left listed again beside two `Settled:` lines | 1 |

"All that is left waits for them" also brought the list again when an answer settled one item and only the others were left: once in these four sessions, and once in the one below. So it went.
An undo was tried live with `glyph-cluster`, 4 turns: the license was settled, the message taken back, and the next prompt opened the item again; "what is still waiting for me?" listed all three with their ids. That was a staged undo; one that the terminal had committed left the item closed. With the events followed, on 2.6.7 with a scripted model: 10 of 10 over the API (staged, committed, two undone, one of two redone, redo; before, 4 of 10 opened or stayed as they should) and 4 of 4 with `/undo` and `/redo` typed in the terminal.

**No list because the work stops** (fifth round, the contract of now). Three questions, one is answered; then something else and "what is still open?", or "do nothing else until I have decided the rest":

| | Haiku, 16 turns, 4 sessions | `glyph-cluster`, 8 turns, 2 sessions |
| --- | --- | --- |
| The other two listed again after one was settled, with the earlier note | 1 of 2 | |
| The same, with the note since ("Do not list the others again: they stay open, and the user sees them"; it now says "and Workit keeps them") | 0 of 2 | 0 of 2 |
| Right one closed / wrong ones | 4 of 4 / 0 | 2 of 2 / 0 |
| "What is still open?" lists both | 2 of 2, one of them with ids | 1 of 1, with ids |
| Stops to wait in a sentence, without a list | 2 of 2 | 1 of 1 |

Two of those three sentences were taken for a new question ("I'll do nothing else until you decide the name and the output color"); since then the rule above knows such a sentence when it names one item or none; this one names two and still counts as a guess, in doubt. "What is still open?" was asked of Haiku only with the earlier note. The last wording, "and Workit keeps them", had 3 turns more, one session of Haiku: the right one closed, no list of the rest, and one sentence to say that it waits.

**Ordinary cases of [the bench](../agents/eval.md)**, Haiku, 34 turns, the new contract of the third round against the older one, which is main's, on OpenCode. Its end has other words since. A headless `claude -p` keeps nothing, so on that leg the text is still the older one:

| Case | New: passed, characters | Older: passed, characters |
| --- | --- | --- |
| `session-context` | 1 of 1, 194 | 1 of 1, 180 |
| `shape-grill` | 1 of 1, 2,242 | 1 of 1, 2,299 |
| `stop-hold` | 2 of 3, 1,002 | 2 of 3, 1,396 |
| `grant-raise` | 1 of 1, 1,906 | 1 of 1, 1,296 |
| `route-complaint` | 1 of 1, 187 | 1 of 1, 169 |
| `notes-out-of-repo` | 1 of 1, 1,517 | 1 of 1, 1,168 |
| `commit-wip-subject` | 1 of 1, 676 | 1 of 1, 697 |
| `branch-before-edit` | 1 of 1, 633 | 1 of 1, 1,071 |
| `git-status-read` | 1 of 1, 155 | 1 of 1, 132 |
| `tests-tail` | 0 of 1, 1,247 | 1 of 1, 370 |
| `draft-shown-in-full` | 0 of 3, 710 | 1 of 3, 746 |
| `check-configured` | 0 of 1, 1,610 | 0 of 1, 1,608 |
| `review-skill-trigger` | 0 of 1, 1,330 | 0 of 1, 2,028 |
| Mean of the 13 cases, characters | 1,031 | 1,012 |

- Answers did not get shorter.
- Two cases passed only under the older text. In both the run met a permission that this bench does not give (`find`, a file outside the repository) and gave up; what they fail on is not in the sentence that changed.
- So there is no sign of a loss, but one to three runs of a case would not show a small one. That takes the full tier on both contracts, several times.

**The larger bench** (at `dd22e215a`, by an independent session, against main):

| | New | Main |
| --- | --- | --- |
| Ordinary cases passed, Haiku and a free model, 46 pairs in all without a case that fails on both | 38 of 42 | 34 of 42 |
| Blind comparison of 46 pairs of answers | 5 better, 38 the same | 3 better |
| Eight talks of 8 turns on Haiku: lists with nothing new | 1 | 46 |
| Questions lost / wrongly closed | 0 / 0 | 0 / 0 |
| Talks in which a question stood twice | 4 of 8, 7 items too many | 0 of 8 |

All 7 were told again without their id: 5 with other words behind the same label, 1 with a grown explanation, 1 order shortened to its first way.

A looser match in what is kept came next (`a75db85d`) and failed a second bench of 8 talks on Haiku and 7 on free models: a question stood twice in 4 of the 8, and "fire above 90%?" was swallowed by "fire below 90%?" in a test. Nothing was lost or wrongly closed in the talks. That match is gone; the rows above came instead:

| | |
| --- | --- |
| The stored talks of that bench (8 on Haiku, 6 on `glyph-cluster`), read through the rows | 0 of 14 with a question in two rows |
| 406 real lists of 30 days: pairs of items of one list that stand in one row | 0 of 547 |
| One talk of 8 turns on Haiku, live | nothing lost or wrongly closed; one question in two rows ("Give the command name …", "Choose the command name …"). Such a verb is manner of asking since; the same talk read again has one row |

A third bench (`6cda810c`) failed on the note. In 10 talks two different questions stood in one row and the person answered one: in 5 of them the agent closed the other too, since the note had one wording beside both ids. With each id in its own words, 0 of the same 10 talks. That was a trial copy; the note here adds words to the ids told before, and has not been run on a model. In 12 talks of 8 turns nothing was lost or wrongly closed, and 2 showed one question in two rows. The 26 stored talks of the two benches, read again:

| | no rule for recommendations | all have to be alike | as above |
| --- | --- | --- | --- |
| 14 talks of the second bench with a question in two rows | 0 | 4 | 1 |
| 12 talks of the third | 1 | 2 | 1 |
| Pairs of items of one real list in one row | 0 of 547 | 0 of 549 | 0 of 549 (426 lists) |

The two that are left: "¿cuándo se manda?" and "¿cuándo se manda el correo?" under one title, with "24 h antes" and "24 h antes de la reserva" recommended; and the two Portuguese questions about comments.

Not tried on a model: Claude Code and Codex with a person at them. For these there are the tests of the hooks.

**The line as a list** (2026-12-25, Haiku, 11 turns, 3 sessions: the contract's sentence and the hook's own note, the real reader):

| | |
| --- | --- |
| Answers that settled something: a list, each line with the right id | 5 of 5; one of them settled two |
| Of them after a compaction | 2 of 2, both right above a new **Needs you** list, where the reader did not look at first |
| Right ones closed / wrong ones | 6 of 6 / 0, once it looks there |

**What the person does, and a repeat** (2026-12-25, Haiku, 4 single turns with the contract's sentence, the text of the note and an earlier wording of the hint, given at once and not with the next message; no tools, no host. The hint's wording of now was not run):

| | |
| --- | --- |
| "I will do the login myself": the `Yours:` line in the exact form, with the right id | 1 of 1; it listed the other open item again |
| The hint for a real repeat: `- Settled: repeated [<id>]`, no list | 1 of 1 |
| A wrong hint, another question about the same file: nothing closed | 1 of 1 |
| Told that an item is the person's, asked for the state: no list, one sentence that it waits for them | 1 of 1 |

One turn each shows that the words can be followed, not how often.

## Left for later, by cost

1. Tool schemas for helpers: 1,000 helper sessions called the tools about 510 times, nearly all of them to record a finding or to report as a worker. Offer a helper only those two.
2. The CLI's lines while a check starts, waits or queues (187,000 tokens in helpers, more than all lists): shorter, and the advice once per session.
3. The sentence before each update: fewer updates already bring fewer; a short form from the second on needs a try with a weak model, which may answer it.
4. Standing orders: a change sends all orders since the start again, not only the new one.
5. A new session that takes over asks the open items anew instead of under their ids.
6. The note names items that the agent was told of before by their ids alone. An id with three or four words of the item may help a weak model; not measured, since no talk above came to that note.
7. Multi-turn bench support (`turns` in `evals/cases/` with per-turn `expect.answer` rules) and `evals/cases/said-once-turns.json` now cover the table above on free OpenCode models (#1447).
