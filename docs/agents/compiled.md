# The compiled program

Read before touching `packages/workit-cli/src/program.ts`, `core/compiled.ts`,
`core/program-bin.mjs`, a plugin's `bin/start.sh` or `.github/workflows/program.yml`.

Workit's TypeScript, compiled ahead of time by `bun compile` into one executable per system that
needs neither Node nor Bun (#1539). It is a bridge until the Rust port (#1254) is done: Rust answers
first, then this program, then Node. **It is on for Linux and macOS**, x64 and arm64 (`PROGRAM_TARGETS`). Windows
stays on Node: nothing stands behind a program that is missing there ([below](#hooks-and-mcp-servers-without-node)).

## How it works

- One program holds the command, and the hooks and MCP servers of the plugins. It takes the place of `node` in front of the same entry script: `<program> <package>/dist/index.js <args>`.
- It accepts an entry script only from a package of its own version (else exit 126), so code and
  program never mix versions. For a plugin of another version it has [a way of its own](#a-plugin-of-another-version).
- `core/program-bin.mjs` is the one place that knows whether it is on, where it is and how a hook
  asks it. Claude Code's launcher runs a copy, `bin/program-bin.mjs`; a test holds them equal.
- On Linux and macOS hooks and MCP servers start through `bin/start.sh`, which needs no Node
  ([below](#hooks-and-mcp-servers-without-node)). On Windows they start with `node`, and the launcher
  asks Rust, then the program.
- Without npm, the program answers the few npm calls Workit makes (`install/registry.ts`) and
  checks each download against the registry's sha512.
- Its package is `@workit-dev/program-<os>-<cpu>`, an exact optional dependency of the CLI.

| Variable | Meaning |
| --- | --- |
| `WORKIT_PROGRAM=1` | start the program where the switch is off (Windows) |
| `WORKIT_PROGRAM=0` | never start it |
| `WORKIT_PROGRAM_BIN=<file>` | the program to start in hooks (tests, only in a checkout) |

## When it does not answer

Missing, damaged, blocked by the system, out of time or unable to load a guard: Node goes on with the same
call. Without a Node a hook's tool call is refused, and `workit` names the line of `install.sh`. `workit` says so in one line; a hook does too and leaves a
`program_fallback` row, which `workit doctor` shows as `compiled_program`. A program that was never
installed is not worth a line in every hook, so there only `doctor` speaks. `workit upgrade` and
`install.sh` install it again where the installed CLI names one that is missing or does not say its version
(`programTrouble` in `install/program.ts`); they ask the registry for it once, and a registry that
lacks it is one line, not another install. One that lists it and then refuses its file has each upgrade
install the CLI again; the version before stays beside it, for a rollback by hand. Inside the program a hook
that cannot run exits 70 and leaves the call to Node; a YouTrack guard that cannot load refuses.

On Windows `cmd.exe` answers a file that is not a program with a dialog that waits for a click. The
package therefore holds the program's size, and `workit.cmd` compares it before it starts anything;
a file damaged without a change of size can still open that dialog.

A program that cannot start cannot say so once the shell has become it. So `workit` starts it for its
version first, and after that only once: the launcher empties `workit-program.started` beside it, and the
program fills it as soon as it runs. When it is empty, or older than the program, the version is asked
again. A program that a system blocks later, its file unchanged, or that is replaced by a file of an older
date thus costs one command; Node does the next and says so. `workit.cmd` on Windows still starts it twice.

Bun reads `BUN_OPTIONS` and `BUN_BE_BUN` before any code of the program, and some of their values end it. So
`workit` and `start.sh` start it without them, and a check or a server that Workit starts gets the person's
`BUN_OPTIONS` back (`personEnv`); Git's hooks under `workit git` do not. `workit.cmd` cannot: where such a value
ends the program, Node goes on. `start.sh` also takes away the options of Bun's engine (`BUN_JSC_*`, `JSC_*`):
a name or value that the engine does not know ends the program. A project's `.env` and `bunfig.toml`
are not read.

## Hooks and MCP servers without Node

`bin/start.sh <host> [mcp]` is one file with a copy in each plugin; `test/workit-core/start-sh.test.ts`
holds the copies equal, and equal to the constants of `program-bin.mjs`. A hook asks, and the first
that can judge the call answers:

1. Rust. Only its "nothing to say" is taken here, word for word; for anything else the next is asked.
2. The program, where it is on and of the plugin's version: the install's own, or one in `versions/` that an
   upgrade kept. It ends with 90 (`ANSWERED_EXIT`) when it judged the call, so no damaged or other file is
   taken for it: `sh` runs an empty file with exit 0.
3. Node: `PATH`, `$WORKIT_NODE`, the recorded one, a version manager's newest, Antigravity's own.
   One below 24 judges nothing: where a call may be refused it ends with no answer (`next` in `--asked`), and 4 is asked.
   `--asked <what> <since>` tells the launcher what was asked already, and since when. After a program that gave no
   answer a tool call that Node does not judge in time is refused, whichever file started them.
4. The program of [another version](#a-plugin-of-another-version).
5. Nobody. With the program on a tool call is refused where Workit itself is or was installed, and the
   session is told. With the program off, or with a plugin alone, the hooks are off and the session is
   told, as on a machine without a Node before.

What tells a machine with Workit from one with a plugin alone (`wk_refuses`): the link `current` of its
install, or `issued-install` in the state dir. The CLI writes that file when it has installed the program,
and `workit uninstall` removes it, also where the install itself is gone. It is among the files that the
registry guard keeps from agents. Both are looked for in the default folders too, so a variable can
add a place but hide none, except `HOME`, with which the host itself lives elsewhere.

Each that is asked has a time limit: 2 s for Rust, 8 s (Claude Code) or 16 s for the program
(`programLimitMs`), and for Node after a failed program 5 s more than that. Its output is read up to
a last line written when it has ended, so a process it left behind keeps nobody waiting.

`start.sh` works alike in every environment. It takes functions and its own names away, and puts the
system's tools first; what it starts gets the `PATH` as it came, and the system's tools after it. What
no hook needs goes too; proxies and `NODE_EXTRA_CA_CERTS` stay. What only tests set (`TEST_VARIABLES` in
`program-bin.mjs`) is read only where the core's sources lie beside the plugin; the launchers hold to
that too, so Windows has it. A variable that `start.sh` newly reads joins the table test of
`start-sh.test.ts` by itself; `hook-environment.test.ts` has the one with the real guards.

### A plugin of another version

A session that was open at an upgrade runs the older plugin, and a plugin can come before its command or
after it. Nobody is stopped for that. With a Node the plugin's own code goes on; without one the program of
another version judges, that of the install first, else the newest it kept:

    <program> --for-plugin <claude-code|codex|antigravity> <hook|mcp> <the plugin's folder>

Released plugins say this line to every later program, so it is only ever added to
(`workit-cli/src/program-plugin.ts`). The program judges whole, with its own code and the `assets/` of the
CLI beside it. It reads one thing from the plugin: its version, for the line that the session start then says.
An event that it does not know gets no answer, but a tool call before it runs is refused with that line. It
does not put Codex's agents in place: they are the plugin's own.

| Host | Linux, macOS | Windows |
| --- | --- | --- |
| Claude Code | `start.sh`, put in place by Workit (below) | `node` with `args`, so no shell |
| Codex | `command` | `commandWindows`: `node` |
| Antigravity | `start.sh`, and `node` after the `\|\|` | no `/bin/sh` there, so `node` after the `\|\|` |
| MCP server of Codex | `bin/launch-mcp` | `bin/launch-mcp.cmd`: `node` |
| MCP server of Antigravity | `bin/launch-mcp`, put in place by Workit (below) | `node` |

- `hooks.json` of Claude Code can name no system, and its `args` form cannot start a script on Windows.
  A line for both costs Windows a shell: in the real host without Git a tool call's hook then took
  560 to 800 ms in place of 120 to 280. Started by hand through Windows PowerShell 5.1 it took 2.1 to
  2.7 s at the first call of an account on x64, and on arm64 34 to 36 s and then 22 s at every call,
  past the 15 s the host waits; `node` took 0.1 to 0.2 s beside it, an empty PowerShell 0.3 s. So
  the plugin is shipped with `node` and `args`, and `core/hook-start.mjs` changes the installed copy on
  Linux and macOS: at every `workit` command, and after every hook that the program answers
  (`workit-cli/src/admin/claude-hooks.ts`, under 0.5 ms a start); on Node at each session start.
  Claude Code updates a marketplace like ours by itself only where the person turned that on (`/plugin`,
  Marketplaces; `autoUpdate` in `known_marketplaces.json`), and does it after a session has started, for
  the next one. So the new copy is changed before that, unless nothing of Workit but the Rust binary ran in
  between. Then, and after a `claude plugin install` or `update` by hand with no `workit` command after it,
  a session starts its hooks with `node`, as up to 5.1.0. Without a Node each is an error line there and no
  call is judged, until any `workit` command and a new session.
  It changes only what Claude Code itself put under `plugins/cache`, links resolved, and nothing in a
  git work tree: with the whole profile in git the hooks go on starting with `node`.
- `mcp_config.json` of Antigravity can name no system either, so it is shipped as in 5.1.0 and both
  installers change the copy they make (`core/mcp-start.mjs`). Both forms find the plugin by
  `$PLUGIN_ROOT`, else by the folder they start in; `agy` 1.6.7 gives both (**measured**).
- With `start.sh` gone in the middle of a session Claude Code and Codex show an error that says so and
  the call goes on, as up to 5.1.0 with their file gone; Antigravity goes on with `node`.
- Codex asks the person to trust a hook again when its command changes, and since October 2026 when any
  file of the plugin does, so at each upgrade. The command names neither Node, Rust nor the program:
  switching one on changes only `start.sh`.
- Codex gives an MCP server few variables; `env_vars` in `.mcp.json` names those `start.sh` reads.
- macOS runs `start.sh` with bash 3.2, which cannot read some of what newer shells can (see its head).
  To try it there is an image: `docker run --rm -v "$PWD:/w:ro" bash:3.2 bash -n /w/<plugin>/bin/start.sh`.
- Windows stays on `node`: nothing stands behind a program that is missing there, so the host would
  get no answer and the call would go on.

## What can go wrong

`scripts/prove-program-failures.ts` does each of these on Linux and macOS. "Node goes on" means that
the command, the hooks and the MCP servers work as without the program.

| What | How it ends |
| --- | --- |
| A mirror that lacks or forbids the package, or serves another file for it | npm installs the CLI without it and Node goes on; `doctor` says that it is not installed |
| The same without Node | `install.sh` ends in one line that names the package and what to run; an upgrade fails and leaves the old version in place |
| `npm install -g --omit=optional` | Node goes on |
| Windows, and a Linux of musl (Alpine) | npm passes the package over by its `os`, `cpu` and `libc`; `doctor` says "none for this system" |
| `current` put back by hand to a version without the program | each `workit` says in one line that Node runs it, until the next `workit upgrade` |
| A home where no file may start (`noexec`) | the hooks go on with Node and say so in one line; `workit` itself cannot start there, as without the program |
| A program that is damaged or gone | Node goes on; the next `workit upgrade` installs it again |
| The same without Node | each tool call is refused, also when the install was deleted; the refusal and `workit` name the line of `install.sh`, which installs it again |
| No Node, and a plugin older or newer than Workit | the installed program judges it; the session start names both versions |
| No Node, and a plugin that Claude Code updated by itself | the next hook that the program answers changes it, before the next session |
| No Node, and only the plugin of a marketplace | the hooks are off and the session is told |

- macOS: what npm or `curl` downloads carries no quarantine mark, and `bun compile` signs ad hoc, as arm64
  asks. A CI machine starts the program also with the mark and without a signature, so it cannot show
  what a person's Mac does with a marked file.
- Behind a company's proxy the program reads `HTTP_PROXY`, `HTTPS_PROXY` and `NODE_EXTRA_CA_CERTS`. It reads
  no `.npmrc`: without Node the mirror's address goes into `npm_config_registry`.
- The program of a plugin's own version is the best one for it. So a release that changes the CLI or one of the three
  plugins publishes all four (`PROGRAM_FAMILY` in `publish-changed-packages.ts`).
- npm never empties its cache, so an upgrade gives npm a cache of its own and removes it. What `npx`
  downloads stays in npm's cache.
- Its size is Bun's own: on Linux x64 48 MB packed and 100 MB unpacked, npm's packing being gzip at its
  best already. `strip` cannot read the file, and minified code saves 0.2 MB packed and 1.3 MB unpacked.

## What a person gets

`scripts/measure-program.ts` installs the same candidate without and with the program and starts both in
turn: `gh workflow run program.yml --ref <branch> -f measure=true` writes the table of each system into the
run's summary.

## What it cannot do

- It loads only what was compiled in. `import()` or `require()` of a computed path throws there, so
  `scripts/program-loads.ts` fails the build on one it does not know. Load by a constant path, or name
  the file in `COMPILED_PARTS` (`core/compiled.ts`) and take it from `compiledPart()`.
- `import.meta.url` names a file inside the executable. Use `ownFile(import.meta.url)`.
- `build-program.ts` leaves out modules only Bun has. One that Node has too must stay in, even when no
  code of ours names it: `ink` needs WebAssembly.
- It needs glibc. On Alpine and other systems of musl Workit stays on Node.
- Bun compiles only for the system it runs on, so each system has a CI job.

## When CI proves it

`program.yml` takes 11 to 12 minutes on Windows, so it runs on a PR, and on a push to `main`, only when
a file of its `paths` changed; always before a release, on the released commit (`ci.yml` calls it and
the `release` job waits for it); and by hand: `gh workflow run program.yml --ref <branch>`. A new script or
folder that the program or its proofs import goes into both lists. While `PROGRAM_TARGETS` is empty a
red run does not stop a release; with one system on it does, without any other change.

## Try it

```bash
bun run build
bun packages/workit-cli/scripts/build-program.ts /tmp/workit-program
bun scripts/prove-program.ts /tmp/workit-program          # the same bytes as Node
bun scripts/prove-program-install.ts /tmp/workit-program  # install, upgrade, break, remove
bun scripts/prove-program-failures.ts /tmp/workit-program # a mirror without it, Alpine, and more
bun scripts/measure-program.ts /tmp/workit-program        # Node against the program
bun scripts/test-program.ts /tmp/workit-program           # the tests of shipped code
```

All of it runs in throwaway homes and publishes nothing.

## Turning a system on

1. `program.yml` is green for that system.
2. A person publishes `@workit-dev/program-<os>-<cpu>` once by hand and sets up trusted publishing for
   it: npm cannot do that for a name that does not exist yet.
3. Name the system in `PROGRAM_TARGETS` (`core/program-bin.mjs`), copy the file to
   `packages/workit-claude-code/bin/`, name it in `wk_targets` of the three `bin/start.sh`, and change the
   test that holds the list.

The next release then builds the program for the systems on that list, publishes them before the CLI,
and the CLI installs its own. `scripts/install.sh` and `scripts/install.ps1` install Workit on a
machine without Node; they work from that release on. They trust HTTPS and the registry alone and
check no hash or signature of what they fetch; an upgrade checks the registry's sha512. Taking a system off the list undoes it: the
next release stops naming the package, and `workit upgrade` leaves the program behind.
