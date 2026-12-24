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
   times at most and within a day; `--review` then shows it as not read. After a used-up limit nothing is tried for 15 minutes, and that try does not count.
6. **In doubt two.** A request that says the same as an open one joins it (`hooks/needs-likeness.ts`). Words that say nothing alone ("fix it") never do;
   `--review` shows the whole message beside them.
7. **Never another provider, never paid for free.** The model is one of the session's provider. Where the session's model is free, one that costs is not used,
   also when it is named.

8. **A password in doubt is not read.** A message that talks of a password, a key or a pin (`talksOfSecret`, English, Spanish, Portuguese) is neither sent nor
   kept, only the fact that there was one. No mask knows every password. On this repository's 1,187 commit titles the rule holds back 10; the mask hits 14, as before.
9. **Undone is undone.** When the person takes a message back, what it asked goes, and what it changed or dropped is as it was.

## Not read

The setting off, a slash command, a `!` line, a subagent, `claude -p` and the SDK, a schedule, another session's message, a message without own words, and a
provider without a named small model. None of them has a row.

`opencode run` sends the same event as a typed message and nothing in it says so. So the first message of an OpenCode session waits, in memory and with what the
agent had said before it, until a screen has shown the session (`time.viewed`, set when its first run ends) or a second message comes. Limits: a restart before that loses it, and a script
that writes twice into one session is read.

`workit requests` and `workit doctor` (row `requests`) say why nothing is read: off, no small model for the last session's provider and what to set, a limit and until
when, a bound, or that the last three readings failed.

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
- **Kept in the ledger**, which has no erase: the short quoted words of each request (160 characters at most) and how the reading went.
- **Kept beside it**, for `--review` and until a message is read: the person's words, in `<git-common-dir>/workit/requests/`, one file each, readable by the user
  alone. They end after 14 days (at the next message that is kept, and none older is shown), when `requests` is off (at the next message, or `workit requests`), and at
  once with `workit requests --forget`. The agent's answer is not kept.
- Sent and kept are masked first, as needs you is (`redactProse`): tokens, passwords, keys, e-mail addresses, codes in links.
- **Cost**: about 560 tokens in and 150 out per message, $0.00013 at the list price of Haiku 5.5 (36 readings, 2026-12-24); the person's plan or key pays it.
- Bounds: 40 readings in an hour per session, 300 in a day per repository; the rest waits.

## Rows

| Row | Fields |
| --- | --- |
| `request.message` | `message` (its id, and the name of its file); `withheld` when it talks of a password or a key |
| `request.asked` | `item`, `words`, `message`; `again` when it joined an open one |
| `request.changed`, `request.dropped` | `item`, `words`, `message`; `how: "cli"` for `--drop` |
| `request.read` | `message`, `how` (`read` or `failed`), `why` (`limit`, `slow`, `error`, `nonsense`), `refused` |
| `request.undone` | `message`: every row of that message no longer counts |

They are no steps of the work: `ledger list`, the handoff and the catch-up leave them out. `readRequests` in `requests.ts` gives each request as id, words, state
and where it came from, the shape the tab "Your requests" takes. Its states are `asked` and `dropped` until slice 2 reads the others from facts.

## Hosts

| | How |
| --- | --- |
| Claude Code | the plugin's mod: `prompt.submit` with `origin` `composer` or `bridge`, `$.model.complete`; `bin/workit-hook.mjs` keeps the rows and tells where `config.json` is, since a mod cannot load `node:` modules. Off costs one such process per session and one read of the file per message. Undo: at the next typed message, what a rewind left of the transcript, by the words of the messages that went (`session.load` would tell it at once, but Claude Code 2.1.288 does not load a mod that names it) |
| OpenCode | `ctx.experimental.generate.text` with the model named, after the `prompt` hook returned. It takes no system text and no limit on the answer; a host without it reads nothing. Undo: `session.revert` at the next prompt, by the time of its message |
| Codex | none: it has no call beside the session |

## Numbers (2026-12-24)

Invented cases (approvals, remarks, pastes, three languages, changes, several in one), typed into Claude Code 2.1.358 with the built plugin and real Haiku 5.5; the main
turn was answered by a script. Two requests in one line count as one found and one missed.

| Set | Found | Too many | From a paste | Words changed |
| --- | --- | --- | --- | --- |
| First instruction: 45 cases, 47 requests | 44 (94%) | 3 (6%) | 0 | 0 |
| First instruction, a reviewer's own cases | 17 of 20 (85%) | not counted here | | |
| Today's instruction: 18 new cases, 24 requests | 24 (100%) | 1 (4%) | 0 | 0 |
| Today's instruction: 18 more, held back until the end, 26 requests | 25 (96%) | 2 (7%) | 0 | 0 |

- The two new sets are of the kinds that the reviewer found weak: two requests in one sentence, a new one inside a correction, "go ahead", "forget it". Nothing was
  changed between them. The 45 cases were not run again with today's instruction.
- Missed in the last: "forget what i said about the font", which drops an open item. Too many: "tell me what broke", "give me the prices", "send me the file".
- The person who wrote the instruction wrote these cases, so expect less in real use. Not tried: long sessions, other small models, OpenCode Desktop.
- Live with a scripted provider: OpenCode 2.6.7 (headless, quick messages, a command, an undo), Claude Code (quick messages, a marked paste, `claude -p`, `/rewind`); one real
  message through `claude-agent`.

## Limits

- An undo counts at the person's next message, not at once. On Claude Code it is not seen across a restart, and it finds a message by its words, so not one whose words were erased; there `--drop` is the way.
- OpenCode does not mark pasted text. There only code fences and `>` lines are cut out; for other pastes the instructions to the model are the only guard.
- The small model does not know the work: it can take a follow-up as something new.
- OpenCode's call is marked experimental. Whether a provider's own bill shows it apart is not known; the session's cost does not have it.
