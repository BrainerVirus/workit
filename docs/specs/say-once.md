# Said once: what Workit adds to a session

Status: proposed 2026-12-24. It changes the rule of [the working record](catch-up.md#questions-in-and-out): what waits for the person is said once and kept by Workit, and no note is sent twice.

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

1. **Said once.** An item goes under **Needs you** when it is new, or when its words, facts or recommendation change. An answer with nothing new has no list. All of them come only when the work stops because all that is left waits for the person, or when they ask.
2. **Workit has it.** The panel, `workit catch-up`, a handoff, the recap after a compaction and a new session show what is open, as before. A list that leaves an item out says nothing about it, nor does "nothing needs you".
3. **The agent hears of an item once.** At the person's next message it gets the id and the words of those it was not told of, and the ids alone of the others. After a compaction, a resume or an undo it gets all again.
4. **Closing.** The agent says which the message settled: a last line `Settled: a1b2c3`, read by the stop hook. Only an item that was open when the person last wrote can be closed so. `workit catch-up --done <id>` stays for the terminal and for facts. The question tool, a merge and a release close as before.
5. **Forgotten.** An item that nobody closed or repeated during 6 messages of the person goes to the count line, and the agent hears of it once, so that it can list it again. `--expired` lists it. Never silently away.

**Which rule a session knows.** The contract's text and the way its lists are read go together, by one mark of the session, set when it starts. A session without the mark began before this rule, or where Workit keeps nothing: it gets the old text ("repeating all that is still open") and its lists still hide what they leave out. Each item's row says under which rule it was asked, so every reader agrees.

**Notes.** One whose text the session's history still holds is not sent again. That is for notes that state something (the model of a spawn, the offer of old tasks, the switch after a usage limit), never for events ("the user is back"): the same words can be news.

## Left for later, by cost

1. Tool schemas for helpers: 1,000 helper sessions called the tools about 510 times, nearly all of them to record a finding or to report as a worker. Offer a helper only those two.
2. The CLI's lines while a check starts, waits or queues (187,000 tokens in helpers, more than all lists): shorter, and the advice once per session.
3. The sentence before each update: fewer updates already bring fewer; a short form from the second on needs a try with a weak model, which may answer it.
4. Standing orders: a change sends all orders since the start again, not only the new one.
