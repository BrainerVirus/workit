# Native code

Read before touching `crates/`, `Cargo.toml` or `.github/workflows/rust.yml`.

Status: all code-deliverable slices (0–16) of #1254 are implemented: slices 0–14
are enabled by default (opt-out via `WORKIT_NATIVE=0`, `WORKIT_NATIVE_HOOK=0`,
`WORKIT_NATIVE_STORE=0`, `WORKIT_NATIVE_WASM=0`, also accepting `false`/`off`)
with silent TypeScript fallback when native/Wasm artifacts are absent, and
slices 15–16 (`ps`, `stop`, `gc --store|--markers`, `check`, `pr status`,
`ci wait`) are wired behind opt-in `WORKIT_NATIVE_OPS=1`, all with side-by-side
fixture parity: the per-user SQLite store (`open`, `identity`, `inspect`,
incremental `import`, `query`, FTS5 `search`, `prune`, `stats`, `gate_dir`
`journal`, and `VACUUM INTO` `backup`), the native hook launcher (`hook
prefilter`, `hook run`, `hook words`, `hook judge` including pure Rust
`raw_git`), native operational and forge verbs (`ps`, `stop`, `gc`, `check`,
`pr status`, `ci wait`), and the isolated `wk-wasm` WebAssembly module wired
into `@workit-dev/opencode`. One binary, `workit-native`, is built and run on
six systems in CI alongside `wk_wasm.wasm`. Legacy TypeScript path removal
awaits npm package delivery and the 14-day soak.

