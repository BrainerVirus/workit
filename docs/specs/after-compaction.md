# After a compaction

Status: built for OpenCode, Claude Code and Codex. When a long session compacts is the host's own setting: Workit sets no size and starts none, except [before a usage limit](next-model.md).
Until 5.0 it did on OpenCode, at a moment of its own (`workit breaks`, #1365). That went with #1511: the smaller context brought the saving, not the moment, and the host's setting covers helpers too.

| Host | Setting |
| --- | --- |
| OpenCode | [`compaction.buffer`](https://opencode.ai/docs/compaction/): the part of the window kept free, or a number of tokens |
| Claude Code | [`autoCompactWindow`](https://code.claude.com/docs/en/settings-reference.md#autocompactwindow): a number of tokens |
| Codex | [`model_auto_compact_token_limit`](https://developers.openai.com/codex/config-reference): a number of tokens |

A summary forgets. In real compactions on OpenCode 22 of 37 running helpers were in it, 10 with their id; 5 of 23 background commands; 7 of 9 open questions. 24 of 30 idle helpers were used again later. So Workit adds two things to every compaction, whoever starts it: [what it asks of the summary](catch-up.md#what-only-the-model-knows-the-compaction-asks), and a recap after it.

## What OpenCode does (tried on 2.6.7)

An isolated server, a probe plugin, a scripted provider; `claude-agent` through a scripted API as well. No paid turn. Workit itself asks for a compaction only [before a usage limit](next-model.md).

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

Two facts shaped the recap:

- **A notice that waits costs a turn.** A synthetic message, also with `resume: false`, that lies in the inbox when a
  compaction runs is delivered after it and starts a model turn. So the recap is no message.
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

## A line for the person alone

OpenCode stores a line only with a text for the model, and an empty one reaches the provider as an empty message. So the line is marked (`v2/person-lines.ts`), and Workit takes it out of every request: beside a message of the person, or a result, the model reads nothing of it. Lines that 5.0 left in a session have the same mark.
L: the line waits in the session's inbox, so a `/compact` typed right after it is followed by one short model turn. Only that turn, in which nobody wrote anything, is told to end.

## Proof

Live on 2.6.7, isolated, scripted providers, sessions of 410,000 tokens as the provider says. The compaction was started by the plugin of that time; the host carries out each one the same way:

| Given | Then |
| --- | --- |
| during it a typed message, a queued one, the end of the command and the helper's result | each delivered once, after it, those that steer first |
| the first answer after it | the recap was in its request: both questions and both helpers with their ids |
| the request of the compaction | its messages start with all of the last request's; so do the five requests after a compaction and the next compaction |
| "go on" with a helper by its id after a compaction | the same helper went on |

`test/workit-opencode/after-compaction.test.ts` holds the 20 requests after one.

## Other hosts

Claude Code and Codex get the recap at `SessionStart`, without helpers and commands, which no hook tells them.
