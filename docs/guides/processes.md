# Background processes

Dev servers and containers an agent starts tend to outlive the work. Workit
runs them through a process registry instead, so it knows who started each
one, how much memory it holds, and who may stop it. The session that started
a process stops it when its work ends, unless you say to keep it. When a
session never ends, Workit tells you which of its servers nobody uses
([idle servers](#idle-servers-and-stacks)). The one
kind of process Workit stops without having started it is an automation
browser that a session's browser tool launched
([automation browsers](#automation-browsers)). It never touches any other
process, including your own browser.

## Start one

```sh
workit run --bg -- npm run dev
workit run --bg --port 4200 -- ng serve
workit run --bg --name api -- docker compose up
```

`workit run --bg` hands the command to a small supervisor that runs in its own
session and process group, so the agent's shell returning never takes it down.
It prints the id, the pid, the port and the log:

```text
started p1abc2def3 (dev) pid 41230 port 4200
log: ~/.local/state/workit/procs/logs/p1abc2def3.log
stop it: workit stop p1abc2def3
```

- The port is `--port`, else the first `localhost:<port>` (or `127.0.0.1`,
  `0.0.0.0`, `[::1]`) the log shows within 15 s.
- A command that exits within those 15 s was no server: `run` prints its output
  and returns its exit code, and nothing stays registered.
- One dev server per repo and name (`--name`, default `dev`). A second start in
  the same checkout prints the running one's id and port and starts nothing. A
  start from another checkout of the same repo fails and names the running
  server's directory, branch and owner: use it, stop it, or pick another
  `--name`. The name is taken before anything is spawned, so of two starts at
  the same moment one runs; the other waits until that one is up and names it.
  A start that fails or dies frees the name. `workit stop` on a process that
  is still starting cancels the start: its command does not run on.
- `docker compose up`, `docker-compose up` and `docker run` are docker rows, and
  so are the same commands of podman and nerdctl. They are outside that
  one-per-name rule: each start runs. A stop takes their containers away
  ([containers](#containers)).
- A start that detaches (`docker compose up -d`, `docker run -d`) behaves as it
  does in a shell: `run` prints the command's output on stdout, waits for it to
  end and returns its exit code. On stderr it adds the id, the published ports
  and the `workit stop` call. If your shell gives up first, the start goes on.
- `docker compose up -d` again for the same stack in the same checkout refreshes
  its row. The containers the second `up` makes belong to that row too.

## What the shell hook sends here

On an agent's shell call, the hook sends a dev server and a docker start that
leaves containers running to `workit run --bg`. Claude Code, OpenCode and Antigravity
rewrite the single command. Codex refuses it and names the exact call, and so does every
host for a chain such as `docker compose up -d && curl …`.

| Sent to `workit run --bg` | Left as typed |
| --- | --- |
| `docker compose up`, with or without `-d` | `up --abort-on-container-exit`, `--exit-code-from`, `--no-start` |
| `docker run -d` | `docker run` without `-d` |
| the same for `docker-compose`, podman and nerdctl | `docker compose run`, `exec`, `build`, `pull`, `ps`, `logs` |
| | another daemon: `--context`, `-H`, `DOCKER_HOST`, `DOCKER_CONTEXT`, `ssh`, `sudo` |
| | a script or `make` target that starts containers inside |
| | a detached start when `CI` is set |

The call a refusal names carries every literal `cd`, `pushd` and variable that
reaches the docker command. When one can't be told (a variable set in the chain,
`source`, `popd`) or the compose file comes on stdin (`-f -`), the refusal names
no call and says what to do, because a guess could hit another stack.

Your own terminal is never touched.

## Containers

A stopped container keeps its name, so a stack that is only stopped gets in the
way of the next start. Stopping a stack therefore takes it down:

```sh
docker compose <the flags of the start> -p <project> down --remove-orphans
```

It runs in the directory of the start, with the start's files, profiles and
`COMPOSE_*` and `DOCKER_*` variables. It never gets `-v` or `--rmi`, so volumes
and images stay.

What existed before the start is never the start's. `down` runs only when the
start created every container of the project. Otherwise Workit stops and removes
only the ones it created, and prints why:

```text
p1abc2def3: not taken down: 1 container of project shop not created by this start; only its own were stopped and removed
```

A container counts as created by the start when all of these are true:

- For compose, its labels have the project, directory and files of the start.
  For `docker run`, it has the label `dev.workit.proc=<id>`, which Workit adds.
- It was not there before, and it appeared before the stack was up. A container
  you add later is not counted.
- Its service (or its name, for `docker run`) had no container before the start,
  running or stopped. When `up -d` recreates a changed service, the new
  container still belongs to whoever had the old one.

| The container | On a stop |
| --- | --- |
| created by this start | stopped and removed |
| there before the start, also when this start woke or recreated it | left alone |
| added by hand, or recreated by you | left alone |
| created by this start, and another session ran `up` on the stack since | left while that session's row lives; `workit ps` names both |

Removing a container leaves its anonymous volumes attached to nothing. Workit
keeps them and prints each one's id and where it was mounted.

If `down` fails, for example because the compose file can't be read, Workit
removes the start's own containers and networks one by one. All docker calls of
one stop share 60 s. If they don't finish, or docker doesn't answer, the row
stays, listed with the `workit stop <id>` that tries again ([orphans](#orphans)).

If docker couldn't be asked at the start, Workit doesn't know the containers. It
touches none of them and says so.

## Memory

A server's measured memory counts against the heavy-check budget of the
checkout it runs in ([checks](checks.md)). It holds no lease slot or queue
place. A start that doesn't fit, or comes while the machine is under critical
memory or CPU pressure, is refused at once, never queued. The refusal says
how much the server needs and how much of the budget is free, names who holds
the rest, and gives the unblock: stop one of them (`workit stop <id>`), or
start this one outside the budget.

`--no-lease --reason "<why>"` starts it outside the budget and writes a
`proc.no_lease` ledger row with the reason.

The supervisor samples the process group's resident memory every 30 s. Past
the ceiling (the heavy scope's `memoryMax`, by default 40% of RAM) it writes
one notice for the owner session to
`<state>/procs/notices/<session>.json`, naming the process and
`workit run --bg --restart <id>`. It never restarts a process on its own.

## List and stop

```sh
workit ps                 # running: id, name, kind, pid, port, RSS, owner, age, directory
workit ps --all           # with the recently ended ones
workit stop p1abc2def3
workit stop --within .    # everything started in this checkout
workit stop --session <id>
workit stop --orphans     # processes whose owner's host process is gone (containers, and servers in use, are only listed)
workit run --bg --restart p1abc2def3
```

A stop sends SIGTERM to the process group, waits 10 s, then sends SIGKILL. The
client of a docker row gets SIGKILL at once: on SIGTERM, an attached
`compose up` stops the whole project, including what ran before it.
Before each signal it checks the leader is still the process it recorded (its
start time): a pid that another process took is never signalled, and the row
ends saying so. Every stop writes a `proc.stopped` ledger row with the reason.

Who may stop what:

- Naming an id stops that process, even a kept one or one started from a
  plain terminal.
- `--session` and `--within` skip kept rows and rows started outside an agent
  session, and say why.
- An agent stops only processes its own session, or its workers, started. A
  person at a terminal may stop any registered process.

## Orphans

A registered process is an orphan only with proof that its owner is gone: the
host process recorded at start no longer runs, or its pid now belongs to
another process. Age is never proof. When the owner's host pid can't be told
(Windows, a host that hides it), the process is listed and never stopped
automatically.

A server needs more than that, because OpenCode restarts and its sessions go on.
An orphaned server is listed until it is also [idle](#idle-servers-and-stacks):
nobody used it for 2 hours, and its session did nothing for 2 hours. That holds
in `report` mode too. Where Workit can't tell (macOS, Windows, `idleServers:
off`), the server stays listed with its `workit stop <id>`.

```sh
workit gc --procs          # list the orphans
workit gc --procs --apply  # stop them, with a proc.stopped ledger row each
```

No orphan sweep takes containers down. Only the end of their session, the
delivery of its work or slice, `workit stop <id>` and the idle rule with
`idleServers: on` do. A stop left undone and a stack whose host is
gone stay, and these name them with their `workit stop <id>`:

- `workit ps`, at the end of the row
- `workit gc --procs` and `workit stop --orphans`, as `listed`

## When a session ends

When the host session ends, Workit stops the processes it registered, and its
workers' processes too. It runs `workit stop --session <id> --reason
session-end` in the background, so the host never waits on it. That stop
runs in Workit's state directory (`<state>/procs`), never in your checkout, so
it never keeps your checkout busy (on Windows, a folder a process runs in can't
be deleted). Kept rows and
rows in a workspace with `cleanup: keep` keep running. So does anything
started from a plain terminal. The log says why each one was kept (on
Windows it records only the stop that started; see Limits).

A session that goes on stops nothing: Claude Code `/clear` and `/resume`. The processes stay with the
live host process. A worker's own end stops nothing either, because its
processes belong to its lead.

When a session starts, Workit stops the orphans dead sessions left behind:
`workit stop --orphans --reason session-start`. It does this at most once
every 10 minutes per user. An orphaned server goes only once it is
[idle](#idle-servers-and-stacks) too.

Each host has its own end event. Claude Code's SessionEnd ends a session on
logout, exit or `other`. Codex has one, but it can't tell a
subagent's end from the session's, so Workit doesn't use it: a Codex
session's processes stop at a session start after Codex exits, its servers once
they are idle, and its containers stay until you stop them.
Antigravity has no end event, so the same holds there.
OpenCode has neither a start nor an exit event. A deleted OpenCode session's processes stop. The reap runs on the first
event the plugin sees after OpenCode starts. A server that exits leaves its
processes to the next reap, from any host. An OpenCode server often runs for
days, so finishing the work in a session stops nothing by itself: run
`workit stop --within .` then. After a restart its sessions' containers are
still there. The [host parity
table](../agents/hosts.md#host-parity) has the details per host.

## Idle servers and stacks

An OpenCode session is rarely deleted, so what it started could stay up for days.
Workit watches the servers and stacks that agents' sessions started, on Linux.
One is idle when both are true:

- Its session did nothing for 2 hours, nor did its subagents or the commands it left
  running in the background. The same goes for every other session that `workit
  run --bg` handed the server to.
- Nobody used it for 2 hours. If somebody used it while its session was
  already idle, a person probably has it open, and it takes 8 hours.

Choose what happens then with `idleServers` in `~/.config/workit/config.json`:

| `idleServers` | An idle server or stack |
| --- | --- |
| `report` (default) | runs on. `workit ps` and the session's next hook name it with its `workit stop <id>` |
| `on` | is stopped as `workit stop <id>` does it. The session's next hook names the `workit run --bg --restart <id>` that starts it again |
| `off` | is not looked for: nothing is watched |

Kept rows, rows in a workspace with `cleanup: keep` and rows started from a plain
terminal are never watched.

What counts as use:

- A connection on a port the server listens on, or on a port the stack publishes.
  It counts while it is open and for a minute after it closed. An open page of
  a dev server holds one for live reload.
- The same from a container, such as a proxy.
- For a stack, also a connection from outside it to any port of its containers,
  and a shell that `docker exec` opened in one.
- A new line in a server's log.

A stack's own traffic doesn't count: neither its containers talking to each
other nor their health checks.

What can't be read counts as use. Workit then never stops the row as idle, and
`workit ps` says that it cannot tell, and why:

- the session left no sign of its activity (a host without Workit's hooks)
- the stack publishes no port, or one that isn't TCP
- the server also listens on a unix socket or a UDP port
- a container of the stack shares the network of the host or of another container
- somebody started the same server from a plain terminal and was handed this one
- docker doesn't answer, or its daemon runs in a VM or on another machine
- the sockets can't be read, or the system isn't Linux

A small watcher does the counting. `workit run --bg` starts one per user, and it
ends with the last server. It looks every 30 s and counts the looks, not the
clock, so the hours a laptop sleeps don't count. A new watcher counts from zero.
When something is due it runs
`workit stop --idle`, which reads everything again first. The watcher takes
about 4 MB and less than 0.1% of one CPU.

## Automation browsers

Browser tools start their own Chrome: agent-browser, the chrome-devtools MCP
server, Playwright and Puppeteer. These browsers often outlive the session
that started them. Workit finds them in the process table and handles them
like any other registered process (kind `browser`). The session that started
one stops it when it ends. Once that session's host process is gone, the
browser is an orphan.

A process counts as an automation browser only if all of these are true:

- It is a Chrome, Chromium, Chrome for Testing, headless shell or Edge main
  process. Its renderer and GPU child processes (`--type=…`) are not counted.
- Its command line has `--remote-debugging-port` or `--remote-debugging-pipe`.
- Its `--user-data-dir` is in a temp dir (`/tmp`, `/var/tmp`, `/private/tmp`,
  `/var/folders`, `/private/var/folders` or the OS temp dir, `%TEMP%` on
  Windows) or in a profile dir an automation tool uses:
  `~/.cache/chrome-devtools-mcp`, `~/.cache/chrome-devtools-mcp-cli`,
  `~/.cache/ms-playwright` (`~/Library/Caches/ms-playwright` on macOS,
  `AppData/Local/ms-playwright` on Windows), `~/.cache/puppeteer` or
  `~/.agent-browser`. A
  browser binary one of those tools downloaded also counts.

Workit never touches your own browser. A Chrome without the debugging flags
is never counted. Neither is one on its default profile
(`~/.config/google-chrome`, `~/Library/Application Support/Google/Chrome`,
`%LOCALAPPDATA%\Google\Chrome\User Data` and their Chromium and Edge
equivalents), even with the flags. The same goes for one on a profile dir you
picked yourself. Before comparing, Workit resolves `..`, extra slashes and symbolic
links in the profile path. A temp-dir path that leads into a default profile
is therefore still your default profile.

A browser is registered only when Workit can prove which session owns it:

- Its own environment names the session (`WORKIT_SESSION_ID` or the host's
  session variable). This proof still holds after the tool that launched it
  has exited. Workit can only read another process's environment on Linux.
- One of its parent processes is a session's host process: the pid and start
  time that session's live-session marker records. This can only be read
  while that host process runs. Workit records the owner at that scan, so the
  browser stays owned after its host dies. If one host process runs several
  sessions, the browser gets no session. It is then stopped only as an
  orphan, once that host process is gone.

Workit scans the process table each time `workit stop --session`,
`workit stop --within`, `workit stop --orphans` or `workit gc --procs` runs.
A browser it finds but cannot link to a session is listed as `pid:<pid>` and
is never stopped. To end one of these, close it yourself.

A browser stop signals the browser's process group if it leads one (Puppeteer
and Playwright start it that way). Otherwise only the browser process gets the
signal, never the group of the tool that launched it. As with any stop, the
start time is checked before each signal.

The scan reads `/proc` on Linux, makes one `ps` call on macOS and one bounded
PowerShell `Win32_Process` query on Windows. On Linux with about 700
processes it takes about 16 ms.

## Limits

- Some use is invisible, and a server used only like that looks idle: a client on
  another machine that opens a connection now and then and closes it at once,
  while the server logs nothing. An example is a script on another computer that
  runs `curl` against your dev server.
- In Claude Code, a turn you interrupt with Esc sends no end. Its session counts as
  at work, and its servers stay, until its next turn ends or Claude Code exits.
- An open page that holds no connection, such as a static site, looks idle too,
  after 8 hours when somebody loaded it while the session was idle, else after 2.
- On macOS and Windows no server is stopped as idle, and an orphaned server is
  only listed: Workit has no way there yet to see every use of a port.
- A container that somebody else creates in the same project, directory and
  files while the agent's `up` still runs, for a service that had none before,
  counts as the session's and goes with it. Named volumes stay; an anonymous one
  stays detached and is named.
- Only what goes through `workit run --bg` is registered. Containers that a
  script or a `make` target starts are not: start those with
  `workit run --bg -- docker compose up -d` yourself.
- A person's own `up` on a stack an agent created is not known to Workit: a
  service it recreates stays, one it leaves unchanged goes down with the agent's
  session.
- A container that `compose up --watch` rebuilds after the stack is up counts as
  not created by the start, so that stack is not taken down.
- Automation browsers on Windows are found and classified the same way, but
  they are never stopped. Workit can't prove who owns one: Windows records no
  host process for a session, and Workit can't read another process's
  environment there. Each one is listed as `pid:<pid>`; close it yourself.
- On macOS, Workit can't read a browser's environment, so only its parent
  processes can link it to a session. A browser whose launcher detached from
  the host (agent-browser's daemon) loses that link: it is listed, not
  stopped. A browser an MCP server or a test runner starts under the host
  stays linked.
- Windows: there is no process group or start time Workit can check, so
  `workit stop` asks the supervisor that holds the process instead (a stop
  request it polls for). The supervisor ends the child's tree (`taskkill /T`,
  then `/T /F` after 10 s); it holds the child's handle, so the pid is still
  that process. When the supervisor is gone, the stop only reports the process
  and signals nothing; end it in Task Manager.
- On Windows the teardown log records each stop it starts, not the CLI's
  output, so it doesn't say why a row was kept. Run `workit ps` to see what
  still runs.
- A process is kept by the user's decision (`workit ledger decision "<what>"
  --why "<the user's words>" --keep proc:<id>`; see
  [keeping things](cleanup.md#keeping-things)); a later decision that
  supersedes it lifts the keep.

## Where the files live

| Path | What |
| --- | --- |
| `<state>/threads.db` | the registry rows (`procs` table, [threads spec](../specs/threads.md)) |
| `<state>/procs/logs/<id>.log` | the process's stdout and stderr |
| `<state>/procs/notices/<session>.json` | RSS ceiling and idle notices for one owner session |
| `<state>/procs/idle/` | the idle rule: `sessions/<session>/` a stamp per agent that says whether it works (dropped after a week), `rows/<id>/` how each row's use is seen, and the watcher's `state`, `spaces`, `watch.pid` and `watch.log` |
| `<state>/procs/rows/<id>.json` | per-row facts the table has no column for (name, command, host pid start, containers and how they were started, start state; [sidecar](../specs/threads.md#the-per-row-sidecar)) |
| `<state>/procs/rows/<id>.stop` | a pending stop request for the row's supervisor (the Windows stop path) |
| `<state>/procs/teardown.log` | what each session-end stop and session-start reap did, including why a row was kept (restarted past 1 MB) |
| `<state>/procs/reap-at-start.stamp` | when the last session-start reap ran |

`<state>` is Workit's state dir (`workit dir state`).