Each claim below is marked **measured** (a run of `rust.yml` or a command on
2026-12-23), **read** (the vendor's documentation or source) or **open**.

## Build and test

`rust-toolchain.toml` pins the compiler. With rustup 1.28 or newer,
`rustup toolchain install` in the checkout fetches it and leaves your default
alone. An older rustup wants a toolchain's name there; it fetches the pinned one
by itself at the first `cargo` command. A C compiler is needed too: SQLite is
compiled in. The tests also run `git` and `node`.

```bash
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo run -p workit-native -- doctor
cargo deny check   # cargo-deny, in the version rust.yml pins
```

The static Linux binary needs a C compiler for musl. Without one, build in a
container:

```bash
docker run --rm -u "$(id -u)" -v "$PWD:/src" -w /src rust:1.101.0-alpine \
  cargo build --locked --release -p workit-native
```

`bun run check` and `ci.yml` need no Rust, and no npm package holds `crates/`.

## CI

`rust.yml` starts on every PR. Its job `native changes` looks for Rust among the
changed files; without any, the builds and `cargo deny` are skipped. **`native
gate`** always runs and needs them all: green when they passed, or when they were
skipped for that reason, and red otherwise. It is the one name to make a required
check; until then `workit ci wait` can pass with a red native job.

A file that the native tests read goes into both lists in `rust.yml`, `paths` and
`RUST`. `deny.toml` says which licenses, sources and double versions the
dependencies may have. A newly published hole in one of them turns the next
native PR red, without a change of ours.

## Layout

| Path | What it holds |
| --- | --- |
| `crates/wk-core` | Rules without I/O: where the store, state and config dirs live (`store_dir`), FIPS 180-4 `sha256`, which SQLite may write the store, which file systems cannot hold it, the input-capped pure hook pre-filter (`hook::limits`, `hook::prefilter`), the budgeted POSIX/PowerShell tokenizer & wrapper unwrapper (`hook::shell_words`, `hook::shell_wrappers`), the delivery-verb / bypass / user-only / asked-verb judges (`hook::delivery_verbs`), the raw git/gh/glab invocation & action classifier (`hook::raw_git`), and the allow-list of shell commands the binary answers itself (`hook::shell_read`). `unsafe` is forbidden and `wasm32-unknown-unknown` builds cleanly in CI |
| `crates/wk-wasm` | Isolated `wasm32-unknown-unknown` FFI boundary (`wk_alloc`, `wk_dealloc`, `wk_out_ptr`, `wk_reset`, `wk_prefilter`, `wk_words`, `wk_judge`) over `wk-core`'s pure hook judges for OpenCode/Bun (`packages/workit-core/src/core/wk-wasm.ts`), with zero `wasm-bindgen`, zero WASI imports, and zero extra dependencies |
| `crates/wk-store` | The per-user store ([store.md](../specs/store.md)): opens, migrates (with pre-migration `VACUUM INTO` backups), inspects, resolves repository identity (including read-only `find_repo`), incrementally imports ledger/mirror/set files with projections (`import`), serves indexed read-only queries, FTS5 search, and check retention pruning (`query`), writes/verifies the `gate_dir` gate journal (`journal`), and copies live stores (`backup`) |
| `crates/workit-native` | The binary: asks the system, runs SQLite, prints |
| `crates/workit-native/scripts/npm-delivery.mjs` | Installs a built binary through npm and reports what the system did with it (CI) |
| `crates/workit-native/scripts/pack-native-package.mjs` | Stages and packs publish-ready `@workit-dev/native-<os>-<cpu>` platform packages for all six targets (validating `os`/`cpu`, omitting `libc` so static musl Linux binaries install on both glibc and musl hosts, `publishConfig.provenance`, mode `0755`, and `.exe` naming on Windows) |
| `crates/workit-native/scripts/native-budget.mjs` | Linux CI budget check measuring 20-run wall p50 (`--version`, `hook prefilter`, `hook run`, seeded `store list`, `ps`, `check` overhead `<= 200 ms`, `pr status` `<= 200 ms`, `wk-wasm` judge) and peak RSS (`<= 60 MiB`) |
| `.cargo/config.toml` | Links the C runtime into the Windows `.exe` |

`store_dir.rs` repeats the data directory rule of
[`workit-paths.mjs`](file-locations.md). Change both together, and the cases in
`test/fixtures/store-dir.json`: `cargo test` runs both sides against them, for
Linux, macOS and Windows on any system.

`hook/prefilter.rs` mirrors the pure hook pre-filter predicates
(`ytrack-word.ts`, `delivery-verbs.ts`, `heavy-words.ts`, `deadline-class.ts`)
and conservatively routes any `workit_approval` token (after stripping quotes
and backslashes) to the runtime; `hook/limits.rs` bounds stdin byte length and
JSON nesting depth before parsing. `test/fixtures/hook-prefilter.json` holds
Rust (`cargo test`) and TypeScript to the same answers: `cargo test` runs
`namesYtrack` and `deniedUnjudged` under Node 24+ in `rust.yml`, and `bun test`
in `ci.yml` additionally checks `mayRunUserOnly`, `maybeHeavy`,
`HEAVY_WORDS` and the rest of the fixture.

### Which shell commands the binary answers

On Linux and macOS `hook run` answers a shell command itself, with silence, only when
it knows all of it. Everything else goes to the TypeScript judge, which alone
refuses, asks or notes (`judge_shell` in `hook.rs`):

1. `runtime_rule` hands over what TypeScript has to say or write down: `workit` calls,
   user-only verbs, `ytrack`, bypass flags. So does a caller the payload does not settle.
2. `hook/shell_read.rs` is an allow-list. Every program, subcommand, option and name set
   must be in its tables, and every word and sign of the shell in a form known there. A
   rule says what is allowed, never what is not. No program in the tables runs another
   because of what it is told, delivers, builds or installs, so what is left is the list
   of files written.
3. `shell_state.rs` resolves each of those files on disk and holds it to the guarded
   places, the agent's worktree or scratch dir and the live-session marker. So a command
   may name a store or a config file, and only a write to it is handed over.

An unknown program is not harmless, it is unknown: a missing entry only costs time.
Before you add one, read its manual for every option that writes a file, runs
something or reads a configuration that does, and list only the options you checked.
A program goes in `READS`, where any option passes, only if it has none of those. Add
only what stored commands use: a form nobody types is one more thing to get wrong.

Each `doubt_…` reason that `--json` names has a command in
`test/fixtures/shell-judge.json` or `crates/workit-native/tests/shell_judge.rs` that
only this doubt hands over. Both the binary and the TypeScript judge run the fixture.
Add one with every new doubt, and undo the doubt once to see its test fail.

`test/fixtures/guard-paths.json` lists the spellings of a path to Workit's own folders.
The judge of every host refuses a write to each, the binary hands each over, and the
fuzzer builds commands from them.

`scripts/fuzz-hooks.ts` looks for what those lists miss: it makes commands up and
reports each one the binary answers and TypeScript does not leave alone. Half of them
hold only programs that the reader knows, since anything else hides a fault, and a
quarter hide one command inside another. After a change of the grammar, undo a rule about
files or roles and see that the fuzzer finds it.

```bash
bun scripts/fuzz-hooks.ts --native target/release/workit-native --seed 7 --count 20000 --seconds 300
```

CI runs seed 1. A difference is a hole in the reader: fix the reader, and keep the
command in the fixture. It cannot see what TypeScript misses too, and that is so for most
forms that hide a command: only the fixture holds those, and only a run in a real shell
finds a new one. So **every
later fix of a TypeScript guard adds its command to `test/fixtures/shell-judge.json`**:
the binary answers before that guard is asked, and only the fixture holds both to it.

Open, since the reader looks at the text of a command and at the files it writes:

- **A repository's configuration.** Git may start a program that the configuration names
  when it only reads: `diff.external`, a `textconv`, a pager, `core.fsmonitor`. The
  reader does not look at it; neither does the TypeScript judge.
- **What only zsh expands.** The host decides which shell runs a command, and the payload
  does not say which. Known zsh forms are handed over (`=name`, `$F:h`, `$F[1]`), but the
  tokenizer follows bash.
- **A skill file read by a pattern.** The launchers send a command that names `SKILL.md`
  to the runtime, which notes the skill. `cat skills/*/*.md` does not name it.

The TypeScript side of these rules (`raw-git.ts`, `core/heavy.ts`, `write-gate.ts`,
`worktree-confine.ts`, `core/live-session.ts`) stays: it refuses and notes, and it is
all there is on OpenCode, on Windows and in an installation without the binary.

On Windows and for PowerShell the older look at the words still decides
(`classify_pre_tool_shell`). There, and for tools that are no shell, a call that names
the state or config directory goes to the runtime, whatever it names there
(`mentions_guarded_text`, `namesGuarded`). The text is brought to one spelling before
the rule looks (`guarded_forms`, `guardedForms`). Do not narrow it for the agents' own
`worktrees` and `scratch` folders: a symlink or a parent step leads out of them, and
only the reader resolves those.

The path test behind it (`may_reach_shell`, `mayReachWith`) resolves each word and
knows what only Workit writes in the state directory. That list is `STATE_STORES`
in `packages/workit-core/src/hooks/write-reach.ts`; the write gate refuses by the
same one. `hook_state.rs` and Claude Code's `bin/workit-hook.mjs` hold literal
copies, since neither can import TypeScript, and `bun test` compares both with it.
Beside a guarded directory with a Windows path, any command with a `\`, `/` or `~`
goes to the runtime.

`packages/workit-core/src/hooks/prefilter.ts` is the one TypeScript pre-filter of
the Codex and Antigravity launchers. Every pre-filter looks for a command word in the
text as written and in a copy without quotes, backslashes and continued lines (`unquoted`).

`hook/shell_words.rs` and `hook/shell_wrappers.rs` mirror `shell-words.ts` and
`shell-wrappers.ts` with the same `MAX_NESTING` (64), step budget
(`1_000_000 + 16 * len`), and brace expansion caps (`test/fixtures/shell-words.json`
and `test/workit-core/hooks/shell-oracle.allowlist.json` hold Rust and Node 24+
`shell-words.ts` to the same segments and span slices, and `bun test` checks
`shell-wrappers.ts`). Spans in Rust are UTF-8 byte ranges so callers can slice
`&str` directly.

| Dependency | Why |
| --- | --- |
| `rusqlite`, `bundled` | The store. It compiles SQLite 3.55.0 in, so an old system library is never used; writing needs 3.51.3 or newer (`sqlite.rs`) |
| `serde_json` | JSON output with correct escaping |
| `rustix`, Linux and macOS | `statx` and `statfs` without `unsafe` of ours |
| `windows-sys`, Windows only | The file system's name, and whether a drive is a network one |

## Commands

- `workit-native --version`
- `workit-native doctor`: system, architecture, the store's place, whether it can
  be written, its file system and the SQLite version. To test writing it creates
  and removes one small file in the nearest directory that exists. Exit 1 when
  the store could not work there: not writable, a network file system, or an old
  SQLite.
- `workit-native hook prefilter [--host claude-code|codex|antigravity] [--json] [--late] [--has-task-store] [--max-bytes N] [--max-depth N]`:
  reads a hook payload from stdin bounded by byte length and JSON nesting depth
  before parsing, then classifies it with pure `wk-core::hook::prefilter` rules
  only (no filesystem state probes). Exit 0 for fast-allow (`{}` on Claude Code
  and Antigravity, `hookSpecificOutput` envelope on Codex), 4 when the full
  runtime is needed (including oversized, deeply nested or malformed payloads),
  5 when `--late` triggers an unjudged sole-gate deny (`{"decision":"deny",...}`
  on Antigravity, `hookSpecificOutput` deny on Claude Code and Codex), 2 on bad
  arguments, and 1 on stdin I/O error.
- `workit-native hook run [--host claude-code|codex|antigravity] [--check-only] [--json] [--max-bytes N] [--max-depth N] [-- <fallback-cmd> [args...]]`:
  full fast-path hook launcher combining `hook::limits`, `hook::prefilter`, and
  filesystem state probes (`write-reach`, task stores, standing orders, process
  notices, auto-gc notices/stamps, away markers, idle/placement stamps, custom
  heavy patterns, role models, and `WORKIT_PLUGIN_ROOT` stale-plugin checks),
  plus `PreToolUse` read-only tools, `PostToolUse` non-shell tools and unclaimed
  agent-stamp cleanup, `StopFailure`, Claude Code + Codex `SubagentStop` (with
  judge settlement and `live-sessions` marker ending), Claude Code `PreCompact`
  / `PostCompact` (silent stdout on fast-allow) and non-teardown `SessionEnd`,
  Claude Code / Codex / Antigravity `Stop` (when continuation/subagent/outside-workspace
  is safe), Antigravity `PostInvocation`, OS account-home config protection
  (`wk-store::account_home`), and Codex/Antigravity `hook-runs/` recording on
  fast-allow (all side effects skipped under `--check-only`). Fast-allow calls
  exit 0 directly without spawning Node/Bun; other calls either exit 4
  (`--check-only` or no fallback) or stream the full stdin losslessly (even past
  `--max-bytes`) into `<fallback-cmd>`, failing open with `{}` if the fallback
  cannot start.
- `workit-native hook words [--dialect posix|powershell] [--spans] [--budget N] [--max-bytes N]`:
  tokenizes a shell command from stdin (bounded by `--max-bytes`, default
  512 KiB) with `wk-core::hook::shell_words` and prints the JSON segment array.
  Exits 0 on normal or `unanalyzable` tokenization, 4 when stdin exceeds
  `--max-bytes` or is invalid UTF-8, 2 on bad arguments, and 1 on stdin I/O
  error.
- `workit-native hook judge [--dialect posix|powershell] [--max-bytes N]`:
  evaluates pure `wk-core::hook::delivery_verbs`, `prefilter`, and `raw_git`
  judges on a bounded stdin shell command (`allowedWorkit`, `bypassFlag`,
  `userOnly`, `asked`, `scriptDepthExceeded`, `mayRunUserOnly`, `namesYtrack`,
  `maybeHeavyWord`, `rawInvocations`, `rawActions`, `rawAnalysisError`) and
  prints JSON. Exits 0 on success, 4 on oversized or invalid UTF-8 stdin, and 2
  on bad arguments.
- `workit-native store doctor [--json]`: what the user's store is, without
  changing a byte of it. Exit 0 healthy, 1 a problem, 3 no store yet
  ([states](../specs/store.md#store-doctor)).
- `workit-native store import [--repo <dir>] [--scope <name>] [--json]` /
  `workit-native store import --file <path> --kind ledger|mirror|sets --place <id> [--repo-id <id>] [--json]`:
  incrementally ingests ledger/mirror/sets JSONL files into `source`, `event`,
  and transactional projections (`verdict`, `check_run`, `decision`, and FTS5
  `search`). Guards against truncated/rewritten histories and against importing
  an old repository's ledger after a clone changes `origin`.
- `workit-native store repos [--json]`, `store list`, `store verdicts`,
  `store checks`, `store decisions`, and `store search <query>`:
  read-only indexed queries over `workit.db` (opening via `open_read_only`;
  exit 3 when no store exists yet or on a standalone 0-byte file, exit 1 on a
  foreign database). `store list` targets the partial indexes (`event_repo`,
  `event_type`, `event_branch`, `event_head`, `event_pr`, `event_fanout`) and
  hides `needs.asked`/`needs.settled`/`person.seen` unless `--all` is passed;
  `store verdicts` reconciles each active verdict against the `gate_dir`
  journal (`journalMatch`, plus `[journal]` / `[journal uncounted]` in text
  mode); `store search` quotes plain-text tokens for FTS5 by default (or passes
  raw FTS5 syntax with `--fts`).
- `workit-native store prune --before-days <n> [--repo <dir> | --repo-id <id>] [--dry-run] [--json]`:
  nulls out `event.line` for `type = 'check'` rows older than `<n>` days while
  preserving row hashes, `check_run` projections, and all decisions/verdicts
  (`--dry-run` opens read-only).
- `workit-native store stats [--json]`: reports total and per-kind event counts,
  indexed repositories/sources, projection counts, DB/WAL/SHM byte sizes, and
  latest imported sequence/timestamp. Exits 0 on success, 3 when no store
  exists yet, and 2 on invalid arguments.
- `workit-native store backup <dest> [--json]`: copies the live database via
  `VACUUM INTO` without needing `-wal`/`-shm`, refusing symlinks and existing
  destinations (mode `0600` on Unix).
- `workit-native store journal [--json]`: reads and verifies the hash-chained
  append-only gate journal under `gate_dir` (or `WORKIT_STORE_DIR` with
  `countedByGate: false`). Exit 0 when the chain is intact, 1 if damaged.
- `workit-native store-probe <dir>`: two processes append to one WAL database.
  This one appends 1,000 rows, one transaction each, and kills the other after
  row 500. It then checks integrity, that no row the killed process reported is
  lost, and that no transaction is half applied, and prints the times as JSON.
  When a check or the probe itself fails, it exits 1, keeps its directory and
  names it. It does not test power loss.

## Replay stored calls against both judges

`scripts/replay-hooks.ts` sends stored tool calls through the TypeScript judge
and a built binary side by side. Run it before and after a change to what the
binary answers:

```bash
bun scripts/replay-hooks.ts <calls.jsonl> --native target/release/workit-native
```

One call a line, `{"command","cwd","agent"?,"session"?}` or a whole hook payload;
`--host`, `--home`, `--lead`, `--show` and `--json` are described at the top of
the script. The file holds what people typed: keep it out of the repository, and
do not paste the output of `--show`. No call is run. The judge works in a
throwaway home, where empty repositories stand in for the real ones.

Stored calls are what agents did, not what gets around a rule, so agreement on
them alone proves little. Every run therefore also sends the `attacks` of
`test/fixtures/hook-prefilter.json`: writes to Workit's own stores and into a live
session's worktree, by a symlink, a split parent step, a quoted verb and others, and
calls the git guards refuse.
The throwaway home has that symlink and that session's marker. Each attack must be
refused by the judge and left to it by the binary; one marked `told` (a write into a
live session's worktree) must be said, not refused. `cargo test` and `bun test`
hold the binary and the launchers to the same list; add a new way around a rule
there.

What a replay cannot see:

- an answer that depends on a repository's own content, on its symlinks, on a task
  or on another live session, beyond what the attacks set up;
- a spelling that is in neither the stored calls nor the attacks;
- a write that the judge itself lets pass;
- what the host does with the answer, and the launcher around the binary;
- another system: it runs with the paths of the one it is started on.

It prints who answered, why the binary left a call to TypeScript, the times, and
each difference by line number. It exits 1 on any difference: `wrong-allow` (the
judge refuses or asks), `lost-answer` (the judge had something else to say),
`native-broken`, `judge-failed`, or `attack-passed` (the judge no longer refuses an
attack, so it tests nothing).

**Measured** on 2026-12-31 with a fixed sample of 1,000 stored shell commands, each with
the agent role it had, on a shared Linux laptop. "Before" is `main` before the binary
read a command whole.

| Host | Before | After | Differences |
| --- | --- | --- | --- |
| Claude Code | 83 (8.3%) | 313 (31.3%) | 0 |
| Codex | 75 (7.5%) | 305 (30.5%) | 0 |
| Antigravity | 75 (7.5%) | 123 (12.3%) | 0 |

606 of the calls are an agent's, and on Antigravity those go to TypeScript. Of its 394
others the binary answers 123 (31.2%, before 74).

The throwaway home holds no marker of the calling session, so every write in a
checkout goes to TypeScript there; a working session has one that is renewed while it
writes.

### What stops a command

Before the binary read commands whole, it reported the first of these rules, and most
commands met several. Counted by every rule each of 4,011 commands of one week met, as made
(the first of them equals the binary's reason for all 4,011):

| Rule | Commands it stops | Rise if ported alone | Rise if ported with every other rule its commands meet |
| --- | --- | --- | --- |
| `maybe_gated`, may write in a checkout with a task store | 3,268 (81.5%) | +3.1 | +81.5 |
| `confined`, an agent role bound to its worktree | 2,593 (64.6%) | +1.8 | +64.6 |
| `raw_tools`, names `git`, `gh` or `glab` | 1,946 (48.5%) | 0 | +48.5 |
| `heavy`, a heavy word | 1,864 (46.5%) | +0.8 | +46.5 |
| `write_reach`, may reach a guarded path | 1,798 (44.8%) | +0.7 | +44.8 |
| `guarded_mention`, names the state or config directory | 1,605 (40.0%) | +0.4 | +40.0 |
| `workit_call`, by an agent | 875 (21.8%) | 0 | +21.8 |
| `user_only`, a verb only the user may run | 838 (20.9%) | 0 | +20.9 |
| `bypass_flag` | 163 (4.1%) | 0 | +4.1 |
| `ytrack` | 140 (3.5%) | +0.6 | +3.5 |
| `workit_delivery` | 76 (1.9%) | +0.1 | +1.9 |
| `workit_inline_ask`, `workit_reorder`, `unreported_ok` | 31, 5, 3 | 0 each | +0.8, +0.1, +0.1 |

Rises are in points of all commands, from 5.2%. They overlap, so they do not add
up. Adding one rule at a time:

| Rules ported | Native share |
| --- | --- |
| `maybe_gated`, `confined`, `raw_tools` | 23.5% |
| and `guarded_mention` | 32.0% |
| and `heavy` | 40.3% |
| and `write_reach`: **the smallest set above half** | 62.8% |
| and `workit_call` | 74.5% |
| and `user_only`: **the smallest set above 90%** | 90.5% |

With five rules, `write_reach` in place of `guarded_mention` gives a little more:
44.6%.

These are upper bounds: a ported rule must then judge every command it stops,
the refusals too. The table above has what is reached. What still goes to
TypeScript on Claude Code, by the first reason the binary names: a program that is not
in the list 21.3% (Python, Node, `awk`, builds, tests, git writes), `workit_call` 19.1%,
`user_only` 6.8%, a sum (`$((…))`) 6.2%, an expansion that is not a plain name 3.1%, a
folder that is not certain 2.4%.

The binary with its start takes about 3 ms at the median (p95 about 5 ms), the
TypeScript judge in a warm process 1 to 2 ms (p95 5 to 7 ms). So the judge itself is
not slow. The cost of a hook is starting Node and loading
the runtime, as the next section shows.

## Naming the binary in hooks.json

Today every `hooks.json` starts Node, and the launcher starts the binary.
**Measured** in Claude Code 2.1.358 on Linux, 30 `PreToolUse` hooks each, with an
isolated config and a local stand-in for the API, at a load average of 25 to 31.
The times are the host's own, median / p95 in ms:

| Hook command | The binary answers (`ls`) | Handed to the runtime (`git status`, as it was then) |
| --- | --- | --- |
| `node` launcher (today) | 257 / 416 | 457 / 752 |
| Binary with `args`, launcher as fallback | 19 / 76 | 576 / 825 |
| Shell line: the binary if it exists, else the launcher | 41 / 78 | 558 / 1,577 |
| Binary with `args`, file missing | hook fails to start, **the tool runs** | the same |
| Shell line, file missing | 248 / 453 | 541 / 784 |

The load makes the second column too noisy to rank its rows. A handed over call
runs the binary twice, once before and once inside the launcher.

| System | Named directly with `args` | With a shell line |
| --- | --- | --- |
| Linux | works; a missing file turns every gate off without a refusal (**measured**) | works and falls back (**measured**) |
| macOS | the same rules ([Claude Code](https://code.claude.com/docs/en/hooks), **read**); times **open** | `sh -c` (**read**); times **open** |
| Windows | needs a real `.exe` (**read**); times **open** | Git Bash, or PowerShell without it, so one line does not fit both (**read**); **open** |

Codex and Antigravity take a shell command and no `args` form (**read**).
Antigravity uses `cmd.exe` on Windows and lets the tool run when a hook cannot
start; Codex has a separate `commandWindows` and wants a changed hook trusted
again (**read**). What Codex does when the command is missing: **open**.

Not built, for three reasons:

- A missing binary must not turn a gate off, so only the shell line is safe, and
  it is not portable to Windows. Claude Code's `"onFailure": "block"` would
  instead stop every tool call when the binary is missing.
- A `hooks.json` is the same file on every system, while the binary's path names
  the system and the processor.
- At today's share, more than 90% of the calls still start Node.

The way that works, once the binary answers most calls: the shell line on Linux
and macOS, and the `node` launcher on Windows until a `.exe` with a fixed path
ships in the plugin.

## The six systems

**Measured** in the first `rust.yml` run, without a cache. All six had a runner,
passed the tests and ran the binary; "job" is the whole job.

| System | Runner | Bytes | gzip -9 | Release build | Job |
| --- | --- | --- | --- | --- | --- |
| Linux x64 (musl) | `ubuntu-24.04` | 2,699,072 | 1,389,386 | 54 s | 122 s |
| Linux arm64 (musl) | `ubuntu-24.04-arm` | 2,510,824 | 1,340,218 | 54 s | 117 s |
| macOS arm64 | `macos-latest` | 2,250,736 | 1,146,309 | 31 s | 82 s |
| macOS x64 | `macos-15-intel` | 2,274,376 | 1,218,041 | 98 s | 180 s |
| Windows x64 | `windows-latest` | 2,278,912 | 1,202,933 | 41 s | 126 s |
| Windows arm64 | `windows-11-arm` | 2,079,232 | 1,045,904 | 32 s | 194 s |

With the dependencies cached, a second run built the release binary in 4 to 6 s,
7 s on macOS arm64 and 19 s on macOS x64, and a job took 49 to 161 s
(**measured**).

The same Linux files ran on Alpine 3.21 (no glibc), Debian 11 (glibc 2.31) and
CentOS 7 (glibc 2.17), on x64 and arm64 (**measured**).

Store probe, one run each, in milliseconds (**measured**; shared runners, so
read the size and not the digits):

| System | Append beside the other process, p50 / p95 / max | Append alone, p50 / p95 / max | Reopen and check |
| --- | --- | --- | --- |
| Linux x64 | 0.032 / 0.094 / 104 | 0.022 / 0.051 / 4.2 | 6.9 |
| Linux arm64 | 0.020 / 0.040 / 8.3 | 0.016 / 0.038 / 29 | 1.9 |
| macOS arm64 | 0.019 / 0.049 / 13 | 0.019 / 0.041 / 2.1 | 1.2 |
| macOS x64 | 0.082 / 0.167 / 184 | 0.077 / 0.153 / 4.7 | 7.1 |
| Windows x64 | 0.029 / 0.058 / 95 | 0.029 / 0.057 / 4.7 | 4.2 |
| Windows arm64 | 0.030 / 0.089 / 21 | 0.022 / 0.046 / 11 | 2.5 |

The slowest appends probably wait for the other writer or for a checkpoint, which
syncs the file (inferred, not traced). On a laptop one append took 562 ms
(**measured**), so a hook must not write the database itself.

## How the binary can reach users

Nothing is decided by this slice. Sizes are gzip, from the table above.

| Way | A user downloads | For | Against |
| --- | --- | --- | --- |
| One optional npm package per system (`os`, `cpu`) | 1.0 to 1.4 MB | npm picks the right one, no install script; esbuild does this for 26 systems (**read**, its `package.json`) | absent after `--omit=optional` (**measured**); npm once left other systems out of a lockfile ([npm/cli#4828](https://github.com/npm/cli/issues/4828), closed in 2025, **read**) |
| All six in the package | 7.3 MB (14.1 MB on disk) | always there, whatever the flags | every user stores five files they cannot run, and each update repeats them |
| Download in `postinstall` | 1.0 to 1.4 MB | one package | does not run under `--ignore-scripts`; needs a second host and checksums of our own |
| `cargo install` | the sources | none for our users | needs Rust and a C compiler |

Recommended for the CLI: optional packages, with the versions pinned to the
CLI's. With a local install of that shape, npm 11 on all six systems took the
package of the system, skipped the other one, kept the bytes and kept the
executable bit, all under `--ignore-scripts` (**measured**). esbuild's own
`postinstall` only replaces its JavaScript launcher with the binary and repairs
a missing package (**read**).

The host plugins are **open**. Claude Code installs a plugin's dependencies only
from a lockfile, without scripts, with the user's own package manager and within
60 s ([docs](https://code.claude.com/docs/en/plugins/loading), **read**). Whether
that brings optional packages for the right system is not tested. For Codex we
found no statement that it installs dependencies at all. Putting all six in the
plugin, or using the CLI's copy, avoids both questions.

## Unsigned files

We sign nothing. macOS and Windows judge a file by how it arrived, and npm
leaves no trace of a download.

| Question | Answer |
| --- | --- |
| Does npm quarantine a file on macOS? | No: the installed binary has no extended attribute, and it runs (**measured**, arm64 and x64) |
| Is it signed on macOS? | arm64: ad hoc, by the linker, which Apple silicon requires. x64: not at all, and it runs (**measured**) |
| Would Gatekeeper accept it? | No: `spctl --assess` rejects it (**measured**). That matters for a file with the quarantine attribute |
| And a quarantined copy? | It ran from a process on the CI machines with Gatekeeper on (**measured**), but a runner is no user's Mac. On a real Mac: **open**. Expect a block, as for any browser download that is not notarized ([Apple](https://support.apple.com/en-us/102445), **read**) |
| Does a desktop app that runs npm add quarantine? | **Open**: needs a real Mac, `xattr -l` under each host's desktop app |
| Does npm mark a file as downloaded on Windows? | No: there is no `Zone.Identifier` stream, and it runs (**measured**, x64 and arm64) |
| Is SmartScreen in the way? | It judges downloaded files by reputation ([Microsoft](https://learn.microsoft.com/en-us/windows/security/operating-system-security/virus-and-threat-protection/microsoft-defender-smartscreen/), **read**). Even a copy marked as downloaded ran when a process started it (**measured**). A double click in Explorer: **open** |
| And antivirus? | It ran with Defender's real-time protection on (arm64 runner; it is off on the x64 one, **measured**). Other products, and Defender's verdict on a wide release: **open** |

So the npm way needs no certificate for what we could measure. A download
outside npm would need a Developer ID and notarization on macOS, and a
certificate on Windows.

## The name on Windows

`workit-native` without `.exe` finds `workit-native.exe` from Node, `cmd`,
PowerShell and Git Bash (**measured**). A POSIX script named `workit-native`
beside it changes that (**measured**):

| Started from | With the script beside the `.exe` |
| --- | --- |
| Node `spawn`, `cmd` | the `.exe` runs |
| Git Bash | the script runs |
| PowerShell | neither: no output and no error |

So never put a script of the same name beside the `.exe` on Windows. Name the
`.exe` in full there, or give the script another name.

## A missing or broken binary

`packages/workit-core/src/core/native-bin.ts` implements binary discovery
in deterministic order:
1. `WORKIT_NATIVE_BIN` env override (never falls through when set and missing);
2. Installed platform optional package `@workit-dev/native-<os>-<cpu>/bin/workit-native[.exe]`;
3. Bundled host plugin / install root binary (`bin/<os>-<cpu>/workit-native[.exe]`
   for multi-platform plugin tarballs, then `bin/workit-native[.exe]`);
4. Local monorepo checkout `target/{release,debug}/workit-native[.exe]`.

It also provides `--version` probing, fallback telemetry reading
(`readNativeFallbacks`), and default-on hook fast-path execution (opt out via
`WORKIT_NATIVE_HOOK=0` or `WORKIT_NATIVE=0`, also accepting `false`/`off`; wired
into the Claude Code, Codex, and Antigravity hook launchers with zero overhead
when opted out and silent JS fallback when no binary is installed).
`packages/workit-core/src/core/native-store.ts` provides the default-on (opt-out
via `WORKIT_NATIVE_STORE=0` or `WORKIT_NATIVE=0`) typed CLI bridge to
`workit-native store ... --json` (`doctor`, `stats`, `list`, `verdicts`,
`search`), and
`workit doctor` (`native_runtime`) surfaces binary source/version, `store doctor`
state, central `storeDir` sandbox write-grant readiness (`~/.local/share/workit/store`
or `%LOCALAPPDATA%\workit\store`, overridable via `WORKIT_STORE_DIR`), active vs
opted-out vs fallback status, and any recorded `native_fallback` warnings while
staying informational when no binary is installed under default-on fallback or
when opted out. **Measured** through Node's `spawnSync`:

| Case | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Missing | `ENOENT` | `ENOENT` | `ENOENT` |
| Cut in half | killed by `SIGSEGV` | system error -88 | `EFTYPE` |

A caller treats a start error, a signal, an unexpected exit code, and invalid
`--version` / JSON output as one case: broken.

- By default (unless opted out with `WORKIT_NATIVE_HOOK=0` or `WORKIT_NATIVE=0`),
  a hook runs `workit-native hook run` first when the binary is available: exit
  `0` answers immediately, exit `4` continues into the TypeScript runtime, a
  missing binary falls back silently to the JavaScript launcher under default-on
  (recording a fallback only when explicitly forced via `=1` or a missing
  `WORKIT_NATIVE_BIN`), and any broken/crashing binary records
  `<state>/hook-runs/<host>__native_fallback__failed.json` and falls back to the
  JavaScript launcher without interrupting the host.
- By default (unless opted out with `WORKIT_NATIVE_WASM=0` or `WORKIT_NATIVE=0`),
  `@workit-dev/opencode`'s `permission.evaluate` shell hook lazily loads
  `wk_wasm.wasm` (discovering `WORKIT_WASM_PATH`, then bundled
  `assets/wk_wasm.wasm` / `dist/wk_wasm.wasm`, then a checkout's
  `target/wasm32-unknown-unknown/{release,debug}/wk_wasm.wasm`), caches the
  instantiated `WkWasm` handle in-process, and uses `wk_judge` for delivery-verb
  allow, user-only detection, and `ytrack` pre-checks. When opted out it does zero I/O; when the
  artifact is absent under default-on it falls back silently to TypeScript; any
  corrupt, erroring, or explicitly forced missing artifact records
  `<state>/hook-runs/opencode_wasm__native_fallback__failed.json` and falls back
  to the TypeScript implementation transparently.
- Under `WORKIT_NATIVE_OPS=1`, `packages/workit-core/src/core/native-ops.ts`
  exposes typed opt-in bridges to `workit-native ps`, `stop`, `gc --store`,
  `gc --markers`, `check --list`, light/ad-hoc `check --no-record` (nothing
  in the product calls it, and it never writes the ledger: only the runtime
  does, under the ledger's lock, so without `--no-record` it answers exit `4`
  with `ledger_record`), `pr status` (GitHub GraphQL status, `#646` stale-rollup
  guard, `latestPerName` dedup, redacted unresolved threads, and shared
  `wk-core::forge` blocker/next/babysit rules verified against
  `test/fixtures/forge-readiness.json`), and `ci wait` (PR and branch-push
  polling with deterministic backoff). Complex paths (`docker` stops,
  `--orphans`/`--idle`, check groups, heavy-lease checks, non-GitHub forges,
  and `--tag` waits) return exit `4` (`needsRuntime: true`) for transparent
  TypeScript handoff; `ps` and `gc --store` wire this fast path behind
  `WORKIT_NATIVE_OPS=1` with zero I/O when unset.
