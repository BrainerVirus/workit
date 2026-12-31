# The compiled program

Read before touching `packages/workit-cli/src/program.ts`, `core/compiled.ts`,
`core/program-bin.mjs` or `.github/workflows/program.yml`.

Workit's TypeScript, compiled ahead of time by `bun compile` into one executable per system that
needs neither Node nor Bun (#1539). It is a bridge until the Rust port (#1254) is done: Rust answers
first, then this program, then Node. **It is off**: the build, the tests and the packing run in CI,
and nothing publishes, installs or starts it.

## How it works

- One program holds the command and the hooks of Claude Code, Codex and Antigravity. It takes the
  place of `node` in front of the same entry script: `<program> <package>/dist/index.js <args>`.
- It accepts an entry script only from a package of its own version (else exit 126), so code and
  program never mix versions.
- `core/program-bin.mjs` is the one place that knows whether it is on, where it is and how a hook
  asks it. Claude Code's launcher runs a copy, `bin/program-bin.mjs`; a test holds them equal.
- Hooks still start with `node`: the launcher asks Rust, then the program. So they need a Node, and
  they gain less than the command does.
- The launchers of MCP servers (`launch-mcp`) stay on Node.
- Without npm, the program answers the few npm calls Workit makes (`install/registry.ts`) and
  checks each download against the registry's sha512.
- Its package is `@workit-dev/program-<os>-<cpu>`, an exact optional dependency of the CLI.

| Variable | Meaning |
| --- | --- |
| `WORKIT_PROGRAM=1` | start the program where the switch is off |
| `WORKIT_PROGRAM=0` | never start it |
| `WORKIT_PROGRAM_BIN=<file>` | the program to start in hooks (tests) |

## When it does not answer

Missing, damaged, blocked by the system, of another version, out of time or unable to load a guard:
Node goes on with the same call. `workit` says so in one line; a hook does too and leaves a
`program_fallback` row, which `workit doctor` shows as `compiled_program`. A program that was never
installed is not worth a line in every hook, so there only `doctor` speaks. Inside the program a hook
that cannot run exits 70 and leaves the call to Node; a YouTrack guard that cannot load refuses.

On Windows `cmd.exe` answers a file that is not a program with a dialog that waits for a click. The
package therefore holds the program's size, and `workit.cmd` compares it before it starts anything;
a file damaged without a change of size can still open that dialog.

`BUN_OPTIONS` with `--preload` in the user's environment stops the program at its start (Bun
refuses it there), so Node runs Workit for them.

### Hooks that start without Node

Tried on 2026-12-30 on six systems with a static hook entry, and not built. Linux and macOS: yes for
all three hosts, through a small `sh` file that starts the program, else Node; a missing or damaged
program still ended in a refusal of a guarded command. Windows: the program starts, but nothing stands
behind it, so when it is missing or damaged the host gets no answer and the call goes on. Claude Code
can refuse there with `"onFailure": "block"` on the hook (2.1.295 or later, read, not tried), which
stops every matching call; for Codex and Antigravity no such setting was looked for.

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
bun scripts/test-program.ts /tmp/workit-program           # the tests of shipped code
```

All of it runs in throwaway homes and publishes nothing.

## Turning a system on

1. `program.yml` is green for that system.
2. A person publishes `@workit-dev/program-<os>-<cpu>` once by hand and sets up trusted publishing for
   it: npm cannot do that for a name that does not exist yet.
3. Name the system in `PROGRAM_TARGETS` (`core/program-bin.mjs`), copy the file to
   `packages/workit-claude-code/bin/`, and change the test that holds the list empty.

The next release then builds the program for the systems on that list, publishes them before the CLI,
and the CLI installs its own. `scripts/install.sh` and `scripts/install.ps1` install Workit on a
machine without Node; they work from that release on. They trust HTTPS and the registry alone and
check no hash or signature of what they fetch; an upgrade checks the registry's sha512. Until then
only CI runs them, for the install without Node. Taking a system off the list undoes it: the
next release stops naming the package, and `workit upgrade` leaves the program behind.
