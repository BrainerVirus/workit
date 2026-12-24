# Breaks: a long session tidies up by itself

Status: in work (#1365). OpenCode only; Claude Code and Codex come later ([what the hosts allow](#other-hosts)).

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
