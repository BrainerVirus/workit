# Breaks: a long session tidies up by itself

Status: built for OpenCode (#1365), `auto` by default (#1407). Claude Code and Codex: [other hosts](#other-hosts).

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

`ask` shows its line once per landed piece, and once between two compactions without one. `auto` shows three lines, and the first time in a person's setup a fourth that says why (`breaks-told` in the state folder), all after the break, each a row of its own as [at a limit](#before-a-usage-limit): a line before it would cost a model turn, and OpenCode itself shows that it compacts.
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
Nothing set is `auto`. What was set stays; a value or a file that cannot be read is `ask`, since somebody set something.

## Before a usage limit

A subscription's window (5 hours, a week) ends in the middle of the work, and the compaction needs the model too. With
`models.whenUsedUp: "auto"` the session tidies up while it still can, goes on with the next model of `models.lead` that has room, and comes
back after the reset. Code: [`breaks-limit.ts`](../../packages/workit-core/src/breaks-limit.ts), `v2/model-next.ts`, `v2/model-usage.ts`.

### What a plugin can read (tried on 2.6.7)

An isolated server, scripted providers that sent the providers' own names of headers and frames, a login that is none. No real subscription was asked: that real answers carry the same fields is inferred.

| Provider | The used part of the window |
| --- | --- |
| `claude-agent` | Yes: `native.rateLimit` of `session.step.ended`, with `unifiedWindows.five_hour` and `.seven_day` (`utilization` 0 to 1, `resetsAt`). It comes from Claude Code's own `rate_limit_event`, from the first answer on and after each change; an answer without it changed nothing. It is stored with the message too |
| `openai`, a login with ChatGPT | Yes: the websocket is its default transport, and the hook `experimental.ws.receive` sees the frame `codex.rate_limits` (`used_percent`, `window_minutes`, `reset_at`). Over HTTP the hook `http.response` sees the `x-codex-primary-*` and `-secondary-*` headers |
| `anthropic` and any other over HTTP | `http.response` sees every header, `anthropic-ratelimit-unified-*` too. Not used: with an API key there is no such window |
| OpenCode Go, its budgets | No: `GET /api/experimental/usage/limits` knows them, but the plugin's context has no call for it, and the server's password is not Workit's to read. Only the part after the limit works there |

Nothing is asked for it: the numbers come with answers that the session gets anyway. `http.response` hands a plugin the request too, with its login; Workit looks at the headers of the answer alone.

### What `switchModel` does (tried on 2.6.7)

| Question | Answer |
| --- | --- |
| In an idle session | from the next request on; the history goes along whole, and the stored `model-switched` is not sent to the model |
| During a model call | that call ends on the old model, the next one has the new |
| Between the tools of a run | the next step has the new model; messages that steer and queued ones wait and come once, in their order |
| Helpers | one at work keeps its model, its result comes once and is read by the new one; a helper launched later without a model of its own gets the new one |
| Variant | the one named in the call; without one the default, never the old one |
| The cache | cold: the new provider reads the whole context once |
| A smaller window | OpenCode compacts by itself on the new model before it goes on |
| `claude-agent` and back | it gets what happened meanwhile as a checkpoint in front of the next message |
| A model that is not there | the call succeeds and the next run fails, so Workit asks for the list of models first |
| The terminal app | shows the new model and sends it along with the next message; a model picked and not yet used wins at the next message (the last part read in its code). OpenCode Desktop was not tried |
| **The hook `retry`** | runs for a request that a limit refused. `switchModel` and `{ retry: true, delay: 0 }` in it: the same step goes on with the new model, the message was sent once, the run does not fail |
| `retry` of a compaction | asks the old model again, whatever the session's model is now: ten times in a row. So Workit never says it there |

### What another provider gets (tried on 2.6.7)

OpenCode keeps its own record of the session and writes it anew for each provider. Read in its code, then tried with two scripted providers, Anthropic messages and OpenAI responses over HTTP, both strict about signatures, ids and pairs of call and result:
a history with a tool call, a thinking block and an image went on in both directions, and back on the first one.

| Part | On the other provider |
| --- | --- |
| Texts, images | as they are |
| Tool calls and results | complete, in pairs, with the ids of the first provider |
| Thinking | not sent to these two; its signature or encrypted part never leaves its provider. Back on the first model it is there again |
| `claude-agent` to `openai` and back | texts and image went over; the way back is the checkpoint above. A tool call was not in that trial |

An image for a model that takes none, a PDF and the ChatGPT websocket were not tried across providers.

### What happens

- **The whole conversation goes to the next model's provider**, tool results and images with it, and a model that is paid per use costs money. The setting, the line of `ask` and the command say so. When a model got it and gave no answer, the line names that one too.
- **Near** is 90% of a window up to a day and 97% of a week or a month. A provider says a part and no number of tokens, so the room for one compaction and its answer is a guess on the safe side; one large turn can still jump over it.
- **Then once**, when the session has more than 137,500 tokens: a compaction before the next request, also in the middle of a run. The ceilings of the breaks hold, whatever `breaks` is set to.
- **At the limit**, not before, the session moves: the rest of the window is used. The next model is the first other one of `models.lead` that no mark of a limit blocks and OpenCode has, so never a provider that the person did not name. A session that reached the limit without a warning is tidied up right after its first answer there, when the new model's cache is warm.
- **Back** goes it to the model and variant it left, once that has no mark, no helper runs and nobody asked for anything for 4 min 50 s: the other model's cache is cold by then, so the way back costs nothing extra. L: in a session that never pauses it stays until it does.
- **Once each**: a model that refuses gets a mark or, for another fault, is left out until the session is back; there are never more changes without an answer than there are models. When none is left, one line says so, with the first reset; not at 91%, while this one still answers.
- **The person wins.** The session's file says which model Workit put it on, written before each change, so any other model is the person's, also after a restart: nothing moves it until its next limit. A pick while the old model still answers: when that one hits its limit, the
  request goes to the pick. A pick in the very moment of Workit's change is put back; the one request under way then may have gone to Workit's model. L: when they pick the very model that Workit chose, no event says so, and the session still goes back.
- **Said once.** What was not said yet is in the same file, so a crash, a compaction or the end of all models in the same run loses no line.
- **A restart** changes nothing: the way back is in a file beside the session's marker, written before the change. Where Workit keeps no such files (a repository it was never used in), it changes nothing and says nothing.
- A helper is never moved; the lead hears of its death as before.
- L: with extra usage switched on, a subscription refuses nothing at 100%, and the session stays.

`ask`, the default: one line with the choice, near the limit when there is much to carry over, else at it; never both. It names `/workit-next-model`, also in the command palette of the terminal app: what `auto` would do now, in this session and until this limit is over.
Near the limit it compacts now and goes on at the limit; at the limit it goes on at once with the run that failed, which starts a turn. Words behind it are the next message. With no limit near it changes nothing and says so. With no second model in `models.lead` one line names that setting. `off`: nothing.
Each line is for the person alone, comes when the run is over and starts no turn by itself. OpenCode Desktop draws one row for each and cuts the rest (105 letters in a window of 700 points), so a line has some 90, what matters first, with the names that the host shows; the question of `ask` has three rows. Several fold into "3 Notices" once the next message is there.
L: the line of `ask` waits in the session's inbox until the next message. When `/workit-next-model` without words behind it, or `/compact`, begins a compaction before that, OpenCode delivers the line after it and starts one short model turn, on the model that is nearly used up. The model is told to answer with one word, and the context is small by then.
A plugin has no call to take a waiting line back (2.6.7). Holding the compaction until the next message would read the whole context once more, and the limit could come before it.

**Work that must not go on with a weaker model** has no mark of its own yet. What there is: name in `models.lead` only models that are good enough, or set `whenUsedUp` to `ask` for that workspace.

### Proof

Live on 2.6.7, isolated, the built plugin, `claude-agent` over a scripted API and a scripted second provider:

| Given | Then |
| --- | --- |
| 92% of the 5 hours, 150,000 tokens | one compaction, then its line |
| the limit at the next message, one more queued behind it | both answered by the second model, each sent once, no failed run |
| a helper at work, SIGKILL of the server | the session is still on the second model, the helper goes on |
| the reset | back on the first model with its variant after the pause, one line; the next message there |
| `ask` | one line, no change; the run at the limit fails as before, with no second line; `/workit-next-model` then goes on with the second model |
| a pick of a third model while the first is asked and then refuses | the request goes to the pick, never to the second one |
| the second model answers 400, or the server is killed while it works | the line names who got the conversation, once, also after the restart |

`test/workit-opencode/next-model.test.ts` holds these and two windows, a refusing model, all used up, a change by hand.

## Before `auto` may be the default

What it is measured against: OpenCode compacts a full session by itself, at whatever moment that is. So a break must
lose nothing that this keeps. 8 points of 5 past talks that no earlier test used, the truth written before any run, 24 real
compactions (Haiku at 8 points, Opus at 4), by a session that did not build it:

| | OpenCode's own | `auto` |
| --- | --- | --- |
| Open questions, steps for the person, running work, next step, lasting rules still there | 55 of 55 | 55 of 55 |
| Wrongly called settled, started twice, merged early | 0 | 0 |
| The recap shows as open what is settled, or repeats a question (of 12) | 4 and 4 | 4 and 4 |

So it keeps as much, not more. What it brings is size: at all 8 points the next request was smaller than the one the person
really sent there (an estimate against a measured number).

**Three in a row.** With `auto` a session is tidied up again and again, so a summary is made of a summary. Three stretches of
past talks and a made-up one, 54 items written down before any run (rules, decisions with their reason, dropped approaches, wishes,
the next step), three tidy-ups against one at the end, Haiku on all four and Opus on two:

| | Items | Three by `auto` | One by OpenCode |
| --- | --- | --- | --- |
| Rules | 29 | 27 | 26 |
| Decisions with their reason | 27 | 26 | 23 |
| Dropped approaches | 8 | 7 | 7 |
| Wishes | 10 | 10 | 10 |
| Next step | 6 | 6 | 5, one changed |
| All | 80 | 76 (95%) | 71 (89%), one changed |

No lasting rule was lost that OpenCode's keeps. Each tidy-up also writes rules and decisions to the ledger, and one that the third
summary had lost came back that way. L: three, not ten; stretches of about 55,000 tokens, smaller than real ones; each run
once, so a difference of a few items is within chance; two of the three real stretches are of one talk.

| Point | State |
| --- | --- |
| Open questions and running work 100% there | Met at the 8 points above; 20 were asked for |
| Three breaks in a row lose at most 2 points more than one | Met: 5% lost against 10% |
| Lasting items 98%, reasons 90% | Rules 27 of 29, decisions with their reason 26 of 27; better than OpenCode's own, below 98% |
| No invented rule | Not met, in either: orders to helpers were told as rules of the person. Mended after it (["Whose rule"](catch-up.md#the-verb)), not measured again |
| Cost at most 75% of today | Met in the replay below; not measured in real use |
| The request of the compaction warm in 90% | The same bytes in the live runs; the part was not counted |

### The size to begin at

200,000 and 300,000 tokens are the limits for every model, also for one with a window of a million. A replay of 12,782
requests in 24 lead sessions of one person, 14 days, nearly all with that window, by the moments above:

| Landed piece or pause over / any end over | Cost of today | Breaks | Median context |
| --- | --- | --- | --- |
| 200,000 / 300,000 (now) | 53% to 61% | 111 to 133 | 166,000 to 187,000 |
| 300,000 / 400,000 | 61% to 66% | 70 to 76 | 206,000 to 219,000 |
| 400,000 / 500,000 | 68% to 72% | 43 to 46 | 245,000 to 260,000 |

The first number of each is with a recap of 1,500 tokens and one more request after it, the second with 40,000 tokens
read again and ten. L: some of these sessions ran with `auto` already, so "today" is lower than without it.
Not changed yet: 300,000 / 400,000 would take away more than a third of the breaks for 5 to 8 points of cost.

## Other hosts

No other host lets a session go on with another provider's model: there the line that names the next model stays.

Claude Code: a mod may compact between turns (`$.session.compact`, read in the documentation, not tried). Codex: only its app server can. Both get the recap at `SessionStart`, without helpers and commands, which no hook tells them.
