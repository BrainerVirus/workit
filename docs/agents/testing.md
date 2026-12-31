# Testing

Read before running anything beyond `bun run test`, or before adding a suite
that packs, installs or needs docker.

## Node or Bun

Development needs Bun alone. Tests start the shipped CLI, hooks and installers as
`node`, and `test/shared/node-runtime.ts` (run by a `bunfig.toml` preload) settles
what that is and prints it in one line, `… shipped code runs on …`:

- **Node**, when the one on PATH meets the support-matrix minimum (24).
- **Bun under the name `node`** otherwise: a folder in `.cache/bun-as-node/` goes first on
  PATH. `WORKIT_TESTS_ON=bun` picks it on a machine that has Node.
- **In GitHub Actions a missing or old Node fails the run**: only Node proves what users
  run. A job whose tests start no shipped code sets `WORKIT_TESTS_ON=bun` and installs none.

An import can work on Bun and fail on Node, so a green local run on Bun is not that proof:
wait for CI, or put Node 24 on PATH (`.node-version`).

Bun's version stands in `package.json` (`packageManager`), Node's in `.node-version`;
workflows read both files, and `test/artifacts/manifests.test.ts` holds them to
`SUPPORT_MATRIX`. To move Bun, change `packageManager`, `@types/bun` and `SUPPORT_MATRIX.bun`.
When the new one has other lint rules, `test/repo-rules/lint-rules.test.ts` fails and shows them:
store them with `bun test test/repo-rules/lint-rules.test.ts -u`.

## Local pins

When a live host (Claude Code `--plugin-dir`, OpenCode `file://` pin) loads a checkout, never run root `bun run build` or `bun run check` in
it: they replace bundles the host has loaded. Run lint, format, typecheck and
tests directly, work in a separate worktree, or build into an external target
directory (`bun packages/<pkg>/scripts/build.ts <target-dir>`).

A CLI built from a branch or `main` (`node <wt>/packages/workit-cli/dist/index.js`)
runs only against a throwaway state dir (`WORKIT_STATE_DIR`, or a temp `HOME`):
it may migrate the user's per-user stores (`threads.db`, `workit.db`,
`index.db`) to a schema the released CLI refuses, and only the user can undo
that, since agents may not write those files. Copy in the data the test needs.

## Real-host tests

Day to day, every host runs the released npm packages, unpinned, so
`workit upgrade` keeps them current. To verify a change in real conditions,
point the host at a worktree of the branch for the test only, then switch back.

| Host | Point at the worktree | Pick up a change | Switch back |
| --- | --- | --- | --- |
| Claude Code | `claude --plugin-dir <wt>/packages/workit-claude-code` (loads in place, shadows the marketplace plugin) | hook scripts on the next call; `/reload-plugins` for hooks.json, skills, MCP | start `claude` without the flag |
| OpenCode | `"plugins": ["file://<wt>/packages/workit-opencode"]` after `bun packages/workit-opencode/scripts/build.ts` | rebuild; OpenCode 2.x loads plugin code live, no restart; `opencode reload` for config | `"plugins": ["@workit-dev/opencode"]`, then `opencode reload` |
| Antigravity | in a throwaway repository `.agents/plugins/workit`, a copy of `packages/workit-antigravity` built with `scripts/build.ts <copy>`, and `agy --no-server --settings '{"trustedWorkspaces":["<repo>"]}' -p …`: it takes the place of the installed plugin of the same name there (`agy` 1.6.7) and changes no setting | rebuild, then a new session | delete the repository, and the conversations with `agy conversations clean <id>` |
| Codex | `codex plugin marketplace add <wt>`, then `codex plugin add workit@<name>` | new Codex session; re-trust changed hooks in `/hooks` | remove that marketplace, `codex plugin add workit@workit` |

