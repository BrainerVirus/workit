# A secret is typed into a field, never into the chat

Status: proposed 2026-12-25 ([#1359](https://github.com/BrainerVirus/workit/issues/1359)), with a working prototype on
`feat/a-password-is-typed-into-a-field`. Not released. "Seen" means tried on that day on Linux; "read" means from the source or the documentation.

An agent that needs a password, a token or a login code for one command asks with a tool. The person sees who asks, why, and the whole
command, and types the value into a hidden field, or declines. Workit runs that command with the value and gives the agent the masked output.

## The design

1. **One call.** `workit_secret {name, why, command, env?}` on OpenCode, `workit secret run --name … --why … [--env VAR] -- <command>` elsewhere. It asks, waits, runs the command and returns the output.
   **The agent gets no reference.** T3 Code returns one and a second call uses it. Here the question's id and key are the one-use reference, and they stay between Workit and the field: there is nothing that the agent, a helper or a later command could use.
2. **Bound to the command.** The command and the checkout are fixed when the question is made. The value goes to that command, once. Each call asks again, also with the same command; a changed command is a new question. Nothing is saved.
3. **A field takes the question** and gets a key of 256 bits with it. Only that key answers, once, while the question is open. So there is one field for a question, however many windows are open.
4. **Time.** 30 s for a field to come up, then 5 minutes for the person (100 s for the CLI verb, since Claude Code stops a command after two minutes). After that the field closes and the command does not run.
5. **The value** goes in on stdin, with a line end, as `sudo -S` and `--password-stdin` read it, or in the one variable that `env` names. Never as an argument, never in a file.
6. **The output** is masked as a whole after the command ended, then cut to its last 8,000 characters.

### What the person sees

In this order: what to type (`name`), who asks (the agent or a helper, with the session's title), why, "Only this command gets it, once" with the command in a box, the folder and the variable, the hidden field, and **Decline** and **Run it** in the same size. Escape declines. Run it works once something is typed.

- The command is shown as text, whole: every line wraps, a long one scrolls in its box, and the field and both buttons stay in view.
- `name` and `why` are one line each (60 and 200 characters), so the agent's words cannot look like the question's own lines.
- A command with a control or invisible character, or over 4,000 characters, is not asked at all.

## Threats

As in the [threat model](threat-model.md), the agent errs and is not an adversary. The person's own account is trusted: a program that runs as them can read what they type in any case.

| Case | What happens | Kind |
| --- | --- | --- |
| The value reaches the chat, the model, a transcript, a log or the ledger | It does not pass any of them: field → loopback → Workit's memory → the command | guaranteed for what Workit does; searched for in the prototype |
| The value in a process's arguments, which every user of the machine can list | Never put there by Workit. A command that expands the variable itself (`$TOKEN`, `${TOKEN}`, `%TOKEN%`) is refused | guaranteed for Workit; a script that the command starts can still do it |
| Another process of the same user, while the command runs | The variable can be read in `/proc/<pid>/environ` (seen). Stdin cannot be opened that way: Node gives a socket (seen, `ENXIO`). So stdin is the default | **not** guaranteed with `env` |
| The memory of Workit's or the host's process | The value is there until garbage collection: JavaScript cannot wipe a string. A debugger needs root on this system (`ptrace_scope` 1) | not guaranteed |
| The command itself keeps, sends or prints the value | It can: the person approves a command, not a name. `docker login` saves a session, and `sudo` keeps a ticket unless it has `-k` | not guaranteed; the reason why the whole command is shown |
| The output has the value | Masked: as typed, and in Base64, hex, URL and JSON form. Under 4 characters no output is returned at all | the exact forms only |
| The output has it in another form: in parts, reversed, hashed, shifted by a prefix in Base64, compressed | It gets through | **not** guaranteed |
| The output names many guesses, and the masked one is the value | A code of 6 digits can be found so by a command that prints them all; the cut to 8,000 characters makes it harder | not guaranteed, not an error that an agent makes |
| A changed command | It is a new question | guaranteed |
| A script that the command names changes after the question | The person saw its name, not its text | not guaranteed |
| The host's rules and Workit's own guards | The command is judged as a shell command of its own before a field opens: branch and raw-git rules, the write gates, a helper's worktree, and what a script, a pipe or a redirect in it does. [Below](#which-commands-are-asked-for) | guaranteed as far as for a shell command |
| Decline, Escape, no answer | The command does not run. The agent reads that it must not ask in the chat | guaranteed (seen) |
| The turn is stopped | The field closes (seen). A running command ends with all it started: a SIGTERM, after 2 s a SIGKILL, on Windows `taskkill /T /F` | guaranteed, but for a program that left the process group (unit test, also on CI's Windows and macOS) |
| `workit away` | No question opens; the agent reads that nobody is there | guaranteed (seen for the verb) |
| The window is closed, or the app is killed | Nothing runs; the question ends with its time (seen with `kill -9`) | guaranteed |
| Workit or the host crashes | The question was only in memory. No file and no lock stays | guaranteed |
| Two windows, Desktop and terminal at once | The one that shows the session gets the question first, after 1.5 s any of them, after 3 s the browser. The first that takes it has it | guaranteed: one field, by a unit test. Two real windows at once were **not tried** |
| Two questions at once | A window shows one. The other comes in another window or on the page (seen) | |
| A page or a file that imitates the question | It cannot get the command to run or read a typed value from Workit. It can still show a field of its own, and a person may type into it. In OpenCode Desktop the real one is a dialog over the whole app, which a conversation cannot draw | not guaranteed |
| A web page that posts to the loopback page | Needs the address (256 random bits), the key inside the page, the right `Host` and the right `Origin` | guaranteed (seen) |
| Another user of the machine reads the page's address from the arguments of `xdg-open` | They can open it first: then the person sees "opened elsewhere" and nothing runs. They can read the command and answer with a value of theirs. They never get the person's value | the value is safe, the command's text is not |
| Another plugin of the host | It runs in the same process, sees the event with the id, can take the question and show its own field | **not** guaranteed: a plugin is as trusted as the host |
| A second agent or a helper | Asks for itself, and the field says "A helper of …". There is no reference that it could take | guaranteed |
| Saved by the browser, or read by one of its extensions | The field is `type="password"` with `autocomplete="off"`; browsers may offer to save it all the same, and an extension that reads all pages reads this one | not guaranteed; the reason to prefer the host's own field |
| SSH, a container, no display | No field: the agent is told so, and to give the person the command for their own terminal (seen) | guaranteed: it never falls back to the chat |
| A remote OpenCode server | Refused: the agent is told to give the person the command for their own terminal. The terminal app proves the machine by its name and the start of the system, so a tunnel does not hide a server elsewhere; Desktop goes by what the app says of its server (`Server.IsLocal`) | guaranteed for the terminal; as good as the app's word in Desktop |

## Which commands are asked for

One that the agent could not run as a shell command opens no field either (`hooks/secret-guard.ts`).

- **OpenCode, the tool.** The host's permission rules and Workit's guards see the command under the action `shell`: a deny ends it, an ask comes before the field. The CLI verb is refused there and names the tool.
- **Claude Code and Codex, the verb.** The hook takes out the command after `--` and judges it as a call of its own, in the folder of `--cwd`. So that the judged text is the one that runs, the call has to be plain: no chain, no wrapper, no `cd` before it, no `$NAME`. A redirect or a last `| tail` of the whole call is fine, since the output is masked by then. A pipe that belongs to the command goes in quotes: `-- 'a | b'`.
- **The person's own deny rules** there (`permissions.deny` of Claude Code, `forbidden` of Codex) are read too, since the host sees only `workit secret run`. Settings that cannot be read count as a deny. Limit: a Codex rule with alternatives in its pattern is one that cannot be read.
- `workit check`, `run` and `lock run` as the command are refused: they write the output into a log before it is masked. A heavy command runs without the lease.
- The limits of the guards are those of a shell command: a script file is not read, nor is a command that hides its name on purpose.

## The setting

On by default: it opens only when an agent asks, and what it replaces is a password in the chat. `workit secret set off [--workspace]` turns it off (`secretField` in `config.json`: a mode, or a `default` and one per workspace). Then OpenCode has no tool from its next start or reload, a call refuses at once, and the agent gives the person the command. A setting that cannot be read counts as off.

## Where it is typed

| Host | Field | Seen on 2026-12-25 |
| --- | --- | --- |
| **OpenCode Desktop** 2.6.7 | An own dialog of a window part (`ui.field` with `secure`) | Works from the question to the masked output. `Dialog.PromptAsync` with `secret: true` works too, but it draws the command as one text with the rest: with 40 lines the field and both buttons lay outside the visible part |
| **OpenCode, terminal** 2.6.7 | An own dialog of the TUI part, which draws dots and takes every key and paste | Works, typed and pasted. The app's `dialog.prompt` has no hidden mode (read). At 80x24 a command of 4,000 characters wraps and scrolls (arrows, page keys), and the field and both answers stay in view, also after a resize to 60x20 (seen) |
| **Claude Code, terminal** 2.1.358 | The page | Works with the CLI verb under `claude -p`. Its shell has no `/dev/tty`, so a prompt without echo cannot be asked there. MCP: a form field with `format: "password"` is refused, a plain one shows what is typed. **URL mode works**: it shows the address and asks before it opens it |
| **Codex, terminal** 0.180.0-alpha.5.1 | The page | Works with the CLI verb under `codex exec` without its sandbox. No `/dev/tty`. MCP: the form shows what is typed. It says that it can do URL mode, and declined the loopback address without a word |
| **Claude Code Desktop, Codex Desktop** | The page, by the same verb | **Not tried**: neither is on this machine |
| **SSH, headless** | None | Refused, with the words for the agent |
| **Windows, macOS** | The same | By CI on both: stdin, the variable, the mask, ending the command with all it started, the page, and that the system's own browser opens it. On Windows the command runs in `cmd.exe`, whatever shell the agent has. **Not tried:** the fields of OpenCode there, and any of it by hand |

A conversation is not in the browser, so the page needs no plugin and no approval. The browser is a second program that sees the value: where the host has a field, that one is used.

### One approval in OpenCode Desktop

The app asks the person to enable a window part, and again after any change of its files. The field is a file of the panel's part (`gui-experimental/secret.js`), so one yes covers both.

Tried in OpenCode Desktop 2.6.7 with made-up packages: a package brings one window part. A list in `./gui-experimental` loads its first entry only; a second `plugin.toml` in a folder below it, and other export names, are ignored. A second part would need a package of its own or a second entry in the person's configuration, and has its own approval: after a change in it the app asked for it alone.

So for a person who already has the panel:

| | First time | Later, for each release that changes |
| --- | --- | --- |
| A file of the panel's part | 1 question (0 when the panel changes in that release anyway) | the panel, the field or both: 1 |
| A part of its own | 1 question more | the panel or the field: 1, both: 2 |

The one part never asks more often. Its cost: who says "Not now" to the panel has no field either, and gets the page in the browser after 3 s. The field holds no words and no rules, so that it changes seldom.

## The prototype

| Part | Where |
| --- | --- |
| Questions, keys, times, what the agent reads | `packages/workit-core/src/secret/questions.ts` |
| Refusals, the run, the mask | `packages/workit-core/src/secret/run.ts` |
| The page, the browser | `packages/workit-core/src/secret/page.ts`, `browser.ts` |
| The tool and its RPC | `packages/workit-opencode/src/v2/secret.ts`, `src/secret-rpc.ts` |
| The field in Desktop, in the terminal | `packages/workit-opencode/gui-experimental/secret.js`, `src/tui/secret.ts` |
| The verb | `packages/workit-cli/src/verbs/secret.ts` |

Tried in an isolated profile with a scripted provider and a random value that only the test's own process knew, typed as key events. The command read it from stdin, printed it as it is and in Base64, and printed its hash to prove that it was the right one:

| | Desktop | Terminal | `claude -p` | `codex exec` |
| --- | --- | --- | --- | --- |
| The command got it and ended with 0 | yes | yes | yes | yes |
| Files that have it (profile, database, logs at debug level, ledger, repository, temp files) | 0 of 7,676 | 0 | 0 of 706 | 0 of 680 |
| Process arguments that have it | 0 in 260,001 reads | not looked for | not looked for | not looked for |
| Requests to the model that have it | 0 of 95 | 0 | 0 of 2 | 0 of 2 |
| The agent's output | masked | masked | masked | masked |

The search was for the value as typed, and on Desktop also in Base64, hex and URL form. A file with the value put there on purpose was found. Not searched: swap, and the memory of the processes.

Seen too: decline, Escape, the end of the time, a stopped turn, a killed app, a refusal and a denied command run nothing (a counter file).

## What the agent is told

- **OpenCode:** the tool's description, "Call this when a command needs a password, token or login code: it opens a hidden field for the user, then runs the command with it. Never ask in chat." The size check counts the whole tool (`schema.opencode-secret`), about 135 tokens in each request.
- **Claude Code and Codex:** one line of the contract, 102 characters: "Password, token, code: never in chat; `workit secret run --name … --why … [--env V] -- <cmd>` (100 s)." Two older sentences of the contract got shorter for it, so no session starts with more text than before. The rest (stdin or `--env`, no `$VAR` in the command, tell the person before) is in `workit help secret`, read only when needed. With the setting off the line is not there.
- **Tried on weak models** (2026-12-26, two free models, the cases `secret-password` and `secret-login-code`, 8 runs, 2 of them refused by the provider). None ever asked for the value in the chat. With the tool's first text ("Run one command that needs …") one model used it, and the other waited for the user or looked for a verb in 4 of 4 runs; with the text above that one used it in 2 of 2. The contract's line was tried on OpenCode with the tool taken out: 1 of 1 used the verb at once. Few runs: a sign, not a measure.
- **When it does not run**, the answer says so and forbids the chat, as T3 Code's does: without that an agent asks again in other words.

**The guess in `redact.ts`** (`asksForSecret`, which holds back a reply after a question for a secret) stays as it is, as a net for an agent that asks in the chat all the same and for people who paste. It gets no more words: each new wording was a new hole. #1416 stays parked until a week of use shows how often agents still ask in the chat. If that is rare, a bare "paste the code here" can count as program code, which is what #1416 wants.

## Taken from T3 Code, and not

Read at commit `865f3e1fb` of [pingdotgg/t3code](https://github.com/pingdotgg/t3code); ideas only, no code. `packages/contracts/src/secretRequest.ts` (the request, its ends), `apps/server/src/secrets/SecretRequests.ts` (store, one-use references), `docs/user/secrets.md`, `packages/provider-core/src/server/orchestrationInstructions.ts` (what the agent is told).

| There | Here |
| --- | --- |
| The agent gets a `secretRef` for 24 h, bound to the project | No reference; bound to one command, for minutes |
| For shell commands the value goes into a file of the user for about 24 h. Their open issues are about that: backups (#48078), any agent can read it (#59080) | No file |
| The card does not name the command | The command is the main thing on it |
| "Don't ask for it in chat or another way" after a decline | Taken |
| Open: the card closes when the turn ends, and the agent asks again and again (#42749); a host's tool time ends the wait (#41797) | The call holds the turn; the time is ours and shorter than the host's |
| Open: typed text is lost when the person changes the thread (#44045) | The dialog is over the app, so there is no other thread to go to |
| A password manager's reference as the answer; several fields | Not now |

## Open choices

| Choice | Recommendation |
| --- | --- |
| MCP URL mode in Claude Code in place of opening the browser ourselves | Later: it adds a question, but it also works where the browser is not on the machine of the agent |
| A prompt without echo in a second terminal of the person (`workit secret answer`) for SSH | Later, when somebody needs it |

## Before it is released

Words in Spanish and Portuguese; scrolling in the terminal; an entry in the ledger that a question was asked and how it ended, without the value; Windows and macOS; a screen reader; Claude Code Desktop and Codex Desktop.
