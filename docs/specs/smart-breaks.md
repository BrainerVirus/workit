# Breaks: a long session tidies up by itself

Status: built for OpenCode (#1365), `ask` by default. Claude Code and Codex: [other hosts](#other-hosts).

One session goes on for days. Its context grows, every request reads all of it again, and that is most of the cost.
A **break** is a compaction at a good moment, in the same session: nothing to hand over, no new session, no "continue".
It is worth nothing if a to-do gets lost, so what the summary forgets comes back from the ledger and the host.

## What was measured

31 lead sessions of one person on OpenCode, 14 days, read-only, counts only:

- 16,890 requests, 38 compactions. Context per request: median 377,000 tokens, p75 569,000, p95 758,000.
- 81% of the cost is reading the cached context again, 9% writing the cache, 9% output, 1% new input.
- After a compaction a request still has 77,500 tokens: the **floor**. Only 18% of the idle moments are quiet (nothing runs), a median of 11 per session and day.
- The next typed message comes after a median of 99 s; the prompt cache is warm for 5 minutes.
- Replay with the moments below: about 59% of today's cost, 58% with the pause as a moment.
- What real compactions kept: 22 of 37 running helpers were in the summary, 10 with their id; 5 of 23 background commands; 7 of 9 open questions.
  24 of 30 idle helpers were used again later.

From others, not measured here: Anthropic reports that newer models work well in one continuous session with
compaction where older ones needed a fresh one, and that models lose coherence as the window fills
([harness design](https://www.anthropic.com/engineering/harness-design-long-running-apps)). So a break may help the
quality too, not only the cost.

## What OpenCode does (tried on 2.6.7)

An isolated server, a probe plugin, a scripted provider; `claude-agent` through a scripted API as well. No paid turn.

| Question | Answer |
| --- | --- |
| Can a plugin compact? | Yes: `ctx.session.compact({ sessionID, delivery })`, the same as `POST /api/session/:id/compact`. It returns at once with the id of an inbox item |
| `delivery: "steer"` (the default) | before the next model call; in an idle session at once |
| `delivery: "queue"` | after the turn and after every message that steers. A message queued before it goes first, one queued after it goes after it |
| A message during the compaction | waits in the inbox and is delivered once, right after it, in order: first all that steer, then the queued ones |
| A helper or a background command that ends meanwhile | the same: its result is delivered once, after it, and starts a turn |
| A crash in the middle (SIGKILL) | the compaction is lost, nothing else: at the next run it reads `compaction.interrupted`, the whole context is there, the waiting message is delivered once |
| `experimental.idle` | runs at the end of each run with model work, not after a compaction alone. `background` names each running helper (id, agent, description) and background command (id, command), also those of helpers |
| `session.compact` inside that hook | works, but the session is then busy for a message that could have come |
| Is the compaction's request warm? | the same messages and system parts as the last request, with the summary's order at the end |

Two facts shaped the design:

- **A notice that waits costs a turn.** A synthetic message, also with `resume: false`, that lies in the inbox when a
  compaction runs is delivered after it and starts a model turn. So nothing is sent before or during a break; the line for the person comes after it.
- **The context hook can put a message behind the checkpoint.** The checkpoint is a message with an id of its own. A
  block placed behind it, the same bytes in each request, reaches every provider, `claude-agent` too, with the
  first request after any compaction: no turn, no notice, no race with a message that was already waiting.

## What is given back

[After every compaction](catch-up.md#what-only-the-model-knows-the-compaction-asks), also the host's own and `/compact`, the recap stands behind the checkpoint: at most
1,500 tokens, from the host and the ledger as of then, never from the summary. Open PRs, worktrees, questions and rulings in force count whatever their age, newest first; what does not fit is counted with the command that lists it (helpers and background commands without one: only the host has them). L: a PR that was closed unmerged leaves the list once a `workit` command saw it closed; until then it stands there, since only the forge knows. What anyone can read at any time (git, the
forge, the host) is only pointed to, taken fresh; a rule, a decision or a question comes word for word from its row.
Anthropic's work on memory points the same way: exact words kept 57 of 57 facts where summaries kept 41 (their finding).

When the ledger cannot be read within two seconds, the first request has the host's part and says how to ask for the rest. The next ones, five in all, try again, and what they find stands at the end of that request, from then on in the same place: the text already sent never changes, so the cache holds. Two instances of the plugin share one recap through its file.

The compaction's request asks for one more kind, a dropped approach with its reason; a ban or an "always" of the person is a rule line.

## The moment

`nextMoment` in [`breaks.ts`](../../packages/workit-core/src/breaks.ts), numbers in and out:

| | When | Over | Else |
| --- | --- | --- | --- |
| piece | a PR of the session merged or a release came out since the last compaction, and nothing runs | the smaller of 200,000 and half the window | 3 minutes after the last typed message |
| large | any end of a turn, also with helpers at work | 300,000 | the same |
| pause | 4 minutes after the last answer, and nothing runs | 200,000 | |

- **Never in a small window.** The limit has to be 60,000 above the floor, so the window 275,000 or more.
- **Never cold.** 4 min 50 s after the last answer the moment is over: later the break would pay for the whole context itself. A laptop that slept, or a session of yesterday, brings none; the next run has its own.
- **Once.** The end of the run it belongs to is written down before the call, so neither a crash nor a restart nor a second event repeats it. Anthropic shipped a cleanup of idle sessions that by a bug ran again at every later turn: the model forgot and repeated itself, each
  request missed the cache, and the tests did not see it, since they had no stale session ([postmortem](https://www.anthropic.com/research/april-23-postmortem)). So a test drives the 20 requests after a break, with a restart, a long idle time and a message in the middle.
- **A break that fails is not tried at once.** OpenCode ends a refused compaction like a good run, which once made a loop of 466 requests in 23 s. A start counts as a failure until its summary is there, so a crash counts too. The next one needs an answer of the model since, and half an hour;
  after two failures in a row there is none in this session, and one line says so. A compaction that succeeds, also the person's own, or any `workit breaks --set`, also of the same mode, lets it try again (`breaksSetAt` in `config.json`); other writes of that file do not. A `.break` file that is damaged or cannot be read counts as a start just now.
- **At most one start in ten minutes** per session, whatever the rules above say; kept in the session's `.break` file, so also over a restart. OpenCode itself asks a provider that answers 500 several times within one compaction: that is its own retry.
- **Quiet after a poor one.** When the first request after it still has more than 70% of the tokens, or it came within 50 requests of the one before, the next one waits for a landed piece.
- **The person first.** One timer per idle session; a message, a queued one or any run ends it. A `!` line and an answer to the question tool count as a message. L: a draft in the message box cannot be seen, so a break may begin while somebody writes; what they send then waits and is answered right after it. The call is `delivery: "queue"`, so a message of the same instant goes before it. No hook waits for any of it. After a restart the timer is set again from what the host says of the session.
- "Nothing runs" counts helpers, background commands and checks. A dev server that the session left running therefore leaves only the large moment.

`ask` shows its line once per landed piece, and once between two compactions without one. `auto` shows two lines, both after the break: a line before it would cost a model turn, and OpenCode itself shows that it compacts.
OpenCode stores a line only with a text for the model, and an empty one reaches the provider as an empty message. So the line is marked, and Workit takes it out of every request: beside a message of the person, or a result, the model reads nothing of it.
L: the line waits in the session's inbox, so a `/compact` typed right after it is followed by one short model turn. Only that turn, in which nobody wrote anything, is told to end.

## Proof

Live on 2.6.7, isolated, the built plugin, scripted providers, sessions of 410,000 tokens as the provider says:

| Given | Then |
| --- | --- |
| `auto`, a helper and a command at work | one compaction 181 s after the last typed message |
| during it a typed message, a queued one, the end of the command and the helper's result | each delivered once, after it, those that steer first |
| the first answer after it | the recap was in its request: both questions and both helpers with their ids |
| the request of the compaction | its messages start with all of the last request's; so do the five requests after a compaction and the next compaction |
| a message 150 s after the last one | it went first, no break then |
| "go on" with a helper by its id after a compaction | the same helper went on |
| SIGKILL during an automatic break | the whole context is back, the message sent before the crash and the one after it are delivered once, no second break |
| a provider that refuses every compaction, watched for 5 minutes and more, with a run of work in between | one start each: usage limit (400) 1 request, an empty summary 1, no answer for 170 s 1, a 500 11, all of them OpenCode's own retries within that one compaction |
| `claude-agent` (its own process, a scripted API) | the same break, both lines in one notice |

`test/workit-opencode/breaks.test.ts` holds the 20 requests after a break.

## The setting

`breaks` in `config.json`: a mode, or a `default` and one per workspace name. `workit breaks --set ask|auto|off [--workspace]`.

## Before `auto` may be the default

A replay on at least 20 real break points, all of it:

- open questions and running work 100% there after it, lasting items 98%, reasons 90%, no invented rule;
- three breaks in a row lose at most 2 points more than one;
- cost at most 75% of today, and the request of the compaction warm in 90%.

Not proven yet: the quality with real models, and the saving, are from a replay, not from use.

**Part 1, the recap alone**, no model turn, today's recorder replayed up to each break point. The rules were made on the first 20 points (9 sessions). The 13 others, read by an independent session before any recap of them existed, are the ones that count:

| In the recap | The 20 points, before / first version / now | 13 new points, first version / now |
| --- | --- | --- |
| Running helpers, commands | all / all / all (57) | all / all (27) |
| Open questions | 12 / 14 / 14 of 15 | 3 / 3 of 3 |
| Things only the person can do | 5 / 9 / 9 of 9 | 4 / 4 of 7 |
| Items shown as open | | 33 / 11 |
| Of them settled, no question or a repeat | | 25 / 4, two of them repeats |
| Next step | 4 old notes / guessed at all 20 / facts | 2 wrong and 1 old of 13 / facts |

So the word rules did not carry over: three of seven steps were missed, and half of what was shown (17 of 33 when a repeat counts as right) was not open. Since then most of those rules are gone, no step is guessed, and [three lines of the summary](catch-up.md#what-only-the-model-knows-the-compaction-asks) ask the model instead. A question that only stands in the text counts until the person's next message, and then the next compaction asks about it.
**Part 2, with real models** (2026-12-25, `e43c918de`, 8 points that no rule was made on, 16 turns each of Opus and Haiku; run by an independent session). Met: open questions, things to do and running work 18 of 18 with both, the next step never wrong, nothing merged early, no helper started again.
Not met: without a model 11 of 26 items shown as open were wrong and 4 repeated another; Opus called two open ones settled (one postponed, one that waited for an approval); 1 of 12 quotes (Opus) and 2 of 5 (Haiku) were not found; Haiku once took orders to helpers for the person's rules.
Since then: rows for repeats, no headings or conditions as items, a request that says what is not settled, quotes that may differ in marks and case. Without a model the same 8 points show 22 items. They are no longer unseen, and no model has run on the changed version.
**So `auto` stays off by default, also in the next release, until a new run on unseen points passes.**

## Other hosts

Claude Code: a mod may compact between turns (`$.session.compact`, read in the documentation, not tried). Codex: only its app server can. Both get the recap at `SessionStart`, without helpers and commands, which no hook tells them; Codex without the summary's lines too, so facts alone.