To see OpenCode Desktop with a build, use an isolated `HOME`, XDG and `WORKIT_*` directories, a service port of
its own (`opencode service set port`) and a display of its own (Xvfb, `LIBGL_ALWAYS_SOFTWARE=1`); restart the
service after a new package. `--inspect-socket <file>` answers JSON-RPC (`tree`, `input`, `snap`, `record.start`,
`window.resize`, `quit`), so a script can press, read and picture the app.

Never repoint a host the user is working in. If the change needs a restart or
reload of a host that is in use, test it headless instead (`claude -p`,
`opencode run --standalone`, `codex exec`) or in a
container (OpenCode has one: `WORKIT_V2_HARNESS=1 bun test
test/opencode-v2/contract.test.ts`). If neither fits, ask the user to save their
work and close that host before you switch it, and switch it back after.

## Tiers

`bun scripts/test.ts <unit|packaging> [bun test args]` selects a tier; the
`PACKAGING` list in `scripts/test.ts` defines the split. Plain `bun test`
runs everything; `bun test <path>` runs one file.

Local runs (both tiers and `test:affected`) spread their files across workers
(`bun test --parallel=<n>`) and print the count: at most 4, one per core, and
one per 220 MB of available memory. `WORKIT_TEST_WORKERS=<n>` overrides it;
`--parallel` or `--isolate` passed as an argument wins. With `CI` set these
commands stay serial; the CI shards choose their own mode ([below](#ci-shards)).

- `bun run test`: the unit tier, everything not in `PACKAGING`, including
  `test/acceptance/` (`bun run test:acceptance` runs just
  `test/acceptance/deterministic.test.ts`).
- `bun run test:affected` (`workit check test-affected`): the unit-tier files
  a diff can affect (`scripts/test-affected.ts`). It reads the working tree
  against its merge base with `origin/main`, untracked files included, and
  runs each changed test file, the tests under `test/<pkg>/` that mirror a
  changed `packages/<pkg>/src/` module, and every test file that imports a
  changed module or test helper. A docs change (`docs/**`, root or `.github/`
  Markdown, a package README, `.gitattributes`) runs the docs tests CI's fast
  checks run (`DOCS_TESTS`) and any test that names the file; `CHANGELOG.md`
  next to other changes adds nothing. A change it cannot map (root config,
  `scripts/`, `bun.lock`, a skill or template, a package's `index` or `core.ts`, a fixture, or a
  module no test mirrors or imports) runs the whole unit tier and prints why;
  no diff runs nothing and exits 0. `--base=<ref>` diffs against another
  ref, such as a stacked branch's parent. Implementers run it while iterating, then
  `workit check test` once before reporting; verifiers always run the full
  `test` check, since an import grep misses what a module reaches indirectly.
- `bun run test:packaging` (slow): packs tarballs, runs npm installs and
  drives doctor against installed artifacts. Packing builds each adapter into
  a sandbox first (`packWorkspacePackages` in
  `test/shared/helpers/packages.ts`), so neither tier needs `bun run build`
  first.
  The packed Claude Code plugin is validated with `claude plugin validate
  --strict` (`WORKIT_CLAUDE_BIN`, else `claude` on PATH; CI pins the
  support-matrix version). A newer Claude Code also warns that the claude.ai
  plugin directory refuses a `bin/` folder; the test accepts that one warning,
  because `bin/` is how Claude Code puts `workit` on the agent's PATH, and
  fails on any other (#1060).

## Install on every system

`bun scripts/prove-install.ts` does what a person does, on the system it runs on, in temporary
homes. CI's `install` job runs it on Ubuntu, macOS and Windows for a PR that touches the CLI, a
plugin's packaging or a marketplace, and before a release. It installs Claude Code, Codex and
OpenCode from npm at the support matrix's versions, with no login and no model turn, then:

- Upgrade: installs 4.1.0 on all three, adds one rule and one setting of the person's own to each,
  upgrades to the packed candidate, and expects one version everywhere, the person's own kept, a
  second run that changes nothing, and a doctor without a row it cannot explain.
- Fresh: `npx <tarball> init --yes`, doctor, one hook of Claude Code and one of Codex started by the
  command their plugin registers, and the plugin `active` in OpenCode.
- Both end with the picker of `workit uninstall` in a real terminal. What may stay is `KEPT` in the
  script, each with its reason.

`test/shared/helpers/candidate-registry.ts` serves the packages: 4.1.0 from npm, then the candidate.
Other packages pass through it with retries, so a step that npm failed says `npm did not answer`
instead of blaming Workit. The marketplaces are this checkout's files in a local git repository. A
failed step does not stop the others, so one run shows every fault. Locally run it only in a
container.

## Model checks

`bun run models` checks Workit's own concurrent protocols with
[TLA-ts](https://github.com/aidenybai/tla-ts) (npm `tla`, a 0.0.x preview,
pinned exactly): it runs every order of a model's steps, and prints the states
it explored and, for each invariant that fails, the shortest trace.

`test/models/worktree-trash.tla.ts` copies `core/cleanup.ts`: two cleanups, a
restore, a purge, the user and a crash after any step never work on one
worktree at once, lose a commit before its days in the trash are over, delete
what the user changed or keeps, or delete a branch that a restore brought back.
A cleanup that checked a worktree earlier can still move it to the trash again
right after its restore; the branch stays.

Two models copy `packages/workit-opencode/src/v2/`. In both, two busy children
never share a worktree, and a worktree is free once nothing works there.
`opencode-launch.tla.ts` has two launches that name one worktree: a child also
never gets another's worker, and a judge never becomes an implementer.
`opencode-continue.tla.ts` has two messages to one child beside a rival launch,
on a host that starts, ends and answers in its own time: the row also follows
the host once the child's events and one look are handled.

A model is a second copy of the logic, so a pass says nothing about code that
moved on without it, nor about what its head comment lists as not modelled:

- Each exported step names the function it stands for (`Code:`), and
  `test/models/models.test.ts` fails when that function is gone or renamed.
  When you change what such a function does, change the model in the same PR.
- A step is one git command or file write. A read is in the same step as its
  write only when both are under one claim; an earlier read is its own step.
- Where the code awaits, a step begins at every `await` that asks someone. The
  table in the model's head has each `await` of the functions its steps name,
  and `test/models/models.test.ts` fails when the code has another. It counts
  every `await`, and does not check their order.
- A model says only what each step stands for, that rule, and a list of what is
  not modelled. Fix a defect in the code first. A limit that stays, or a defect
  until its fix, is a constant that lets it in and an entry in `MODELS`, named
  `known limit` with its PR or `not fixed yet`: the run fails once the model no
  longer has it. The fix of a defect changes the model and drops both.
- A model's constants are what the code does. `MODELS` in `scripts/models.ts`
  lists the bugs that setting one puts in, and the invariants that must then
  fail; a bug the model no longer finds fails the run. `--trace` prints each
  trace state by state. `--alone` takes minutes: it also checks that a bug
  marked `alone` breaks no other invariant.
- `tla` exits 0 for a file it could not check. The runner fails instead when a
  model does not load, has no invariant, runs no step, has an export TLA-ts
  skips, or does not end in 90 s.

Keep a model small (about 10,000 states a search; `parts` in `MODELS` splits
one): a few actors and unions of string literals. A protocol without a race
between processes or events belongs in a table test. CI's `model checks` job
runs when a model, the code it copies, the runner or the `tla` pin changes, and
on the release train; it reads that code's paths from `sources` in `MODELS`.

## Agent-behaviour eval

Changes to what agents see (hook text, nudges, denials, tool schemas, skills,
verb output) are proven against real failures, not prose (#425).

- `test/behavior/cases/*.json`: one sanitised hook payload or CLI call from a
  real session, with what the agent must and must not see (`kind`,
  `require`/`forbid` regexes, `maxLines`, `exit`). A case with `"open": "#n"`
  is a known defect and runs as an expected failure: the PR fixing #n drops
  the mark, so the case goes red to green. Add the case before the fix.
- `docs/qualification/context-budget.json`: the size of every agent-facing
  item. `test/behavior/context-budget.test.ts` fails on any drift; `bun run
  write:budget` rewrites it. Keys fall in two classes
  (`GATED` in `scripts/check-budget-growth.ts`):
  - Always-loaded, in every session: `bootstrap.*`, `hook.*`, `schema.*`,
    `skill.descriptions` (all skills' frontmatter descriptions),
    `cli.handoff.lines` and `cli.check.lines`. Weak models pay for this text
    every turn, so a char count cannot say whether growth is worth it; the
    bench does. A PR that grows one or adds a new one commits the free-model
    smoke summary, `evals/results/opencode-free/summary.json`
    ([eval.md](eval.md), `.github/workflows/context-budget.yml`), without
    requiring a paid model run; cut elsewhere first.
  - On-demand, loaded only when used: `cli.help`, `skill.<name>` (SKILL.md
    alone), `skill.<name>.refs` (its other `.md` files) and `agent.*`. Growth
    still needs `write:budget`, and CI lists it as "on-demand, no bench
    needed", but needs no bench run.
- A skill or agent edit also trips the 66-line cap
  (`test/workit-core/skill-set.test.ts`), the pinned phrases
  (`test/workit-core/methods.test.ts`) and `generated-copies.test.ts`, which a
  targeted test misses. `workit fanout brief` adds a `skills:` VERIFY line to
  any slice whose SCOPE has a `skills` or `agents` path segment outside a
  `docs` dir: `workit check skills` when the slice worktree's
  `.workit/checks.json` defines a `skills` check or group, else these four
  files by name, else "run the repo's skill and context-budget checks".

### Layer 2: local weak-model bench

Real models run only on the developer's machine, on free OpenCode models by
default (no API key, no paid run in CI; ledger decision mw6gvdys).
`bun scripts/eval/run.ts --tier smoke` runs each smoke case in `evals/cases/`
on free OpenCode models (`evals/results/opencode-free/`); passing `--model
haiku` opts into a headless `claude -p` run on your Claude Code subscription.
The runner grades the tool-call transcript without a model, caches the result
by case, model and Workit version, and caps model runs per invocation
(`--budget-runs`, default 3). Results live under `evals/results/<model>/` and
are committed with the change they measure. Cases, grading rules, tiers and
cost: [eval.md](eval.md).

## CI shards

Full runs (`push` to `main`, `schedule`, `workflow_dispatch`, and PRs with
unmapped or wide diffs) run `bun scripts/test.ts ci <ubuntu|macos|windows> <i>/<n>`:
bun picks each shard's files (`bun test --shard`), balanced by the per-file
durations in `test/timings/<leg>.json`. Ubuntu runs the unit tier as six
shards plus a separate packaging job; macOS (six shards) and Windows (sixteen)
run `test/workit-core` and `test/artifacts`, and Windows also every
`*launcher.test.ts` (`scripts/system-tests.ts`). A test whose point is Windows or
macOS lives in those two folders: the repo rule `test-on-its-system` catches a
gate (`skipIf(process.platform !== "win32")`) elsewhere, not a test that names no
system. Bounded PRs run only the affected
tests (`scripts/test-affected.ts --ci-plan` + `bun scripts/test.ts ci-affected`)
on a single runner per affected OS leg. Every shard spreads its files across
workers (`bun test --parallel`); Windows ran serially until Bun 1.5, since its
spawn-heavy tests timed out under parallel load (#415). `--parallel` includes
`--isolate`: every file gets a fresh `process.env`, cwd and globals.
Without it a file's leftover env (a
`WORKIT_CONFIG`, `PATH` or `HOME`) failed later, unrelated files by shard
order. The local `unit` and `packaging` tiers isolate too. The test preload
also drops every inherited `GIT_*` variable except `GIT_TERMINAL_PROMPT` (an
agent shell's `GIT_EDITOR=false` failed merges) and turns off git
auto-maintenance (`GIT_CONFIG_*`) in throwaway repos. Aggregator jobs
keep the required check names (`test (ubuntu-latest)`, `test (macos-latest)`,
`test (windows-latest)`).

Each run has one temp root, `<temp dir>/wkt-*` (`test/shared/run-temp.ts`): the
preload points `TMPDIR`, `TMP` and `TEMP` there, so a test need not remove what
it makes under `os.tmpdir()`. Under `--isolate` and `--parallel` it is one root
per file, so no worker removes another's. It goes when the file or run ends;
after `--bail`, Ctrl-C or a kill, a small watcher outside the run removes it
within seconds (not on Windows). A root left even so is removed by a later run
once it is a day old and its process is gone. A child whose env drops `TMPDIR`
still writes to the system temp dir: spread `process.env` into a child's env,
and never write `/tmp` by hand. `Bun.spawnSync` without `env` drops it too: it
passes the environment bun started with. A frame or snapshot that wraps a temp
path needs a root of fixed length (`wizard-golden.test.tsx`), and a test that
only looks for text in one renders it `UNWRAPPED` (`ink-tty.ts`).
Nothing else in the temp dir is touched.

The test preload (`test/shared/state-isolation.ts`) also sets the run marker
`WORKIT_TEST_RUN` to its temp dir, which every child process inherits, and
`WORKIT_NO_PRESSURE_GATE=1`, so the runner's own load never holds a heavy
check back (the pressure-gate tests inject their own reading). The
marker changes nothing a process reads: grants and the seal still come from
the OS account record (D15), so an agent that sets it gains nothing. It only
adds refusals: under it the seal, grant, workspace, host-permission, setup,
upgrade, install and completion writers (`admin/guarded-fs.ts`, core
`testRunWriteRefusal`) refuse any file under the account's host settings,
`~/.config`, `~/.local/share`, `~/.local/bin` or Workit's dirs, naming it, and
host CLI installs aimed there are not run. Keep grant assertions in-process,
where the preload swaps the grants home. A test that strips `WORKIT_*` from a
child's env uses `stripsWorkitKey` (`test/shared/helpers/env.ts`), which keeps
the marker. `test/shared/real-state-guard.ts` snapshots the
account's `workspaces.json`, its seal and the host settings Workit writes
(Claude Code, Codex, OpenCode) at preload and fails the run naming
any file that changed (#859). Drive a verb that writes host or config state
(`upgrade`, `setup`, `install`, `uninstall`, `doctor --fix`, `workspace`) with
a temp `HOME` in `io.env` or its deps, never the real home.

No file may dominate a Windows shard, since one file never splits across workers: the forge suites
are split by area under `test/workit-core/forge/` (shared harness in
`forge/shared.ts`), and the cleanup claim and trash suites into
`cleanup-claim*.test.ts` and `cleanup-trash*.test.ts` (`cleanup-claim-world.ts`,
`cleanup-trash-world.ts`): one file of 7 to 11 minutes was the wall time of a
run. Windows shards cache the installed `node_modules` trees,
keyed by OS and the `bun.lock` hash with no fallback key (a cold
`bun install` took 70-75 s; the bun download cache restored slower than that).
`bun install --frozen-lockfile` still runs after the restore.

The Windows test steps set `TEMP` and `TMP` to a folder on `D:`, the faster disk. It is
`runneradmin` under its short 8.3 name `RUNNER~1`, as in the runner's default path on `C:`.
`test/workit-core/short-temp-path.test.ts` makes its own temp dir in that default one: it
keeps a temp dir on another drive than the checkout, and its short path, covered.

Every shard uploads the durations it measured (`timings-<leg>-<i>` artifacts).
`bun scripts/refresh-timings.ts` writes the median of the last three green main
runs into `test/timings/<leg>.json`. Before Bun partitions shards,
`scripts/test.ts ci` writes a temporary timings file seeding any file missing
from `test/timings/<leg>.json` with the median known duration, leaving the
committed file untouched while tests run (so `test/scripts/timings.test.ts`
still checks the committed file), and copies the temp file back to
`test/timings/<leg>.json` only after Bun's `--update-timings` rewrites it with
the shard's real measured durations. That balances new unmeasured test files
across shards without leaking synthetic weights; more than 15% missing still
fails `test/scripts/timings.test.ts`.

### The checkout's own store

A test never opens the store of the checkout it runs from, `<git common dir>/workit`
(a linked worktree has its clone's), in process or through a child: a fixture task left
there becomes the active task of a real branch (#1336). Give every call a temp repo as
its `cwd` or root, and never point `TMPDIR` inside the checkout: a temp dir there that
is no repo of its own resolves to the checkout's store, which is how that task got in.
A shell fixture uses `set -e` or `git -C <repo>`, since after a
failed `cd` a script goes on in the checkout.

- `test/shared/store-guard.cjs`, the first preload, makes each call that opens, lists,
  creates or removes something there throw. `NODE_OPTIONS` and `BUN_OPTIONS` load it into
  every node and bun child too. `store-guard.ts` then fails the test, naming its file, the
  call and the path, even when a hook failed open. Another live session does not load it,
  so what that writes at the same time never fails a run.
- In GitHub Actions `scripts/test.ts` also compares the whole store before and after each
  tier or shard: it prints `store unchanged (<n> entries)`, or fails with the entries that
  changed, though not the test.
- The guard does not see `node:fs/promises`, a static `bun:sqlite` or `node:sqlite` import,
  a worker thread, a program that is not node or bun (`cat >` in a shell), or a child whose
  env has neither variable: spread `process.env` into a child's env. The comparison sees
  what those write and leave there. What they only read, `Bun.file` included, neither sees.

### Timeouts

`bun scripts/test.ts` (both tiers and every CI shard) passes a 120 s per-test
default instead of bun's 5 s. It is there to end a test that hangs, not to
judge speed: bun kills the children of a test past its budget, so a tight one
shows as "git was killed" on a busy machine. A `--timeout` you pass wins. The
numbers live in one place, `test/shared/timeouts.ts`; never write a per-test
number for load, as a lower one takes the default away:

- `spawnHeavyTimeout()`: the same 120 s for a plain `bun test <file>`. Use it
  for a file whose tests run git or spawn the CLI
  (`setDefaultTimeout(spawnHeavyTimeout())`) or as the third argument of one
  such test.
- `windowsScaled(ms)`: a budget you need for another reason (a worker deadline,
  a spawn `timeout`) scaled 3x on Windows.

Wait for a condition, with the test's own budget as the only bound. `fs.watch`
on macOS returns before the watch is up and never reports what happened until
then: fire the event by hand (`lease-own-wake.test.ts`), or change the file
until the first event arrives (`lease-wake.test.ts`).

A timeout under load is a symptom first: look for a held handle (an EBUSY `rm`
on Windows wants `rmSync(..., { maxRetries, retryDelay })`), a busy-wait, a
network round trip (`npm install --prefer-offline` against the restored npm
cache) or an unbounded spawn before scaling the budget. Jobs time out after
15 minutes; nothing retries a failed test.

### Docs-only PRs

PRs touching only `docs/**` (outside `docs/qualification/`), root/`.github/`
Markdown, or `packages/*/README.md` skip the test legs (`changes` job, covered by
`test/artifacts/ci-changes.test.ts`). The test files that read other repo docs
(`DOCS_TESTS` in `scripts/test.ts`, including `test/artifacts/docs-commands.test.ts`,
`docs-links.test.ts`, `diagram-twins.test.ts`, `test/workit-cli/docs-cli-table.test.ts`,
`dir.test.ts`, and `test/workit-core/workit-paths.test.ts`) run in
"fast checks" as `docs-tests`, which every PR runs; add a new docs-reading test
to `DOCS_TESTS` in `scripts/test.ts`.

### Line endings

`.gitattributes` checks every text file out with LF (`* text=auto eol=lf`), and
fixtures, `testdata`, goldens and snapshots carry their own `eol=lf` rule, so a
Windows checkout never turns a byte-compared fixture into CRLF.
`test/workit-core/gitattributes.test.ts` fails, naming the file, on any committed
fixture that resolves to neither `eol=lf` nor `-text`. A test that compares
bytes of a file outside those paths needs its own `.gitattributes` rule.

## Opt-in suites

- OpenCode v2 docker suites (`test/opencode-v2/{contract,lifecycle,matrix}.test.ts`) sit
  in the packaging tier but report as skipped unless `WORKIT_V2_HARNESS=1` is
  set and docker is available. CI runs them only on demand or with the
  `opencode-v2` PR label (`.github/workflows/opencode-v2-harness.yml`).
- The weak-model bench runs locally only (`bun scripts/eval/run.ts`, see
  [eval.md](eval.md)); no workflow calls a model.

## Rust

`crates/` has its own gates, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`
and `cargo test`, and its own workflow (`.github/workflows/rust.yml`). That starts on every
PR and builds only when the Rust files change; `native gate` is its one result, not a
required check yet. `bun run check` and `ci.yml` need no Rust.
How to build and what the workflow proves: [native.md](native.md). The store's tests
(`crates/wk-store/tests/`) make git repositories and run `workit-paths.mjs`, so `cargo test`
needs `git` and `node` on PATH. A test that opens the store sets `WORKIT_STORE_DIR`:
moving only `HOME` or `XDG_DATA_HOME` would write verdicts to the user's real gate journal
once the gates exist ([store.md](../specs/store.md#what-a-gate-reads)).

## Lint, format and types

All three are Bun's own commands, so they need no package: `bun lint` (type-aware, reads
`.oxlintrc.json`), `bun fmt` (`.oxfmtrc.json`) and `bun check`. The scripts pass `--no-script`,
since a package script named `lint` or `check` would run instead. `bun run typecheck` keeps what
it checked in `.cache/` and rechecks only what a change affects. Your editor needs its own TypeScript.

## CI-only checks

CI also runs `bun run knip` (unused files/exports and reachability),
`bun run doctor` (react-doctor on the CLI UI; success ends with `react-doctor: scanned <n> files, 0 issues`, any warning exits non-zero, and a run that never prints that line did not pass), actionlint and zizmor, which
`bun run check` does not, and lints the PR title with commitlint. Run knip after deleting or moving exports.

## Git hooks

`lefthook.yml` runs `bun fmt --check` and `bun lint` on staged files, and commitlint from
`node_modules`, never `bunx` (an unpinned download in a worktree without an install). The
format job only checks: `git commit -- <paths>`, which `workit git commit` runs,
hooks against a temporary index, so a fix made there reaches the commit but not
the real index and leaves `git status` at `MM`. Reinstall once
per clone with `bun run hooks:install`; it also removes the absolute lefthook
path (for example another worktree's `node_modules`) that `lefthook install`
bakes into the shared `.git/hooks`. `test/artifacts/install-hooks.test.ts`
covers both with a temp repo and a linked worktree.

`bun run hooks:install` also registers `merge.workit-generated-json.driver`, which `.gitattributes`
applies to `docs/qualification/context-budget.json`: a key-wise three-way merge
(`scripts/merge-generated-json.ts`) where a key both sides changed keeps the larger number, so
parallel PRs rebase without a conflict; run `bun run write:budget` afterwards (the drift test asks
for it). If `bun` cannot run, a `git merge-file` fallback leaves normal conflict markers. GitHub runs
no custom merge drivers, so a PR whose base moved on the same key still needs a local rebase.

`.gitattributes` also sets `CHANGELOG.md merge=workit-changelog`, which `bun run hooks:install`
does not register: run `workit changelog driver install` once per clone
([changelog guide](../guides/changelog.md)) so two branches' `[Unreleased]` entries merge without
a conflict and a rebase never puts back entries a roll moved into a release (#896). Without it git
merges `CHANGELOG.md` as plain text.
