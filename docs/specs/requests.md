# Requests: what the person asks for is taken down

Status: slice 1 of [#1367](https://github.com/BrainerVirus/workit/issues/1367), 2026-12-24. Off by default and silent: it writes rows that
only `workit requests` shows. A week of real use decides whether the rest (states from facts, the panel's tab, catch-up, handoff) follows:
90% of the requests taken down, under 10% too many.

## Rule

1. **Beside the session.** At each message the person types in a lead session, a small model of the same provider reads it. No turn, no session,
   no title, no notice, no word in the main context. The prompt never waits for it.
2. **Code decides, not the model.** It answers `Asked: "…"`, `Changed [id]: "…"` or `Dropped [id]: "…"`, one line each, or `NONE`. A line counts only
   when its quote stands in the person's own words, in one piece and whole words, and its id was given to it. What is stored is the person's
   spelling, never the model's. Other lines are left out and counted (`refused`).
3. **Nothing from a paste.** Pasted blocks that the host marks, fenced code and lines that start with `>` are cut out before the call; `[pasted text]`
   stands in their place. So the model cannot take a request from them. A message that is only a paste is not read.
4. **Each message once, in order.** It waits as a ledger row until it is read. One reader per session, over all processes and plugin instances.
5. **A failure is silent.** No answer in 30 s, an error or an answer in no known form stores nothing. The message is tried again at the next one, three
   times at most and within a day. After a used-up limit nothing is tried for 15 minutes, and that try does not count.
6. **In doubt two.** A request that says the same as an open one joins it (`hooks/needs-likeness.ts`). Words that say nothing alone ("fix it") never do;
   `--review` shows the whole message beside them.
7. **Never another provider, never paid for free.** The model is one of the session's provider. Where the session's model is free, one that costs is not used,
   also when it is named.

## Not read

The setting off, a slash command, a `!` line, a subagent, `claude -p` and the SDK, a schedule, another session's message, a message without own words, and a
provider without a named small model. None of them has a row.

`opencode run` sends the same event as a typed message and nothing in it says so. So the first message of an OpenCode session waits, in memory, until a
screen has shown the session (`time.viewed`, set when its first run ends) or a second message comes. Limits: a restart before that loses it, and a script
that writes twice into one session is read.

## Model

| Provider | Small model without a setting |
| --- | --- |
| `anthropic` (Claude Code, OpenCode) | `claude-haiku-5-5` |
| `claude-agent` (OpenCode) | `haiku` |
| any other | none: off, until `requestsModels` names one |

On OpenCode the host must list the model for that provider. On Claude Code a session on a model that is not Anthropic's (a gateway) is not read.

```json
{ "requests": "silent", "requestsModels": { "openai": "<a small model of that provider>" } }
```

## What is sent and what is kept

- **Sent**, to the session's own provider with the session's own login: the person's own words (3,000 characters at most, the start and the end of a longer
  one), the open requests (20 at most, 120 characters each, also those of other sessions in the repository) and the last 600 characters of the agent's last answer.
- **Kept**, in the ledger under the repository's `.git/workit`, on this machine: those words, the requests, and how the reading went. Not the answer's end.
- Both are masked first, as needs you is (`redactProse`): tokens, passwords, keys, e-mail addresses, codes in links. A secret that looks like a plain word is
  not known as one. The ledger only grows: `--drop` closes a request and does not erase its row.
- Bounds: 40 readings in an hour per session, 300 in a day per repository; the rest waits.

## Rows

| Row | Fields |
| --- | --- |
| `request.message` | `message` (its id), `text` |
| `request.asked` | `item`, `words`, `message`; `again` when it joined an open one |
| `request.changed`, `request.dropped` | `item`, `words`, `message`; `how: "cli"` for `--drop` |
| `request.read` | `message`, `how` (`read` or `failed`), `why` (`limit`, `slow`, `error`, `nonsense`), `refused` |

They are no steps of the work: `ledger list`, the handoff and the catch-up leave them out. `readRequests` in `requests.ts` gives each request as id, words, state
and where it came from, the shape the tab "Your requests" takes. Its states are `asked` and `dropped` until slice 2 reads the others from facts.

## Hosts

| | How |
| --- | --- |
| Claude Code | the plugin's mod: `prompt.submit` with `origin` `composer` or `bridge`, `$.model.complete`; `bin/workit-hook.mjs` keeps the rows. Off costs one read of `config.json` per message |
| OpenCode | `ctx.experimental.generate.text` with the model named, after the `prompt` hook returned. It takes no system text and no limit on the answer; a host without it reads nothing |
| Codex | none: it has no call beside the session |

## Numbers (2026-12-24)

45 invented cases with 47 requests (approvals, remarks, pastes, three languages, changes, several in one), typed into Claude Code 2.1.358 with the built plugin
and real Haiku 5.5; the main turn was answered by a script.

| Found | Too many | From a paste | Words changed | Changes and drops |
| --- | --- | --- | --- | --- |
| 45 of 47 (96%) | 3 (6%) | 0 | 0 | 4 of 4 |

- Missed: both of "address both" about a quoted review. The line was kept, but it does not say what it is about.
- Too many: "keep going with what you had", "maybe some day we could have a plugin system", "address both".
- "Add shortcuts and document them" came as one line, counted as two found.
- One run, and the same cases helped to write the instructions, so expect less in real use. Not tried: long sessions, other small models, the end of the last
  answer (the cases have none).
- OpenCode 2.6.7: the same core with a scripted provider (headless, quick messages, a command), and one real message through `claude-agent`. Desktop was not tried.

## Limits

- OpenCode does not mark pasted text. There only code fences and `>` lines are cut out; for other pastes the instructions to the model are the only guard.
- The small model does not know the work: it can take a follow-up as something new.
- OpenCode's call is marked experimental. Whether a provider's own bill shows it apart is not known; the session's cost does not have it.
