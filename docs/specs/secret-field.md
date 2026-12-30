# A password for one command is typed into a hidden field

[#1359](https://github.com/BrainerVirus/workit/issues/1359), OpenCode only. "Seen" means tried on 2026-12-30 with OpenCode 2.7.0 on Linux, in the
container harness with a scripted provider and made-up values (`test/opencode-v2/secret-field.test.ts`).

An agent that needs a password, a token or a login code for one command calls `workit_secret {name, why, command, env?}`. The person sees who
asks, why, and the whole command, and types the value into a hidden field, or declines. Workit runs that command with the value and gives the
agent the masked output. Nothing of this shows until an agent asks.

## The design

1. **One call, no reference.** The tool asks, waits, runs the command and returns the output. There is nothing that the agent, a helper or a later command could use.
2. **Bound to the command.** The command and the folder are fixed when the question is made. Each call asks again, also with the same command. Nothing is saved.
3. **One field.** The first field that takes the question gets a key of 256 bits with it. Only that key answers, once, while the question is open. Events carry the question's id and the sessions, nothing else.
4. **Time.** 5 s for a field to come up (after 1.5 s in any window, not only one that shows the session), then 5 minutes for the person.
5. **The value** goes in on stdin with a line end, as `sudo -S` and `--password-stdin` read it, or in the one variable that `env` names. Never as an argument, never in a file.
6. **The output** is masked as a whole after the command ended (as typed, and in Base64, hex, URL and JSON form), then cut to its last 8,000 characters. With a value under 6 characters no output is returned.
7. **The ledger** gets a row `secret.asked` with the name, the command (redacted, 300 characters) and how it ended. Never the value. Only in a repository that Workit manages.

## What the person sees

What to type (`name`), who asks (the agent or a helper, with the session's title), why, "Only this command gets it, once" with the command, the
folder and the variable, the hidden field, and the two answers. In English, Spanish or Portuguese, by `locale`.

- A long command wraps and scrolls, and the field and both answers stay in view.
- `name` and `why` are one line each (60 and 200 characters), so the agent's words cannot look like the question's own.
- A command with a control or invisible character, or over 4,000 characters, is not asked at all.
- A question that ends while the person types says so and keeps the field until they close it: the rest of what they type would else go into the message box, and to the model.

| Where | Field |
| --- | --- |
| Terminal | A dialog of the plugin's terminal part, which draws dots and takes every key and paste. The app's own prompt dialog has no hidden mode |
| Desktop | One dialog of a window part (`gui-secret/`), which has no panel, tab, button or words of its own. The person enables it once under **Settings > Extensions > Plugins**, and the app asks again when a file of it changes, so a test pins its hash. **Not tried in the real app** |
| No window, or the part is not enabled | None: the agent gets one line that says where to enable it, and never to ask in the chat |

## Where the value lives

| Place | For how long |
| --- | --- |
| The field: a variable of the terminal app, or the text editor of the Desktop part | Until Enter, Escape or the end of the question. Whether the Desktop editor keeps an undo history until it is dropped is not known |
| The request from the window to the server (`answer`), over OpenCode's own connection on this machine | That request |
| The memory of the server's process | Until the command ended and its output is masked. JavaScript cannot wipe a string, so a copy can stay until the memory is used again |
| The command's stdin, or its environment with `env` | As long as the command keeps it. The environment can be read in `/proc/<pid>/environ` by the same user, so stdin is the default |

## Threats

As in the [threat model](threat-model.md), the agent errs and is not an adversary, and the person's own account is trusted.

| Case | What happens | Kind |
| --- | --- | --- |
| The value in the transcript, the database, a log (also at debug level), the ledger, a file, a process argument or a request to the model | Searched for as typed and in Base64 and hex, with a planted value that the search has to find: nowhere (seen) | guaranteed for what Workit does |
| Another client with the event's id, when a field has the question | It gets neither the question nor the key, and its answers reach nothing (seen) | guaranteed |
| Another client that takes the question before any field | It reads the question and can decline, or answer **with a value of its own**, and the command then runs with that (seen). No field opens, so it never gets the person's value. A client needs the server's own password, and with that it can run commands anyway | **not** guaranteed |
| Another plugin of the server | One that loads after Workit and registers the same RPC id gets the calls in its place (seen): it can show its own question in the field and **read what the person types**. It runs in the server's process and could read its memory too | **not** guaranteed: a plugin is as trusted as OpenCode |
| Another plugin of the terminal app or the window | Runs in the same process as the field, or beside it, and may listen to the keys | **not** guaranteed, not tried |
| The command keeps, sends or prints the value | It can: the person approves a command, not a name | not guaranteed; the reason why all of it is shown |
| The output has the value in parts, reversed, hashed or compressed | It gets through | **not** guaranteed |
| A command that expands the variable itself (`$TOKEN`, `${TOKEN}`, `%TOKEN%`), or a variable that changes what is run (`PATH`, `LD_*`) | Refused | guaranteed for Workit; a script can still do it |
| `workit check`, `run` or `lock run` as the command | Refused: they write the output into a log before it is masked | guaranteed |
| The host's rules and Workit's own guards | They judge the command as the shell tool's, before a field opens | as far as for a shell command |
| A script that the command names changes after the question | The person saw its name, not its text | not guaranteed |
| Decline, Escape, no answer, a stopped turn, a closed terminal | The command does not run (seen; no answer by a unit test) | guaranteed |
| `workit away` | Nothing is asked (seen) | guaranteed |
| The window or the server is killed | Nothing runs, also after a new start, and nothing is left (seen with `kill -9`). With only the window killed, the question ends after its 5 minutes | guaranteed |
| A server on another machine | Refused. The terminal app proves the machine by its name and the start of the system, so a tunnel does not hide it; Desktop goes by what the app says of its server | as good as the app's word in Desktop |
| Two questions at once | One after the other in a project. Two projects may ask at once: a window shows one, and the other needs a second window | |

## The setting

On by default: it opens only when an agent asks, and what it replaces is a password in the chat. `"secretField": "off"` in `config.json` turns it off:
the tool goes at the next start or reload, and refuses at once until then. A setting that cannot be read counts as off.
