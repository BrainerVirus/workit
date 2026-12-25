# Requests: what the person asks for is taken down

Status: slice 1 of [#1367](https://github.com/BrainerVirus/workit/issues/1367), 2026-12-24. Off by default and silent: it writes rows that
only `workit requests` shows. A week of real use decides whether the rest (states from facts, the panel's tab, catch-up, handoff) follows:
90% of the requests taken down, under 10% too many.

## Rule

1. **Beside the session.** At each message the person types in a lead session, a small model of the same provider reads it. No turn, no session,
   no title, no notice, no word in the main context. The prompt never waits for it.
2. **Code decides, not the model.** It answers `Asked: "…" | title`, `Changed [id]: "…" | title` or `Dropped [id]: "…" | title`, one line each, or `NONE`. A line counts only
   when its quote stands in the person's own words, in one piece and whole words, and its id was given to it. What is stored is the person's
   spelling, never the model's. Other lines are left out and counted (`refused`).
   The model corrects typing while it copies, so a quote may differ from the message by a slip in a word (`hooks/requests-proof.ts`): one letter from 4 letters on, two from 8 on, two swapped ones in a shorter word, a space lost or
   put in, an article more or less for every four words; the start of a word and the order stay. A word that turns the sense (not, never, no, only, nunca, sin, …) and everything with a digit must be there exactly, and one word alone is never matched
   loosely. Limit: two real words a letter apart with the same start ("form" and "from") pass for one, and what is kept is what the person typed.
   **What is kept is the whole sentence**, with the quote as its marked part (bold on a terminal, else between »«), so that no word that turns or limits it is lost, however it is written ("avoid", "instead of", "dnt", "…, never for guests"). No list of words
   decides that. A sentence ends at `!`, `?`, `;`, `…`, a full stop before a space, or a line break; never at a comma, a colon or an "and". A quote over two sentences keeps both. The nearest line above that ends with a colon, with no blank line between, is put
   before it (80 letters at most): "never do these:" over a list. Of a sentence over 300 letters a window of 300 is kept, on whole words, two thirds of the room before the quote, with `…` where it is cut. A request joins an open one only when the sentence and the part are both alike.
   Limits: a "not" or a condition in another sentence, or in a run without punctuation outside the window, and a heading without a colon or behind a blank line, are not kept with it; `--review` shows the whole message. Lines are longer than the request alone.
   Looking for a quote with slips ends after 50 ms for a whole answer; words of more than 40 letters and quotes of more than 80 words count only as they stand.
   **The title** (60 letters at most) names the thing that the line is about, also when the words only say "it", and never what to do with it. It is the model's, is marked so in `workit requests`, stands in the same file as the person's words and goes with them.
   It is left out when it begins with an action ("remove …"), repeats the words, or has a word that stands neither in the message nor in the open requests, small ones like "of" aside. So a thing that only the agent's answer names gets no title.
3. **Nothing from a paste.** Pasted blocks that the host marks, fenced code and lines that start with `>` are cut out before the call; `[pasted text]`
   stands in their place. So the model cannot take a request from them. A message that is only a paste is not read.
4. **Each message once, in order.** It waits as a ledger row until it is read. One reader per session, over all processes and plugin instances.
5. **A failure is silent in the session, never in `workit requests`.** No answer in 30 s, an error, an answer in no known form or one that Workit cannot take stores no request, and
   leaves a row that says why. The message is tried again, three times at most and within a day; `--review` then shows it as not read. After a used-up limit nothing is
   tried for 15 minutes, and that try does not count. **On OpenCode all that waits is read by itself**, without the next message: after a failure 65 seconds
   later and then every 5 minutes; where a reading ends without a row (the host does not answer, a reader died with its claim) or 10 were read in one run, after 15 seconds first. The same goes on until a limit or a bound
   ends. A message given up after its three tries no longer holds up those behind it, and what waits from before a restart is read 15 seconds after the start. Only a session that the host does not tell of is left after three looks.
   On Claude Code nothing begins it by itself: there a message that waits is read at the person's next one. The host has 5 seconds for each of its own answers, and the prompt waits one second at most for the agent's last answer.
   When the plugin is unloaded, nothing is read or tried again: no call to the model and no new try. An answer under way is still taken down. What was typed is kept in the ledger, also while the host has not told yet
   whose session it is (asked when the message is typed) and also when it is typed during the unload; the next start reads it.
   The unload ends once that is written, after one second at most (a normal answer of the host took 300 ms), and does not wait for the small model. While something is not kept yet the reason says that it is lost, from before that
   wait on, so an unload that is cut off names it too; once nothing is open the earlier reason stands again.
6. **In doubt two.** A request that says the same as an open one joins it (`hooks/needs-likeness.ts`). Words that say nothing alone ("fix it") never do;
   `--review` shows the whole message beside them.
7. **Never another provider, never paid for free.** The model is one of the session's provider; after [the session went on with another model](smart-breaks.md#before-a-usage-limit), of that one's, which has the conversation by then. Where the session's model is free, one that costs is not used,
   also when it is named.
8. **No word in the ledger.** It has no erase, so its rows hold ids, state, time and links. The person's words are files that can be erased ([below](#what-is-sent-and-what-is-kept)).
9. **A filter for secrets, as a help.** A message that may hold one is neither read nor kept, only the fact that there was one (`talksOfSecret`): words for a password, a key or
   a pin in English, Spanish and Portuguese and near spellings of them, a number of 4 to 8 digits beside "code" or "pin", "user / value", twelve or more plain words in a
   row. So is the message after one that was held back. A reply to an answer that asks for a secret (`askedFor`) is read without what may be the value, which becomes `[...]`
   (`hooks/requests-asked.ts`): digits, mixed words, what stands behind "is", "es" or ":". A reply of one or two words, and one where nobody can tell the value from the rest, is held back as a whole;
   `workit requests --review` names it. With a password, which can be any words, that is often so ("it should be blue"). "The code" alone, or beside words of programming, is a program's: such a reply is read, and only what looks like a login code is cut out.
   A code is one to log in with by its own words (verification, SMS, 6-digit, by mail) or when the answer asks to type it. The small model is told to answer nothing for
   a message with a secret. **This is no guarantee**: no list knows every way to write a password. On this repository's 1,187 commit titles it holds back 11.
10. **Undone is undone.** When the person takes a message back, what it asked goes, and what it changed or dropped is as it was. By the message's id, or on Claude Code, which tells none, by its words; never by its time.

## Not read

The setting off, a slash command, a `!` line, a subagent, `claude -p` and the SDK, a schedule, another session's message, a message without own words, and a
provider without a named small model. None of them has a row.

`opencode run` sends the same event as a typed message and nothing in it says so. So the first message of an OpenCode session waits, in memory and with what the
agent had said before it, until a screen has shown the session (`time.viewed`, set when its first run ends) or a second message comes. Limits: a restart before that loses it ([limits](#limits)), and a script
that writes twice into one session is read.

`workit requests` and `workit doctor` (row `requests`) say why nothing is read: off, no small model for the last session's provider and what to set, a limit and until
when, a bound, why the last reading or the last three failed, that the host did not answer, that the ledger cannot be read or written, or that a message waits for more than a minute: whether it is being read, waits behind one that is, or its reading never ended
(its reader left its claim for more than a minute). Only a reason that still holds is named: a failed reading only while its message waits, or for a day once it was tried three times; a used-up limit only until it ends.

## Model

| Provider | Small model without a setting |
| --- | --- |
| `anthropic` (Claude Code, OpenCode) | `claude-haiku-5-5` |
| `claude-agent` (OpenCode) | `haiku` |
| any other | none: off, until `requestsModels` names one |

On OpenCode the host must list the model for that provider. A session on the default model names none: there the model of its last answer counts, and before one the host's default.
A model that Workit has marked as out of its usage limit (`core/model-fallback.ts`) is not asked before its reset (`hooks/requests-ask.ts`); the messages wait, a day at most. On Claude Code a session on a model that is not Anthropic's (a gateway) is not read.

```json
{ "requests": "silent", "requestsModels": { "openai": "<a small model of that provider>" } }
```

## What is sent and what is kept

- **Sent**, to the session's own provider with the session's own login: the person's own words (3,000 characters at most, the start and the end of a longer
  one), the open requests (20 at most, 120 characters each and as many of the sentence around it, also those of other sessions in the repository) and the last 600 characters of the agent's last answer.
- **It is no new exposure**: the session sends the same message to the same provider. What is new is what Workit keeps.
- **Kept in the ledger**, for good: that there was a message or a request, its id, state, time and session. No word, and no id made from the words.
- **Kept in files**, `<state>/requests/<repository>/`, on this machine, readable by the user alone (0700, 0600): a message for 14 days; the words of a request for as long as it is
  open and 14 days after it is closed. A file has its end from the start and loses it only once the ledger has the open request, so a crash leaves none without one. The end is
  carried out in all repositories when a session starts, at each kept message, and by `workit gc`, `workit requests` and `workit doctor`; until then nothing shows it. When a repository is gone, its words go too.
- **Erased**: `workit requests --forget` at once, in all repositories of this machine; `--forget <id>` the words of one request and of the messages it stood in; `requests: off` all
  of it, at the next message or `workit requests`. Only a `config.json` that says `off` erases: with a damaged one nothing is read and nothing is erased.
- **Without the key** nothing is read either, and what was kept stays until its end: messages and closed requests 14 days, open requests then too, 90 days after their last change. `workit requests`
  says so. Where `<state>/requests` is a link, all is erased at its target, and `--forget` says when it could not. A row whose words are gone reads "(erased)".
- Sent and kept are masked first, as needs you is (`redactProse`): tokens, passwords, keys, e-mail addresses, codes in links. That finds what looks like a secret and no more: the rule "in doubt hold back" is the filter's alone, since the mask is all of Workit's. The mask goes by what speaks for a value: an assignment, a quote
  or a word that looks like a secret is masked anywhere; a plain word behind "password" or "pin" only where the sentence hands it over ("the password is hunter"); behind "token" or "key" a plain word stays,
  since a machine makes those. The password beside a login ("user ana, password hunter") is handed over too. So "the password hunter works" shows its word. Of 112 neutral sentences written after
  the rule it changes none (39 before), of 1,203 commit titles 2 (7 before).
- **Cost**: about 560 tokens in and 150 out per message, $0.00013 at the list price of Haiku 5.5 (36 readings, 2026-12-24); since 2026-12-25 the instruction is about 170 tokens longer, by its letters, and each line has a title (not measured); the person's plan or key pays it.
- Bounds: 40 readings in an hour per session, 300 in a day per repository; the rest waits. A reading that the ledger takes no row for (a full disk) counts for these and for the three tries too, in the
  memory of the process that made it; once the ledger takes rows again the message may be tried anew, and the calls still count.

## Rows

| Row | Fields |
| --- | --- |
| `request.message` | `message` (its id, and the name of its file); `withheld` when it may hold a secret (`talk`), or is beside one (`near`) |
| `request.asked` | `item` (its id, and the name of its file), `message`; `again` when it joined an open one |
| `request.changed`, `request.dropped` | `item`, `message`; `how: "cli"` for `--drop` |
| `request.read` | `message`, `how` (`read` or `failed`), `why` (`limit`, `slow`, `error`, `nonsense`, `broken`: Workit could not take the answer), `refused` |
| `request.undone` | `message`: every row of that message no longer counts |

They are no steps of the work: `ledger list`, the handoff and the catch-up leave them out. `readRequests` in `requests.ts` gives each request as id, words, state
and where it came from, the shape the tab "Your requests" takes. Its states are `asked` and `dropped` until slice 2 reads the others from facts.

## Hosts

| | How |
| --- | --- |
| Claude Code | the plugin's mod: `prompt.submit` with `origin` `composer` or `bridge`, `$.model.complete`; `bin/workit-hook.mjs` keeps the rows and tells where `config.json` is, since a mod cannot load `node:` modules. Off costs one such process per session and one read of the file per message. Undo: at the next typed message, what a rewind left of the transcript, by the words of the messages that went (`session.load` would tell it at once, but is not in every version). Claude Code 2.1.288 does not load the mod at all: it has no `process.hookEnv`, without which a mod cannot find its own folder. There nothing is read, and the prompt hook says so in `workit requests` and `workit doctor`; 2.1.358 loads it |
| OpenCode | `ctx.experimental.generate.text` with the model named, after the `prompt` hook returned. It takes no system text and no limit on the answer; a host without it reads nothing. Undo: `v2/undo.ts`, one listener for all that an undo changes: the events `session.revert.staged`, `cleared` and `committed`, since the terminal app commits one before it sends the next message, and `session.revert` at the prompt |
| Codex | none: it has no call beside the session |

## Numbers (2026-12-24)

Invented cases (approvals, remarks, pastes, three languages, changes, several in one), typed into Claude Code 2.1.358 with the built plugin and real Haiku 5.5; the main
turn was answered by a script. Two requests in one line count as one found and one missed.

| Set | Found | Too many | From a paste | Words changed |
| --- | --- | --- | --- | --- |
| First instruction: 45 cases, 47 requests | 44 (94%) | 3 (6%) | 0 | 0 |
| First instruction, a reviewer's own cases | 17 of 20 (85%) | not counted here | | |
| Today's instruction, a reviewer's own cases | 26 of 29 (90%) | 0 | | |
| Today's instruction: 18 new cases, 24 requests | 24 (100%) | 1 (4%) | 0 | 0 |
| Today's instruction: 18 more, held back until the end, 26 requests | 25 (96%) | 2 (7%) | 0 | 0 |

- The two new sets are of the kinds that the reviewer found weak: two requests in one sentence, a new one inside a correction, "go ahead", "forget it". Nothing was
  changed between them. The 45 cases were not run again with today's instruction.
- Missed in the last: "forget what i said about the font", which drops an open item. Too many: "tell me what broke", "give me the prices", "send me the file".
- The person who wrote the instruction wrote these cases, so expect less in real use. Not tried: long sessions, other small models, OpenCode Desktop.
- After the last set the instruction got two more rules, for a secret and for an item that is taken back. Four more turns: two take-backs became `Dropped`, two messages with a hidden
  secret gave nothing. The sets were not run again.
- Undo live on OpenCode 2.6.7 with a scripted provider: 8 of 8 over its API, 5 of 5 with `/undo` in the terminal, and a redo kept the request.
- Live with a scripted provider: OpenCode 2.6.7 (headless, quick messages, a command), Claude Code (quick messages, a marked paste, `claude -p`, `/rewind`); one real
  message through `claude-agent`.

### Second instruction (2026-12-25)

The first day of real use: 18 of 22 wishes, none invented. Missed were questions, rules for the work and two quotes with corrected typing. For the second instruction somebody who had not seen it wrote 56 messages with their truth, in English and
Spanish: many typos, several wishes in one, replies to a quote, pictures, praise, questions, rules, changes and drops. Real Haiku through OpenCode's own call and the real code, one run each; a script matched the lines with the truth.

| Set | Found | Too many |
| --- | --- | --- |
| Tuning half, first instruction with the new proof | 26 of 28 (93%) | 0 |
| Tuning half, second instruction | 28 of 28 (100%) | 0 |
| Unseen half, run once | 27 of 28 (96%) | 1 of 28 lines (4%) |
| Tuning half and 6 messages that only show somebody else's text, after the review | 29 of 29 (100%) | 0 |

- Missed: a complaint about a password reset mail. The filter for secrets held it back, so the model never saw it. Too many: the yes itself, in "yes, turn it on, but only if ...".
- Nothing was invented, no line lacked its proof, and 27 of the 28 lines had a title.
- After that run a review changed the instruction (titles name a thing; text that the person only shows is not theirs) and the code (the whole sentence is kept). The unseen half was not run again, so its numbers are of the version before. The six
  messages were written by the one who wrote the instruction. 20 of the 29 lines had a title: the stricter rule leaves out more.
- Known fault: a colleague's chat pasted without a mark ("Carla wrote in the chat: ...", in Spanish) still gave three requests that are not the person's: with it and one more such message the tuning half stands at 29 of 29 found and 3 of 32 lines too many (9%). One more example in the instruction did not change it and was left out again.
- With 28 wishes one miss is 3.6 points, and one run says little about the next.
- The first instruction found more here than in real use, so this set is easier than the person's own messages. Expect less there.

## Limits

- On OpenCode two messages are lost when the plugin is unloaded. One whose session the host does not tell about in time: `workit requests` says so until the next message is read. And **the first one of a session that no screen
  has shown**, which waits in memory for its whole first run: `opencode run` sends the same. So it is not written at once, since each script's prompt would leave a row in a ledger that cannot be erased, and its words on the disk
  whenever the run is killed before they could be taken back; and its loss is not said, since each script's run would leave that notice though nothing of the person's was lost. A crash or a kill says nothing of either.
- On Claude Code an undo counts at the person's next message, is not seen across a restart, and finds a message by its words, so not one whose words were erased; there `--drop` is the way.
- OpenCode does not mark pasted text. There only code fences and `>` lines are cut out; for other pastes the instructions to the model are the only guard.
- The small model does not know the work: it can take a follow-up as something new.
- OpenCode's call is marked experimental. Whether a provider's own bill shows it apart is not known; the session's cost does not have it.