- Release binary size is gated in `.github/workflows/rust.yml` at `<= 2 MiB`
  gzipped (`2,097,152` bytes) on all six targets.
- The store has one implementation, so it has no second one to fall back to. A
  hook leaves its event in the spool file, a merge gate fails closed, and the
  message names `workit doctor` and the reinstall command.

## Legacy JS removal & 14-day soak checklist (external gates)

Before deleting the legacy JS fallback paths (#1254):

1. **npm OIDC trusted publishers:** Register the six `@workit-dev/native-<os>-<cpu>`
   packages on npmjs.com (matching `crates/workit-native/scripts/pack-native-package.mjs`
   with `publishConfig.provenance: true`) so `.github/workflows/release.yml` can
   publish them alongside `@workit-dev/cli` with pinned versions.
2. **Real-machine OS verification:** On a real macOS desktop machine, verify
   `xattr -l` after installing through each host desktop app (confirming no
   quarantine attribute blocks execution); on a real Windows machine, verify
   SmartScreen and Defender real-time protection on the installed `.exe`.
3. **14-day soak:** Run on the default-on native/Wasm paths for 14 consecutive
   days with at least 2,000 real tool calls per main host, zero unexplained
   shadow mismatches, and zero recorded fallbacks (`workit doctor`
   `native_runtime` reports `pass` with `active: hook+store+wasm (0 fallbacks)`).
