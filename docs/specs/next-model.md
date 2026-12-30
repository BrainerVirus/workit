# The next model at a usage limit

Status: built for OpenCode. The setting is `models.whenUsedUp` ([configuration](../guides/configuration.md#usage-limit-fallback)). It was a part of the spec of `workit breaks`, which is gone since 5.1 (#1511).

A subscription's window (5 hours, a week) ends in the middle of the work, and the compaction needs the model too. With
`models.whenUsedUp: "auto"` the session tidies up while it still can, goes on with the next model of `models.lead` that has room, and comes
back after the reset. Code: [`next-model.ts`](../../packages/workit-core/src/next-model.ts), `v2/model-next.ts`, `v2/model-usage.ts`.

## What a plugin can read (tried on 2.6.7)

An isolated server, scripted providers that sent the providers' own names of headers and frames, a login that is none. No real subscription was asked: that real answers carry the same fields is inferred.

| Provider | The used part of the window |
| --- | --- |
| `claude-agent` | Yes: `native.rateLimit` of `session.step.ended`, with `unifiedWindows.five_hour` and `.seven_day` (`utilization` 0 to 1, `resetsAt`). It comes from Claude Code's own `rate_limit_event`, from the first answer on and after each change; an answer without it changed nothing. It is stored with the message too |
| `openai`, a login with ChatGPT | Yes: the websocket is its default transport, and the hook `experimental.ws.receive` sees the frame `codex.rate_limits` (`used_percent`, `window_minutes`, `reset_at`). Over HTTP the hook `http.response` sees the `x-codex-primary-*` and `-secondary-*` headers |
| `anthropic` and any other over HTTP | `http.response` sees every header, `anthropic-ratelimit-unified-*` too. Not used: with an API key there is no such window |
| OpenCode Go, its budgets | No: `GET /api/experimental/usage/limits` knows them, but the plugin's context has no call for it, and the server's password is not Workit's to read. Only the part after the limit works there |

Nothing is asked for it: the numbers come with answers that the session gets anyway. `http.response` hands a plugin the request too, with its login; Workit looks at the headers of the answer alone.

## What `switchModel` does (tried on 2.6.7)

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

## What another provider gets (tried on 2.6.7)

OpenCode keeps its own record of the session and writes it anew for each provider. Read in its code, then tried with two scripted providers, Anthropic messages and OpenAI responses over HTTP, both strict about signatures, ids and pairs of call and result:
a history with a tool call, a thinking block and an image went on in both directions, and back on the first one.

| Part | On the other provider |
| --- | --- |
| Texts, images | as they are |
| Tool calls and results | complete, in pairs, with the ids of the first provider |
| Thinking | not sent to these two; its signature or encrypted part never leaves its provider. Back on the first model it is there again |
| `claude-agent` to `openai` and back | texts and image went over; the way back is the checkpoint above. A tool call was not in that trial |

An image for a model that takes none, a PDF and the ChatGPT websocket were not tried across providers.

## What happens

- **The whole conversation goes to the next model's provider**, tool results and images with it, and a model that is paid per use costs money. The setting, the line of `ask` and the command say so. When a model got it and gave no answer, the line names that one too.
- **Near** is 90% of a window up to a day and 97% of a week or a month. A provider says a part and no number of tokens, so the room for one compaction and its answer is a guess on the safe side; one large turn can still jump over it.
- **Then once**, when the session has more than 137,500 tokens: a compaction before the next request, also in the middle of a run. Once per limit, also when it fails or the server crashes, since it is written down before it begins, and never two within ten minutes. This is the only compaction that Workit starts; [when a long session compacts](after-compaction.md) is the host's own setting.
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

## Proof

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

## Other hosts

No other host lets a session go on with another provider's model: there the line that names the next model stays.
