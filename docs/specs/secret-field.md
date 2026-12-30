# A password for one command is typed into a hidden field

[#1359](https://github.com/BrainerVirus/workit/issues/1359), OpenCode only. "Seen" means tried on 2026-12-30 with OpenCode 2.7.0 on Linux, in the
container harness with a scripted provider and made-up values (`test/opencode-v2/secret-field.test.ts`).

An agent that needs a password, a token or a login code for one command calls `workit_secret {name, why, command, env?}`. The person sees who
asks, why, and the whole command, and types the value into a hidden field, or declines. Workit runs that command with the value and gives the
agent the masked output. Nothing of this shows until an agent asks.

## The design

1. **One call, no reference.** The tool asks, waits, runs the command and returns the output. There is nothing that the agent, a helper or a later command could use.
2. **One plain command.** One program with its words: no chain, pipe, redirection, `$`, backtick, backslash, `&`, assignment in front or line break, no script in the words (`sh -c '…'`), and no word of the shell itself (`cd`, `eval`). On Windows no `'`, `^` or `%` either, which its shell reads in another way. Anything else is refused with one line: put it into a script, or run the other parts with the shell tool.
3. **Judged as in the shell tool.** Such a command is one resource there too, so the person's rules (deny, ask, allow) and Workit's guards say the same about it from both tools. Seen with 20 commands: each plain one got the same answer from both, all others were refused here. It runs in the session's own folder and can name no other, so the shell tool asks no `external_directory` for it either.
4. **Bound to the command.** The command and the folder are fixed when the question is made. Each call asks again, also with the same command. Nothing is saved.
5. **Not again and again.** A command that the person declined is not asked again, in the session or by its helpers, until the person writes there. Three questions are the most until then.
6. **One field.** The first field that takes the question gets a key of 256 bits with it. Only that key answers, once, while the question is open. Events carry the question's id and the sessions, nothing else.
7. **Only after one deliberate act.** A question first shows one line above the message box, which takes no key: every key and paste still goes to the message, and a draft stays as it is. Only Ctrl+Y opens the field, which then takes every key until Enter or Escape. Desktop: the dialog opens after 2 s without a change of the message box and gives its field no focus; the person clicks it. Enter in an empty field does nothing.
8. **Time.** 5 s for a window to take the question (after 1.5 s any window, not only one that shows the session), up to 5 minutes until the person opens the field, then 5 minutes for the answer. `workit away` is looked at before the question, when its turn comes, and when the field opens.
9. **The value** goes in on stdin with a line end, as `sudo -S` and `--password-stdin` read it, or in the one variable that `env` names. Never as an argument, never in a file. One with a control character is refused in the field, and by the server.
10. **The output** is masked as a whole after the command ended, then cut to its last 8,000 characters: the value as typed, in hex, URL and JSON form, and in Base64, also behind other text (`user:value`), in any letter case. Colours and line breaks are taken out before the search, so any number of them inside the value does not matter. A copy of the value that Workit adds at the end has to be found too: if it is not, or the search fails, the agent gets one line and no output. With a value under 6 characters no output is returned.
11. **No error is handed on.** An error of the system can quote the value. A command that cannot be started ends in one fixed line.
12. **The ledger** gets a row `secret.asked` with the name, the command (redacted, 300 characters) and how it ended. Never the value. Only in a repository that Workit manages.

## What the person sees

In the terminal first one line above the message box: "An agent asks for a secret. Ctrl+Y opens the field." It names nothing of the agent's.

The field starts with "An agent asks for a secret", always the same words of Workit. Then who asks (the agent, or a helper of it, with the title of the
person's own session), what to type (`name`) and why, "Only this command gets it, once" with the command, the folder and the variable, the hidden field, and the two answers.
In English, Spanish or Portuguese, by `locale`.

- A long command wraps and scrolls, and the field and both answers stay in view. Desktop says about how many lines it has.
- `name` and `why` are one line each (60 and 200 characters). Each stands in quotes under a fixed label, "in the agent's words", and in the terminal every row of them is indented: a copy of one of Workit's lines does not stand where Workit's stand (seen). They can still say something untrue, so the command is what counts.
- A character outside plain ASCII stands in the command as its number, such as `<U+0440>`: it could look like another letter, or like nothing.
- A command with a control or invisible character, or over 4,000 characters, is not asked at all.
- A paste with a line break or another control character inside is not taken, and the field says so.
- A question that ends while the person types says so and keeps the field until they close it: the rest of what they type would else go into the message box, and to the model.

| Where | Field |
| --- | --- |
| Terminal | One line in the app's slot above the message box (on the home screen at the bottom), then a dialog of the plugin's terminal part, which draws dots and takes every key and paste. OpenCode 2.7.0 binds nothing to Ctrl+Y. The app's raw mode turns the terminal's own keys off (`isig` and `iexten`, seen on Linux), so on macOS Ctrl+Y should not suspend it; **not tried on macOS**. The app's own prompt dialog has no hidden mode |
| Desktop | One dialog of a window part (`gui-workit/`), which has no words of its own and else only [the catch-up's card](catch-up.md#the-card-in-opencode-desktop). The person enables it once under **Settings > Extensions > Plugins**, and the app asks again when a file of it changes, so a test pins its hash. **Not tried in the real app** |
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
| Another plugin of the server | One that loads after Workit and registers the same RPC id gets the calls in its place. Workit sends itself a mark before each question, and asks nothing when it does not arrive (seen). One that comes between the mark and the answer, or that opens the field by itself, is not seen: it could **read what the person types**. It runs in the server's process and could read its memory too | **not** guaranteed: a plugin is as trusted as OpenCode |
| Another plugin of the terminal app or the window | Runs in the same process as the field, or beside it, and may listen to the keys | **not** guaranteed, not tried |
| The command keeps, sends or prints the value | It can: the person approves a command, not a name | not guaranteed; the reason why all of it is shown |
| The output has the value as typed, in hex, in URL or JSON form, or in Base64 at any place of a longer text, in any letter case, with any number of line breaks or colours in it | Masked (seen for Base64, `user:value` as `curl -v` prints it, and upper case; the rest by unit tests). Up to one character of Base64 on each side goes with it. A search that cannot be trusted gives no output at all | guaranteed for these forms |
| The output has the value in parts, reversed, hashed, compressed, encrypted, with a prefix on every line, as hex with blanks, or in another encoding (UTF-16, HTML) | It gets through | **not** guaranteed |
| Terminal: the person writes a message when an agent asks | No key reaches the field before Ctrl+Y, whatever the pause; the message goes into the chat whole, and a draft stays (seen at 60, 120 and 400 ms a key, with pauses of 2.5 and 5 s, and from the moment the line shows) | guaranteed |
| Desktop: the same | The dialog waits for 2 s without a change of the message box and gives its field no focus. If the app focuses a dialog's field by itself, a sentence typed after those 2 s goes into it | **not** guaranteed, not tried |
| A value with a NUL or a line break, or one that the system does not take | The field refuses the first two. The last ends in one fixed line; no error text goes to the agent, the database or the model (seen) | guaranteed |
| A command that puts the value into the arguments (`--otp=$(cat)`, `$TOKEN`, on Windows `%TOKEN%`), or a variable that changes what is run (`PATH`, `LD_*`) | Refused | guaranteed for Workit; a script can still do it |
| `workit check`, `run` or `lock run` as the command | Refused: they write the output into a log before it is masked | guaranteed |
| The host's rules and Workit's own guards | They judge the command as the shell tool's, before a field opens. As there, what a script or a program does inside is not seen | as far as for a shell command |
| An agent that asks again after a no, or in a loop | See 5. What a program sends as a message of the person, through the server's API, counts as one | guaranteed for the tool |
| A script that the command names changes after the question | The person saw its name, not its text | not guaranteed |
| Decline, Escape, no answer, a stopped turn, a closed terminal | The command does not run (seen; no answer by a unit test) | guaranteed |
| `workit away` | Nothing is asked (seen); also when it starts while a question waits (unit test) | guaranteed |
| The window or the server is killed | Nothing runs, also after a new start, and nothing is left (seen with `kill -9`). With only the terminal killed, the question it holds ends after its 5 minutes, and until then no other session of that project can ask | guaranteed that nothing runs |
| A server on another machine | Refused. The terminal app proves the machine by its name and the start of the system, so a tunnel does not hide it; Desktop goes by what the app says of its server | as good as the app's word in Desktop |
| Two questions at once | One after the other in a project. Two projects may ask at once: a window shows one, and the other needs a second window | |

## The setting

On by default: it opens only when an agent asks, and what it replaces is a password in the chat. `"secretField": "off"` in `config.json` turns it off:
the tool goes at the next start or reload, and refuses at once until then. A setting that cannot be read counts as off.
