# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Version model.** Semantic-release computes published versions from
> Conventional Commits. Each PR adds its entries under [Unreleased]; an entry
> belongs to the first `workit-dev-v*` release whose tag holds it, and
> `workit changelog roll` moves released entries into that version's
> section. A GitHub release lists its version's entries first, then the
> generated list of PR titles.

## [Unreleased]

### Added

- `models.roles` and `models.lead` now support first-class `t3code` precedence when T3 Code is leading (`T3CODE_THREAD_ID`), plus an optional `provider` (`providerInstanceId`) field for cross-provider `delegate_task` routing with provider-native option keys (`variant`, `thought_level`, `effort`); standalone `agy`, `opencode`, `claude`, and `codex` continue to use their own host configs
- `workit models show` now displays configured fallback chains even when the primary provider is healthy, includes `antigravity` in enforcement reporting, and shows `models.whenUsedUp` whenever non-default

### Fixed

- `workit upgrade` and automatic updates running inside the compiled `workit-program` binary now hand off to the newly installed version's own `workit-program` (or Node >= 24 when switching off) instead of re-executing the old binary against the new entry script (exit 126)
- Specific host keys in `models.roles` / `models.lead` (`antigravity_t3`, `antigravity_cli`, `codex_desktop`, `codex_cli`) now take precedence over their broader family key instead of being shadowed by it
- OpenCode registered `workit-*` role agents now recover immediately to their primary model on the next spawn after a usage limit resets instead of staying on the stale registered fallback
- `workit sessions` and `workit stats` now read idle WAL-mode Codex SQLite databases cleanly via `?immutable=1` fallback when no `-wal` exists, eliminating `codex: unable to open database file` warnings
- `workit fanout worktree create <slice> --base <base>` (or `--tier <tier>`) now creates an unplanned slice without requiring `--branch` even when another plan exists in the repository
- `workit doctor` (`config_schema`) now warns when a config file's `$schema` URL still points to the retired `@brainervirus` scope
- Antigravity SessionStart instructions now remind agents up front to run heavy commands through `workit check`, avoiding avoidable `heavy_command` hook denials

## [5.2.0] - 2027-01-01

### Fixed

- Workit's guards answer more evenly on every host, protect its own files and your settings better from an agent's slip, and keep you waiting less on a big command; the hooks' time limit can no longer be changed
- A long open question and its recommendation are shown whole in OpenCode Desktop's card, in `workit catch-up` and everywhere else
- In T3 Code `/wk-catch-up` works in Claude Code and Codex threads, Antigravity's agent says the catch-up that no screen showed, and `workit doctor` names the agents there without Workit
- `workit pr land` goes on when another merge makes only the changelog conflict
- `workit sessions search` finds what you wrote below a pasted line of Claude Code
- On a slow Windows machine the lookup of the PATH no longer gives up
- In the terminals of Antigravity and T3 Code agents Workit no longer offers its update, and commits of an Antigravity session name that session (#1567)
- On Antigravity the start of a helper is judged in both forms of the call, and `workit doctor` names the `agy` version and warns below 1.5.30
- On Claude Code, Codex and OpenCode Workit's checks also judge a call whose folder no longer exists
- In T3 Code a message from another agent or a scheduled task no longer ends `workit away`, and the catch-up reaches you in OpenCode threads
- `workit install` and `workit upgrade` work when an old Node comes first in the terminal, and say in one line when there is no Node 24
- On Antigravity the questions of an agent are kept and closed by their answer, a helper has the orders and limits of its role, and the hooks start where the app has no `node` on its path
- Several `workit gc --unstaged --apply` at once no longer give way to each other until all give up
- On Windows two sessions that hit a usage limit at the same moment no longer both send the same helper again

### Added

- In Claude Code and Codex threads of T3 Code the catch-up is a card with each open question, its recommendation and a comment box that answers in the chat
- Where Workit cannot tell you from an agent, as in T3 Code's terminal, it asks you in a small window of your system instead of refusing; an agent can ask you there too
- Folders with the notes of finished work are packed small after 7 days without use, every file compared before it goes, and stay readable for 400 days; `workit gc --packed` lists, searches and brings them back

### Changed

- On Linux and macOS Workit needs no Node any more: it also comes as one compiled program, and most commands, and the hooks that say something, answer about 3 to 8 times as fast on Linux and 2 to 4 times on a Mac. Each version is 37 to 46 MB more to download; `WORKIT_PROGRAM=0` switches it off. Windows and Alpine stay on Node
- `workit git commit` refreshes Workit's own commit hook, so `workit doctor --fix` is no longer needed for it
- `workit setup` allows the commands that ask in Workit's own window in Claude Code and Codex, so you get one question; `workit upgrade` does it for an earlier setup
- On Linux and macOS the hooks start without Node and judge a harmless command about ten times faster; after this upgrade Codex asks once to trust the Workit hooks again

## [5.1.0] - 2026-12-31

### Added

- **OpenCode Desktop shows the catch-up in a card** above the message box. It opens by itself when you come back after four hours, on a new day or after you said you were leaving; `/wk-catch-up` shows it at any time. Quote a question, write your comment, and both go into your message. Desktop asks once to enable Workit's window part (#1548, #1562)
- **A password for one command is typed into a hidden field in OpenCode**, never into the chat: a line above the message box says who asks and Ctrl+Y opens the field; Desktop shows it in a window. The command gets it once, its output is masked, nothing is saved. On by default, `"secretField": "off"` turns it off (#1534)
- **Workit keeps what you typed and what agents answered** in Claude Code, OpenCode and Codex sessions for 400 days, on your machine only and with known forms of secrets masked. Find it with `workit sessions search`, delete it with `workit sessions forget`, turn it off with `"sessionWords": "off"` (#1553)
- **A pull request shows its proof**: Workit writes the checks and the review into it from its own records, and `workit pr create` asks once for a picture when something visible changed (#1520)
- `workit stats` shows by role, model and effort how many first reviews passed, and a role's `effort` reaches OpenCode as the model's variant (#1530)

### Changed

- **The catch-up replaces the Desktop panel.** It comes by itself only after four hours away, on a new day or when you said you were leaving, in at most eight lines with the first open question on top (#1524)
- **Commands have short names:** `/wk-catch-up`, `/wk-next-model` and `/wk-sessions`. In OpenCode the old `/workit-catch-up` and `/workit-next-model` are gone; Claude Code still knows its old names (#1548)
- **Guards get out of the way:** they refuse only what protects a remote, your yes, Workit's own records or a worktree of another session, and give advice on the rest. In a throwaway repository a commit may skip its hooks; a push may not. `WORKIT_LIVE_SESSION=override` is gone (#1531)
- **Only a list under "Needs you" asks you something.** The newest list replaces the older one, and what it leaves out stays in the catch-up until it is settled (#1522)
- **Guards start faster:** on Claude Code and Codex the native binary answers about three in ten shell commands itself, those that clearly only read, without loading Workit's full check; on Linux and macOS. All others get the full check as before (#1543)
- **The README, the guides and the website name Antigravity and T3 Code** and say for each what works there and what does not yet (#1564)

### Removed

- `workit launch` and `workit breaks`, with the settings `breaks` and `breaksSetAt`: start a host as usual; its own setting decides when a long session is compacted (#1538)
- `workit requests` and `workit sessions ask`, `loop` and `resume`, with the settings `requests` and `requestsModels`. Requests that an older version wrote down are kept, and `workit doctor` says where (#1533)
- `workit machine` and its note in `workit pr create` (#1528)
- The settings `models.enforce`, `models.allowLeadOverride` and `fanout.tierModels` are no longer read; `workit doctor` names them (#1530)

### Fixed

- The automatic cleanup no longer removes the worktree of a helper that has not committed yet, nor the notes of a worktree that is gone, and its notice names the command that brings a worktree back (#1542)
- A catch-up that could not be shown yet is no longer lost when a short break crosses midnight (#1549)
- `workit ci` shows the log of a failed job with a new `gh` again, and `workit ci wait` no longer answers with the run before a push (#1527)
- Paths to Workit's own folders are recognised in more spellings, Windows paths with backslashes included (#1523, #1547)
- `workit pr create` no longer takes the root key `workspaces` in the guides for a removed setting (#1536)
- `workit ci rerun --failed` and `--run` wait up to 20 minutes for the failed run to end instead of refusing (#1554)
- On Windows and macOS a killed commit whose process number is in use again is no longer taken for a running one, so `workit gc --unstaged` puts its changes back (#1554, #1561)
- When two failed reviews stop a third, the refusal says who records the ruling and with which command; an unknown plan name in `workit fanout` shows the three nearest plans, not all of them (#1554)
- What only you may run, such as `workit grant set`, is refused in the shell of every supported host's agent, Antigravity and T3 Code included (#1565)
- Questions that an agent lists with only their id in front, without `-` or a number, are read one by one instead of as one question (#1551)

## [5.0.1] - 2026-12-30

### Fixed

- Antigravity install and `workit upgrade --hosts=antigravity` now resolve the canonical plugin directory to `~/.gemini/config/plugins/workit` even when `GEMINI_HOME` points inside a T3 Code provider directory (`~/.t3/userdata/providers/antigravity/<hash>`), and guard against self-symlinking across both `antigravity-install.ts` and `install-plugin.mjs`
- `workit doctor` `native_runtime` now discovers OpenCode V2 timestamped Wasm caches (`~/.cache/opencode/npm/@workit-dev/opencode@*/<timestamp>/node_modules/@workit-dev/opencode/assets/wk_wasm.wasm`) newest-first instead of reporting `wasm: JS fallback`
- `workit-native --version` and `workit-native doctor` now embed `WORKIT_NATIVE_VERSION` at compile time (falling back to `CARGO_PKG_VERSION` in dev), fed from `.github/workflows/release.yml`'s read-only `version` job via `analyze-release-scope.ts --next-version` so released binaries report the released semver without dirtying `Cargo.lock`

## [5.0.0] - 2026-12-29

### Added

- `workit review plan [--branch <b|HEAD> | --pr <n>]`, per-branch review round cap (refusing a 3rd passing verdict with `rounds_exhausted` until a decider ruling while still accepting `failed` and `blocked`), red-CI verdict refusal (`ci_red`) surfaced in `workit pr status` and judge spawn gates, verdict `tier`/`model`/`round`/`--escalate` metadata with `workit stats` failures by tier, judge tier resolution (`none|light|standard|hard`) with tiered `models.roles.reviewer`/`verifier` config compatibility, UI component and custom React `use*` hook path risk refinement, implementer tier floor on risk-path slices, and delta recheck scope (`recheckDelta`) naming only changed files, direct callers and earlier findings (#1261)
- `workit stats --audit` now falls back to forge `workit/verdict` commit statuses when no local ledger exists (or with `--source statuses`, naming the source explicitly as attestation rather than ledger proof and classifying pre-status merged PRs as `unknown_pre_status`, while keeping the local ledger as the authoritative default), and the Monday release train in `.github/workflows/ci.yml` runs a separate, non-blocking, read-only `verdict-audit` job that posts coverage and gaps to the job summary (#1133)
- `workit sessions loop [<brief>] [--prompt <text> | --brief <text> | --file <path>] [--check <name>…] [--host <host>] [--model <model>] [--max-rounds <n>] [--tail <lines>] [--timeout <s>]` outer driver (no daemon): runs a headless host inside a linked git worktree for up to `--max-rounds` (default `3`), runs configured checks via `workit check <name>` after each round, records every round (`sessions.loop.round`) in the ledger, feeds the failing check's name, exit code, and bounded log tail into the next round until checks pass, and stops cleanly with a summary and next step without ever merging or loosening workspace grants (#1138)
- `workit catch-up` and `workit catch-up --agent` now show a capped **Not landed** section for recent branches with unlanded commits or open PRs that nobody is actively running on, dropping each branch once it is merged, closed or deleted without listing old branches of the repository (#1434)
- `workit pr land <n…>` to land several verified pull requests one after the other: updates behind-base branches in an isolated worktree (rebasing onto `origin/<base>` with `--force-with-lease`, falling back to merging `origin/<base>` when a rebase conflicts on a branch with an earlier merge), joins or continues CI waits up to `--ci-timeout`, waits up to `--verdict-wait` (default `30m`) for a missing verdict, enforces the exact `workit pr merge` gate per head SHA, skips failed PRs (naming conflicting files) and `--after` dependents, and summarizes landed and skipped PRs on the last line (#1438)
- `workit gc --remote [--apply | --dry-run] [--include-others] [--remote-name <name>]` to list and delete merged, unmoved remote branches under the normal `push` grant (never `release`), enforcing default/protected-branch, tag, open-PR base/head, fork, author, and atomic tip checks, listing closed-unmerged PR branches separately without deleting them, and saving a 14-day local backup ref under `refs/workit/trash/` before each deletion (#1198)
- `workit machine scan` and `workit machine check` (with `.workit/machines.json` manifest) to rank concurrency and state-machine hotspots (`locks`, `toctou`, `state_machine`, `queues`), verify source-to-model symbol/`await` drift, run selective TLA-ts model checks, and surface a silent-by-default concurrency advisory during `workit pr create`
- `workit upgrade` now upgrades and repairs `@workit-dev/antigravity` (`~/.gemini/config/plugins/workit`) and refreshes its T3 Code provider symlinks
- `workit deslop --rules` and `workit deslop --repo` audit agent instruction files and custom skills (bloat over 200 lines / 8 KB, dead repo paths, missing `package.json` scripts, dead skill references, broken skill stubs, dead host/hook paths, phantom MCP directives, cross-file rule duplication, and always-on prose walls) and tracked non-vendor/non-generated source files across the repository with `notLookedAt` accounting and prioritized top-N output (#1259)
- `workit git sync [<remote>]` to fast-forward a clean branch (including a protected branch like `main`) to its freshly fetched remote (`--ff-only`), refusing whenever the local branch has commits of its own (#1428)
- `workit pr close [<n> | --pr <n>] [--comment <text> | --comment-file <f|->] [--others-pr --reason <why>]` closes an open PR/MR via the forge (idempotent on already-closed PRs, refuses merged ones, enforces the `pr` grant, `--others-pr`, and outgoing secret checks) (#1445)
- `workit fanout worktree create` prints a concise free-memory and recommended parallel-agent concurrency line (#1445)
- Built-in diff-only deslop scan, provider-format secret scan (with base-revision `.workit/security-allow` allowlist), and dependency/lockfile/workflow security signals inside `workit pr create` (with `--no-deslop <reason>` and `deslop.result` ledger recording) and staged diff secret scanning inside `workit git commit`, plus updated `workit-deslop` guidance keeping why-comments and standing code comments intact (#1246)
- `workit init` now opens on a quick-setup screen summarizing the defaults (detected hosts, inferred workspace root, config, integrations, and safe autonomy defaults) so a newcomer can press Enter once to jump straight to the final confirmation, or pick **Choose each step** and revisit or change any earlier step (via Back or `c` Change a step from Review) before applying (#1385)
- Surface-based docs drift checks and test-kind guidance during `workit pr create`, `workit release notes draft`, and `workit fanout brief`: blocks `pr create` when a removed CLI verb/flag, config schema key, or `package.json` `bin`/export is still named in user docs (`README.md`, `docs/guides/**`, or workspace `docsPaths`, excluding skill files and `docs/agents/**`) with exact file and line numbers; warns with one advisory line when new public surfaces are undocumented; lists undocumented surface changes since the last release tag in `workit release notes draft`; and classifies changed code into test recipes (parsing, state/order, host events, cleanup/locks, and `fix:` red-before-green ledger checks) (#1247)
- `workit gc --auto [--force]` (detached, rate-limited to once per 10 minutes, triggered fail-open from session start/end/stop, `workit pr merge`, and `workit handoff`) runs safe automatic cleanup (merged worktrees to trash, expired trash purge, expired markers, >30d merged ledger checks, and ended-session owned scratch folders) and surfaces a one-line notice on the next hook only when something happened or needs review (#1248)
- `workit gc --scratch [--apply | --dry-run]` lists scratch subfolders under `<state>/scratch/` and `<checkout>/.workit-scratch/` with size, age, owner session, and process-use state, removing only ended-session owned folders while preserving active, `KEEP`, in-use, and unknown-owner folders (#1248)
- `workit test-affected [--base <ref>] [--runner auto|vitest|jest|bun] [--dry-run] [-- <runner args…>]` for user repositories: auto-detects Vitest (`vitest related … --run --passWithNoTests`), Jest (`jest --findRelatedTests … --passWithNoTests`), or Bun (`bun test --changed=<base> --pass-with-no-tests`) from `package.json` and root configs, runs only tests affected by changed modules (including uncommitted and untracked edits), cleanly reports 0 affected tests on docs-only changes, falls back to the full test suite and explicitly states why on unmappable changes (`package.json`, lockfiles, `tsconfig*`, test/bundler configs, `.env*`, shared setup/mocks, deleted source modules, non-code assets, or unsupported runners), and plugs directly into `.workit/checks.json` as `"test-affected": ["workit", "test-affected"]` while keeping the full `test` tier as verdict evidence (#1136)
- Automated release packaging for the native Rust binaries (`@workit-dev/native-{linux-x64,linux-arm64,darwin-arm64,darwin-x64,win32-x64,win32-arm64}`) and OpenCode Wasm artifact (`assets/wk_wasm.wasm`): `.github/workflows/release.yml` builds all six native targets and `wk-wasm` in a read-only matrix job ahead of `release`, bundles `wk_wasm.wasm` into `@workit-dev/opencode`, stamps exact-semver `optionalDependencies` onto `@workit-dev/cli` only in the release checkout (keeping `main` clean for `bun install --frozen-lockfile`), verifies offline staging in `verify:release-candidate`, and publishes all six `@workit-dev/native-*` packages before `@workit-dev/cli` (#1254)
- `workit stats export --preview`, `workit stats sync`, `workit stats --all`, and `workit stats --compare <old> <new>` for opt-in anonymous integer-only daily rollups (`m/<machineId>/<yyyy-mm>.json`) across one user's machines: random opaque hex machine IDs, 18-integer rows with 12 fixed histogram buckets and closed model-family/check-class enums validated by `validateTelemetryPayload` on write and import, >20/min hook-denial probe-burst filtering, `WORKIT_TELEMETRY=0`/`DO_NOT_TRACK=1` opt-out guards, folder (`dir:<path>`) and account-verified GitHub (`github:<owner>/<repo> --account <login>`) transports with first-sync/schema-bump confirmation, conflict-free cross-machine merging, and same-OS `n >= 30` version regression detection (>25%) (#1257)
- `workit-native hook run` now fast-paths the remaining safe hook events across Claude Code, Codex, and Antigravity (`PreToolUse` read-only tools, `PostToolUse` non-shell tools, silent `PreCompact`/`PostCompact`, non-teardown `SessionEnd`, Codex + Claude Code `SubagentStop` with native `live-sessions` marker release, `Stop` fast-paths, Antigravity `PostInvocation`, plus `away` and `auto-gc` notice guards) (#1254)
- Native operational subcommands `workit-native ps`, `stop`, `gc --store|--markers`, and `check` (`--list` and light/ad-hoc check execution with secret/PEM redaction, log-blob persistence, hash-chained `type: "check"` ledger recording, and exit-4 runtime handoff for heavy-lease/docker/orphan paths), wired behind opt-in `WORKIT_NATIVE_OPS=1` (`native-ops.ts`) with `ps` and `check` overhead (`<= 200 ms`) budgets in `native-budget.mjs` (#1254)
- Pure Rust forge readiness/blocker/babysit/backoff rules (`wk-core::forge`, parity-tested against TypeScript via `test/fixtures/forge-readiness.json`) and native `workit-native pr status` and `workit-native ci wait` subcommands (GitHub GraphQL with `#646` stale-rollup guard, `latestPerName` deduplication, redacted unresolved review threads, PR and branch-push polling with deterministic backoff, exit-4 runtime handoff for non-GitHub/`--tag`, opt-in `nativePrStatus`/`nativeCiWait` bridges in `native-ops.ts`, and `pr status` wall/RSS budgets in `native-budget.mjs`) (#1254)
- Default-on Rust native hook fast-path bridge (`native-bin`) across Claude Code, Codex, and Antigravity with silent TypeScript fallback when `workit-native` is absent, automatic broken-binary fallback telemetry, and opt-out via `WORKIT_NATIVE=0` or `WORKIT_NATIVE_HOOK=0` (also `false`/`off`).
- `workit-native store stats` and `gate_dir` journal reconciliation on `store verdicts`, platform optional-package (`@workit-dev/native-<os>-<cpu>`) and multi-arch plugin binary discovery, default-on CLI store bridge (opt-out via `WORKIT_NATIVE_STORE=0` or `WORKIT_NATIVE=0`), and `workit doctor` `native_runtime` diagnostics (including default-on vs opt-out status, native fallback warnings, and central `storeDir` sandbox writability checks) (#1253, #1254)
- Default-on nested delegation (`delegation: { maxDepth: 2 }` in `config.json`, opt-out with `maxDepth: 1`): on OpenCode, a depth-1 worker may spawn a read-only `explore` helper child inside its own worktree and scope with worker orders on line 1 (refusing write-capable agents, judges, and depth-3 spawns with `"solve it yourself"`), OpenCode depth-1 worker orders gain the one-line spawner rule when `maxDepth` is `2`, and the entire `<lead>:<child>:<grandchild>` lineage counts as the author for verdicts (#1141)
- Default-on WebAssembly judging (`wk-wasm`) in `@workit-dev/opencode`'s shell permission hook (`WORKIT_WASM_PATH` / bundled / checkout discovery, process-cached instantiation, silent TypeScript fallback when absent, automatic `opencode_wasm` fallback telemetry on corrupt/forced-missing artifacts, and opt-out with zero I/O via `WORKIT_NATIVE_WASM=0` or `WORKIT_NATIVE=0`) (#1254)
- `workit doctor` `native_runtime` now reports default-on / opted-out / fallback status for `workit-native` and `wk_wasm.wasm` (`active: hook+store+wasm (0 fallbacks)`), plus a `@workit-dev/native-<os>-<cpu>` platform packager (`pack-native-package.mjs`) and Linux CI native latency/RSS budget check (`native-budget.mjs`) (#1254)

### Fixed

- `workit-native` forge CLI (`pr status` and `ci wait`) now maps branch `required_contexts` onto `check.required` in `fetch_branch_checks`, fails closed (`missingRequired: null`) in `fetch_required_contexts` unless both `/branches/{b}` and `/rules/branches/{b}` succeed, retries HTTP 403 primary/secondary API rate-limit errors while still aborting on genuine permission 403s, and exposes `isBot`, `outdated`, and `missingRequired` on `NativePrStatusReport` and `NativeCiWaitReport` in `native-ops.ts` (#1503)
- Outgoing secret scanning now checks unpushed commits per target remote (so commits pushed only to a private remote are still scanned when pushed to another), makes `curl -u user:password` plain-word handling agree with URL credentials, updates push refusal advice to also cover rebased commits from somebody else, allowlists generic type annotations like `Optional[str2]` and `Token2<string>`, and detects Twilio, Linear, Atlassian, and Telegram bot tokens, `sshpass -p` and `mysql -p`/`--password=` flags, and word-and-digits passwords after password labels without ever printing the secret value (#1382)
- `browsers.ts` `win32` path normalization, `tempDirs`, and `realpath` now depend only on their inputs instead of consulting the host's `os.tmpdir()` or `process.cwd()`, fixing the `win32` `..` default-profile check when a checkout lives under `/tmp` (#1212)
- Local eval runner now redacts known private values, credentials, and opaque console workspace IDs inside `limits[].error` before running the `private_content` check, and surfaces `private_content` refusals by rule and kind (never the value) in the leg summary (`summary.json` and terminal output) (#1223)
- `workit-shape` skill section 3 now instructs agents to include option tradeoffs (benefit and cost) in the question or the message right before it and never send a bare list of options after the user asks to explain (#1181)
- `workit stats` now counts OpenCode agent hand-offs alongside Claude Code using the shared hand-off detector: the OpenCode plugin spools numeric/hashed hand-off markers for finished lead runs into `<state>/agent-handoffs/`, drained idempotently into `workit.db` (`agent_handoffs`) without rewriting past numbers, and reports per-host totals with the OpenCode `since` date while honestly noting that Codex keeps no hand-off counter (#1202)
- Antigravity/T3 Code PreToolUse now enforces `models.enforce: "strict"` on `delegate_task` and `invoke_subagent` spawns and injects configured role models at SessionStart.
- Preserve hand-removed Codex `rules/workit.rules` entries across `workit upgrade` refreshes (appending only newly introduced rules), use `writeFileAtomic` for `.gitignore` edits, guard `host-permissions.json` updates with an atomic lock, create `writeFileAtomic` temp files with their target mode from the start (closing the pre-`chmod` TOCTOU window), and print empty output on `PreCompact` fail-open in the Claude Code hook launcher (#1444)
- Replace the single-file hook-denial spool with per-burst `O_EXCL` files (`.tmp-*` -> atomic rename to `hook-denials/<ts>-<pid>-<rand>.jsonl`) drained idempotently via `INSERT OR IGNORE` on a deterministic integer `dedup_key` (with backward-compatible legacy spool draining and TLA-ts model `deny-spool`), bound `withOwnedLock` retries with `.reclaim`-guarded ownership release, run macOS `heavy-lease` CPU sampling asynchronously in `startHeartbeat`, treat `dispatching` and `cancelling` workers as holding live state in `holdsLiveState`, refuse opening a missing or 0-byte SQLite DB beside an orphaned `-wal`/`-shm` file (`Why::Lost`) with `PRAGMA foreign_keys = ON`, and scope `stack.ts` scratch worktree pruning per stack
- `workit ci rerun --run <id>` now accepts 64-bit safe integer GitHub Actions workflow run IDs exceeding `2^31 - 1` (e.g. `52056863034`) instead of rejecting values over 9 digits in `positiveInt`
- Fail closed in `parseBindingLine` / `resolveChild` when multiple distinct `BINDING:` lines appear (ignoring fenced code blocks and `>` quotes), guard `stack.ts` lock reaping with `.reclaim` so a live peer's lock is never moved or deleted, reject stale pre-compaction `saveTask(..., "replace", ...)` writes at equal `seq`, and re-read `verdictRows` immediately before `pr.merge.intent` so late `failed`/`void` verdicts block the merge
- `workit upgrade` now verifies each package's `dist.tarball` with HTTP `HEAD` before starting: a version whose tarball still returns 404 counts as still being published, `--wait` polls until all tarballs are reachable, and a 404 during apply reports that in one plain sentence without advising a command that fails the same way (#1423)
- `workit upgrade` no longer holds back a release for an hour when unchanged host packages stay on an earlier version once `@workit-dev/cli` itself is published and its tarball is reachable (since the CLI always publishes last)
- Normalized `bin` paths across workspace `package.json` manifests (stripping leading `./`) so `npm@11` stops emitting `bin[...]` publish warnings (#1423)
- `workit gc --worktrees` and merge cleanup now treat additional strictly regenerable build, test and framework cache directories (`.output`, `test-results`, `playwright-report`, `.wrangler`, `supabase/.temp`, `supabase/.branches`, `.nuxt`, `.svelte-kit`, `.astro`, `.vite`, `.parcel-cache`) as discardable while continuing to keep `.env*`, databases and unknown ignored files
- `workit git push` and forge calls from managed worktrees now resolve folder-routed GitHub credentials from the worktree's source checkout (`--git-common-dir` parent, falling back cleanly for bare-repository layouts, with workspace `vcs.account`/`vcs.tokenFile` taking precedence and never switching the active `gh` login), and `workit doctor` warns when worktree and source-checkout CLI identities diverge (#1168)
- The live-session guard now exempts Workit per-clone working folders (`.git/workit/{notes,handoffs,plans,retros}`, `workit dir notes|handoffs`) and `.workit-scratch/` while keeping ledger, store and config guards intact, and releases session markers immediately on host stop, idle and delete events (OpenCode and Antigravity included) so finished threads sharing a server PID no longer hold checkouts for 15 minutes (#1169)
- Bounded hook-launcher stdin reads (`workit-hook.mjs`, Codex/Antigravity launchers, `node-resolve.mjs`), local-pin `bun` execution, and below-floor Node re-exec with timeouts, and destroyed `process.stdin` on direct hook runner exit so a stalled pipe or frozen child process at hook startup fails open instead of hanging indefinitely (#1446)
- Open findings that name a merged PR or are listed as gone in its merge verdict can now be closed as `fixed` with the merged PR recorded as proof (`workit pr merge` lists matching open findings with ready-to-run `workit finding resolve` commands), and `workit finding resolve` refuses checks run on an older tree than the fixing merge or remote protected branch (#1428)
- In the repository-wide catch-up view, a new helper started without a `WORKTREE:` line by a second session (after `/clear` or in another terminal) now keeps finished worktrees visible in **Now** until it is placed or finishes, and a crashed `git for-each-ref` during `workit git commit --amend` (`branchesContaining`) or `workit gc --worktrees` (`goneUpstreams`) now refuses pointing to `git fsck` instead of asking to retry (#1432)
- Preserve `binding` on a judge's stopped reviewer row in `judgeReport` so judges retain their identity across repeat tool calls and plugin restarts, hide pending judge rows (stopped with no report) from full task views, and move worker binding, judge registration and host worker-row updates behind core write APIs (`WorkitCore.bindWorker`, `WorkitCore.registerJudge`, `WorkitCore.updateWorker`) so `@workit-dev/opencode` no longer calls `TaskStore.mutateTask` directly (#1226)
- `workit fanout worktree release` now refuses (and `create` warns on) any detached slice worktree holding a loose commit whose branch was deleted—even when HEAD matches the recorded creation head or only an expiring `refs/workit/trash/*` ref remains—serializes `model-limits.jsonl` claims with set-aside rotation so a claim is never granted twice across `.old`, replays `model-limits.jsonl` and session marker `.log` files in linear time, and prunes expired per-session `<store>/hooks/` markers and old `model-limits.jsonl.old` files during `workit gc` (#1441)
- Small faults across checks, verdicts, PR verbs, YouTrack, and git timeouts: detect branch switch-and-back via `HEAD` reflog during `workit check`; stop printing contradictory "Do not rerun" advice when a flaky rerun's worktree changed; skip rerunning `pytest` when `addopts` enables `--cov`/reports and remove header-only `.snap` stubs left by Bun under `CI=true`; never advise merging a fork's PR into local protected `main`; advise updating a behind local branch on `head_moved`; stop cutting too-long PR titles mid-word in retry lines; share pending write content hashes across YouTrack verbs so `update` after an unknown `note` never double-posts, and state "it may still land" on the first unknown backlink; rethrow `GitStopped` in remaining `autonomy.ts` and `workspaces.ts` catch blocks (#1445)
- Local eval bench now defaults to free OpenCode models (no paid model runs by default), switches the CI always-loaded context-budget growth gate (`scripts/check-budget-growth.ts`) to require `evals/results/opencode-free/summary.json` instead of paid model runs, recognizes `workit` calls through `npx` in configured-check and first-try grading and checks >=1,024-character outputs accurately, adds multi-turn eval case support (`turns`, per-turn `expect.answer` rules, and `evals/cases/said-once-turns.json` for `docs/specs/say-once.md`), and verifies kept-question Workit store behavior in the OpenCode bench world (#1447)
- `workit gc --branches` clears the forge resolution deadline before batched PR lookups (40 branches per GraphQL call), identifies merged ancestors in one `git for-each-ref --merged` pass, and persists a resumable cursor (`--continue` or automatic matching-mode resume) when a huge repository hits the time budget instead of failing with "not attempted: the command's time budget ran out" (#1248)

### Changed

- Sped up ledger reads and added 30-day post-merge retention for `check` rows: `workit ledger list --last <n>`, `branchRecorded`, and `releaseRows` now tail-scan `ledger.jsonl` without loading or parsing the whole file (`readLedgerTail` / `tailListedRows`), `workit catch-up`'s older-history scan runs in a single pass skipping `check` rows and non-merged `pr.status` rows, `workit grant show` shares per-call remote and workspace reads via `withinCall`, and `workit gc` prunes merged `check` rows older than 30 days atomically under lock while keeping all decisions, verdicts, active/recent/unmerged checks, and hash-chain integrity intact (#1442)
- Narrowed `ledger-guard` to literal `.git/workit` paths (allowing `rm`/`mv` on temp dirs and unresolved variables like `$TMP`/`$T` while still blocking `.git/workit`) and stopped `heavy_command` from false-firing on `workit ledger` prose arguments
- Trimmed `<workit-contract>` session bootstrap by ~35% (dropping the redundant skill-routing table, zsh/echo trivia and feedback line while keeping all safety, grant, verification and autonomy invariants), deduplicated Antigravity's T3 Code orchestration rules between `rules/AGENTS.md` and `SessionStart`, narrowed Codex's `PreToolUse` hook matcher from `*` to mutating tools (`Bash|unified-exec|apply_patch|Edit|Write`), and gated/lazy-loaded `ytrack-guard` so non-YouTrack workspaces pay zero overhead (#1366)
- Code-split the `@workit-dev/cli` bundle (`dist/index.js` + lazy `dist/chunk-*.js` verb chunks) and deferred heavy `agent-stamp`, `host-session`, and `config` imports in `main.ts`, shrinking `dist/index.js` from 7.4 MB to 20.6 KB (127.8 KB eager startup graph with zero `zod`/`ink` on cold start) and speeding up `workit --version` by ~3.5x (#1254)

### Removed

- Removed unused `workit dashboard` and `workit completion` CLI verbs (retaining legacy completion-file cleanup in `workit uninstall`) (#1255)
- Removed high-friction nanny hooks: the `pgrep`/`pkill` self-match guard, the legacy before-write no-plan/open-choice gate, and prompt/command skill nudges (`skill-nudge.ts`; all 13 bundled skills and `skill.loaded` recording remain intact)

## [4.4.0] - 2026-12-26

### Added

- Native Google Antigravity (`agy`) and T3 Code plugin (`@workit-dev/antigravity`) with protojson lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`), bundled `workit` MCP server, all 13 `workit-*` skills, T3 Code `statev2.sqlite` lineage and active-subagent awareness, automatic linking into isolated T3 Code provider plugin directories via `workit install --hosts=antigravity`, and `workit sessions continue-in --host antigravity`

## [4.3.1] - 2026-12-26

### Fixed

- A helper that you or the agent stopped leaves **Now** in the panel and "Running" in `workit catch-up` at once, without a word of failure, comes back when it goes on, and no longer shows after OpenCode was killed, on Windows too. In Claude Code, a helper that you stop yourself leaves when the agent's next turn ends, on macOS and Windows after up to 30 minutes (#1425)
- A helper that has finished leaves **Now** and "Running" within about two seconds, where it stayed for up to 30 minutes, also after a restart of OpenCode; in Claude Code it still stays that long while any command of the session runs in the background, and on both while a helper without a worktree of its own is at work. It shows while a command or a helper of its own still runs, and is back at once when it goes on; what it left stays in `workit catch-up --json` and in the recap after a compaction (#1429)
- A helper that is busy with one command for more than half an hour stays in **Now** until it is done, for up to 12 hours, also after `/clear`; in Claude Code on macOS and Windows it still leaves after 30 minutes (#1427)
- When git does not answer, on a very busy computer or with a disk that hangs, Workit says so instead of taking it for an empty repository. A command ends at the first git call that was stopped, with what to do, where `workit git branch`, `workit git commit` and `workit pr status` waited for minutes and then gave wrong advice ("not inside a git repository", "add a remote"); `workit doctor` still shows its other rows. All git calls of one hook together get 5 seconds (3 in OpenCode, which waited with it), where a stop could take a minute. A push, a merge or a git alias that Workit could not check is refused with a retry, no longer let through (#1412)

## [4.3.0] - 2026-12-25

The panel in OpenCode Desktop now moves like the app, keeps up while helpers work, and shows what you replied. Long texts open on a click, and so does the chat of a helper. A helper that died shows, with the reason. On OpenCode a long session now tidies up by itself at a good moment (`workit breaks --set off` ends that), and what you said you will do yourself is not asked again. After this update OpenCode asks once more to enable the panel; if it stays empty, start the app again.

![The panel in OpenCode Desktop, with made-up work: a long question opens under "Show more", earlier questions unfold, "Still open" puts one back, and Agree adds the answer to the message](https://raw.githubusercontent.com/BrainerVirus/workit/main/docs/assets/catch-up-panel-reading.webp)

### Added

- Every text in the panel is one line, with "Show more" under it where something is cut. The time and the buttons of all rows stand in the same columns and stay there when a text opens; what waits for you stands out, and an earlier question is quiet until you point at it. A click on a helper in Now opens its chat. "Earlier questions, not asked again" unfold, each with "Still open" and "Done", which are saved at once and can be taken back; what you do yourself by a day comes back with "Done" and "Later" (#1392)
- A helper that died no longer goes unnoticed: the catch-up and the panel's **Now** show its title and why it stopped, until it is started again, a new helper takes over its branch (or, without a branch, its title), or the branch has landed. Of the reason only the error's code and first words are kept, never what you asked for. One that you or the agent stopped does not show, nor one that a usage limit ended, which is told already. On OpenCode and Claude Code; Codex does not say how a helper ended (#1387)
- `workit changelog check` finds an entry under a release that did not ship it, and one that a release shipped and the file lost, in CI too. `--fix` moves what is surely misplaced, and names the rest (#1398)
- The guide says in one line why a setting is off or asks first: `models.whenUsedUp`, `requests`, `updates`, `idleServers`, the changelog and docs steps, and the merge and release grants (#1407)
- The panel in OpenCode Desktop moves like the app: the light runs ahead to the tab you press, a new row slides in while the others make room, one that is over fades, numbers roll, and Agree, Reply and Take back change in place. The small bar tells everything once, then rests until something new comes, and costs nothing meanwhile. With reduced motion nothing moves (#1392)

### Changed

- The panel's bar says "Back after 1 h 7 min" until you type again, "Away since 14:10" while `workit away` is on, and nothing else. The notes of a compaction are one closed row at the end of What's new and are not counted, neither there nor in the line in the conversation; a rule that waits for your word is (#1392)
- A long OpenCode session tidies up by itself at a good moment, by default: a smaller session gives quicker and cheaper answers. Until now Workit only said that it was a good moment. If you never set `workit breaks`, this holds after the update; what you set stays. The first time, one line more says what it was. `workit breaks --set ask` asks again, `--set off` ends it (#1407)

### Fixed

- `workit requests` and `workit doctor` name only a reason that still holds: a message that expired, was read or was taken back is no longer said to be tried again, one that a slow small model is reading is "being read", and a used-up limit is named only until it ends. With a ledger that can be read but not written (a full disk) the small model is asked no more often than the bounds allow, and the reason says so; once OpenCode unloads the plugin nothing more is read, what you typed until then is kept, and where that is not possible the reason says so (#1397)
- `workit requests` reads a message also when the words it takes down have a hyphen ("re-sort the to-do list"): until now such a reading ended without a trace, and the message waited. Whatever stops a reading now leaves its reason in `workit requests` and `workit doctor` within a minute, and on OpenCode one that ended without a result is tried again by itself (#1393)
- `workit doctor` no longer fails in a folder outside git, such as your home folder right after an upgrade: that it matches no workspace is an `info` line there. Workspaces inside one another, where the narrower one wins on purpose, are listed only inside a workspace; two that tie are still named everywhere (#1390)
- With `models.whenUsedUp: off` Workit advises no other model, on any host: the notes to the agent, `workit models show` and `workit doctor` say in Workit's own words which limit is reached, until when, and `workit models clear`, without the host's sentence. `/workit-next-model` says that it is switched off when you named no second model. One that you named for a role is still used (#1390)
- When a worker dies of a usage limit and no other model of its role has room, the agent is told to send it again after the reset, no longer that the role runs on its next model (#1390)
- What you said you will do yourself is not asked again: it leaves **Needs you**, and the agent is told once not to list it. The agent says so with a line in its answer, or you run `workit catch-up --user-does <id>`; `--due 2027-01-31` (or `3d`, `friday`) brings it back once, shortly before. When a list names the same command or path as something you answered or do yourself, or brings it again in the same words, the agent hears it with your next message and can close the repeat; until then you see it (#1396)
- After a compaction, one entry that cannot be written no longer costs the agent the whole recap: that part is left out and says so
- The words of a tab and its list no longer blink when you change the tab, the sign of what runs stands still, so Now costs nothing while you leave it open, and no row has a gap in place of a sign. With nothing open the panel says so. What it called "probably answered" is now "earlier questions, not asked again", since some may still be open, and with nothing new What's new shows the last things done today (#1392)
- In the panel a **Reply** is seen: the row shows your words with a half-full sign, **Edit** and **Take back**, is no longer counted, and after sending waits until the agent's turn ends. There is one answer to a question in your message at a time, also after an undo, and words you typed are kept until they are in the message, whatever closes the field; only Escape drops them (#1392)
- After a compaction the agent no longer takes orders to its helpers ("no push", "do not edit the changelog") for rules of yours: it gets the rules that you confirmed or that are marked `[user]`, and what a compaction noted stays marked as not confirmed. `workit catch-up --noted` still lists the orders (#1407)
- After a compaction the agent reads a question once: one that the compaction noted and the agent later asked in the same words is told as that question only, and not at all once you answered it (#1407)
- On macOS a heavy check, or `workit lock wait`, that begins to wait just as the slot frees notices it within a few tenths of a second, instead of up to 2 seconds later (#1406)
- `workit ci wait --head <sha>` ends at once when the PR is at another head, with exit code 3 and both heads named, and no longer holds back a wait for the PR's real head; `workit stack land` stops within about a minute in the same case (#1384)
- `workit upgrade` removes an old npm copy only when `workit` in a new terminal is then the new command: a file of your own at `~/.local/bin/workit` stays and is named, and a folder that is on PATH in this terminal only counts as not on PATH, with the line that adds it for good (#1389)
- `workit help finding resolve` names the keys of its payload with an example; the start of a finding's id is enough
- A new changelog entry no longer lands in a version that is already released when a forge merges it beside a changelog roll: `workit pr merge` brings the branch up to date first, and `workit git rebase`, `workit git merge` and `workit stack sync` keep it in place without the merge driver installed. The driver keeps every entry, also two with the same first line, and leaves a conflict where it is not sure. Such a stop names one way on that needs no editor: `workit git merge <base>`, `workit changelog check --fix`, `workit git merge --continue`, and the last one refuses while an entry stands in the wrong release or is missing. A changelog whose release headings Workit does not read for certain, such as `## 2026-01-01` or `# 1.0.0`, is left to git as before, and released history is never rewritten (#1398, #1404)
- With `requests: silent` on OpenCode all that waits is read by itself within a few minutes, without your next message: after a failed reading, a used-up limit, a bound or a restart. A message that cannot be read is given up after three tries and no longer holds up those behind it (#1411)
- `workit requests` takes down more of what you ask for: a wish put as a question, something that does not work, a rule for the work, a condition on a yes, and words whose typing the small model corrected, always kept as you typed them. The whole sentence is kept with the request marked in it, so a "not" or "only" in it stays with it. Most have a short title by the small model, marked as such, that names the thing (#1411)
- The panel in OpenCode Desktop shows a new question a second or two after the agent's turn ends, also while subagents still work, and in every window; before, it stood still until the last of them was done. The same holds when an open item is closed or opened again from anywhere (#1392)

## [4.2.0] - 2026-12-25

Leave your agent alone for an hour, and see in one look what needs you, what goes on and what is new. OpenCode Desktop shows it in a panel with tabs above the message box, Claude Code in a band above the prompt. A question is listed once, and Workit keeps it until it is settled. After this update OpenCode asks once more to enable the panel.

![The panel in OpenCode Desktop, with made-up work: two questions, each with a recommendation and the buttons Agree and Reply](https://raw.githubusercontent.com/BrainerVirus/workit/main/docs/assets/catch-up-panel.webp)

### Added

- The catch-up panel in OpenCode Desktop has tabs right above the message box: **Needs you**, **Now** and **What's new**. **Agree** puts a question with its recommended answer into your message, **Reply** opens any point for your own words, and nothing is sent before you send it. A point links to its pull request, or to the release that brought it
- Made small, the panel is one bar beside whose tabs the points pass by. It stays small or big as you left it, also after a restart, and is gone while there is nothing to show; `/workit-catch-up`, also in the command palette, opens it at any time as of now. The app asks once more to enable it, since the panel now asks Workit's own part what is open
- Claude Code (2.1.326 and newer) shows the catch-up right above the prompt: what needs you first, then what is new. Your next message or a button makes it one small row, and `/workit-catch-up` shows all of it (#1140)
- On OpenCode a session can go on with the next model of `models.lead` when a subscription is used up, and come back after the reset: `/workit-next-model` for this limit, or `models.whenUsedUp: ask | auto | off` (`ask`, the default, shows one line). The whole conversation then goes to that model's provider (#1365)
- A long OpenCode session can tidy up at a good moment: when a piece of work is finished and you are not typing. `workit breaks --set ask|auto|off`: `ask`, the default, shows one line; `auto` does it by itself and is still on trial, since a summary can now and then call something settled that is not (#1365)
- Workit sends out no secret: a PR, an issue, a comment, a review answer, release notes, a YouTrack note or work item, a commit message, a changelog entry or `feedback --post` with a token, a private key, a URL with a login or a real-looking value for a password or key is refused before anything is sent, with the line and the kind and never the value. Stand-ins such as `<token>` pass, a password in plain words is a warning, and only you, in your own terminal, can send it all the same with `--allow-secret "<why>"`
- After a compaction the agent gets back what runs, what is open and what comes next, whatever the summary left out. The summary also keeps approaches that were given up, with the reason
- `npx @workit-dev/cli@latest init` also installs the `workit` command when PATH has none, or an older one: it stands first in what the wizard shows before it asks. `--no-cli` leaves it out, and `--yes` sets up every coding agent it finds, with the defaults and without a terminal
- The catch-up says when something waits for you in another session of the repository, with its first words
- `workit requests`, a trial that is off by default, lists what you asked for, in your own words. With `"requests": "silent"` in `config.json` a small model of your session's own provider reads each message you type in Claude Code and OpenCode; nothing shows in the chat. Anthropic has a default model, `requestsModels` names one for another provider. When nothing is taken down, `workit requests` and `workit doctor` say why
- `workit requests --review` lists last week's messages beside what was taken down from each, `--drop <id>` closes one, and undoing a message takes its requests back. Your words are kept in files that only you can read, never in the ledger: a message for 14 days, a request while it is open and 14 days more. `--forget [<id>]` erases them, and so does `off`, in every repository on the machine
- `workit models clear <provider[/model]>` ends a usage-limit mark by hand. `workit models show` prints it under each mark, and `workit doctor` tells you when a mark holds for more than a day

### Changed

- What waits for you is listed once, when it is new or changes, and Workit keeps it. An answer that settles it closes only that item. If that was wrong, `workit catch-up --expired` lists it with the agent's words and `--reopen <id>` opens it again, also what `--done` closed; on OpenCode, undoing your message does too
- Questions that may be about one thing stand in one row of the catch-up, each with its words, also when one is asked again in nearly the same words. `--done <id>` in your own terminal closes the row and lists what it closed
- After a compaction the agent gets facts: what was worked on last, the newest open questions first, its pull requests in other repositories, and, also outside git, which helpers and commands still run. An older next step is marked as old, and a row of the catch-up has at most six questions

### Fixed

- **Windows:** `init`, `install`, `upgrade`, `doctor` and `uninstall` work with Claude Code, Codex and OpenCode from npm. The `workit upgrade` of 4.1.0 and older cannot start npm there: run `npx -y @workit-dev/cli@latest upgrade --yes` once, then see [the old npm copy](docs/guides/install.md#on-windows-from-410-or-older)
- `init` and `workit install` set up a Codex that was never started, on every system
- `workit upgrade` removes an older npm copy of the command, after your yes, only when the new one runs and its folder is on PATH
- A question you agreed to with **Agree** in the panel is settled when the agent gets your message, also when the agent does not say so; undoing the message opens it again. A line of the agent that settles something shows as a list, and a wrong one no longer voids the others
- The catch-up counts what is new the same way in the conversation, the panel, the band and the terminal, names a question that two sessions ask once, and shows no absence in a session that you began after it
- At a usage limit, and when a session is tidied up, OpenCode shows short lines with the names of the models as you know them, which fit the window. Claude Code (with the plugin's mod) no longer prints Workit's request at `/compact`
- `init` and `workit install` also copy the agent files of a new Codex setup, which `workit doctor` asked for until now. After a compaction the hook reads a large ledger once instead of three times
- A question you answered in the chat no longer stays under **Needs you** for good: what nobody settled or repeated during six of your messages counts as probably answered. `workit catch-up` counts those and `--expired` lists them, also older ones from 4.0 and 4.1
- A usage limit that was lifted early no longer sends work to another model until its old reset: a later answer of a model that the limit covers ends the mark for all sessions (OpenCode, Claude Code), and at most once a day (once more after 3 hours without a known reset) a spawn tries a marked model. A limit of one model or Claude family no longer counts for the whole provider when its text says so ("Opus weekly limit")
- More limits are noticed, also when your own session hits them: on OpenCode the limits of OpenCode Go, of the free models, of ChatGPT and of a workspace or model budget, in Claude Code "out of extra usage" and "out of usage credits". The next worker then goes to a model that has room. While OpenCode Go is active on your account its free models do not run, so Workit leaves them out and says why
- A token, a password or a code in a recorded next step, a title, a branch or a name no longer shows in the catch-up, the panel, `workit handoff` or the recap, also not from older rows. Tokens of YouTrack, SonarQube, Hugging Face, PyPI, DigitalOcean, SendGrid, Shopify and Google OAuth are known too
- What Workit keeps of an agent's words masks a password after "is:" ("the password is: …"), and no longer hides an ordinary word in a question, an error or a task ("Which password rule do you want?", "The pin is wrong", "API key: per user or per team?"), in English, Spanish and Portuguese. A plain word behind "password" or "pin" is masked where the sentence hands it over ("the password is …", "use password …", "user ana, password …"); behind "token" or "key" only what looks like a secret, is quoted or stands after `:` or `=`.
- Catch-up: Running shows one line per branch, and Trouble ends when any session passes the check at the last commit, or the branch is merged, closed or deleted
- Catch-up: items show no Markdown marks, paths keep their underscores, and a list that OpenCode cut at the token limit is one with its rest. The list's heading is also read as `__Needs you__`, `Te necesita:` and `Precisa de você:`
- `workit pr create` writes every `--changelog` entry instead of only the last one, also when the branch already has another entry, and says when it writes none; an unknown section stops it before anything is written, and after a refused commit the same command goes on
- The agent hears less twice: each open question once after a compaction, a usage limit once and not with each spawn, and on OpenCode the note about a spawn's model once in `claude-agent` sessions
- `workit uninstall` shows all its choices at once: the last one, the CLI itself, was hidden
- A heavy check on a machine with one core, or pinned to one, gets that core instead of 1% of it, and one whose systemd scope name is taken starts under another name

## [4.1.0] - 2026-12-24

### Added

- OpenCode Desktop can show the whole catch-up in a panel above the message box. The app asks to enable it: at each start until you do, and again only when the panel's own files changed
- The catch-up shows by itself, once, at your first message after 30 minutes away in which the agent worked 20 or more, something merged or was released, or a question came up; `workit catch-up --set off` turns it off. OpenCode keeps a **Needs you** list from the middle of a run, and an item repeated by its id stays one item (#1322)
- The catch-up lists what an agent decided while you were away, each with a command that undoes it without dropping later work (#1323)
- A compaction keeps new decisions, lessons, rules, wishes and questions as unconfirmed notes: `workit catch-up` shows them, `--done <id>` drops one, and the agent gets a short recap (Claude Code, OpenCode; Codex: recap only). OpenCode's compaction request keeps the prompt cache (#1203)
- Servers and stacks that nobody used for 2 hours, while their session did nothing, are named by `workit ps` and the session's next hook; `idleServers: on` stops them (Linux). A server no longer stops because OpenCode restarted (#1248)
- `workit away`: say that you leave and the agents go on without you, in every session, without a permission prompt for it where `workit setup` or an upgrade wrote the rules; questions wait with a recommendation, and nothing more is allowed (#1323)

### Changed

- An agent's `docker compose up -d` or `docker run -d` belongs to its session: what it created goes down with it; what was there before, and all volumes and images, stay (#1248)
- `workit upgrade` takes every part to one version, the newest that all of them have on npm, and says when a release is still being published (`--wait` waits for it); `workit doctor` warns about parts on different versions; rules of removed verbs leave Claude Code's settings
- `youtrack note`: `--text` is refused and `update` is named, instead of being ignored
- Internal: the store gets a health check (`store doctor`) and its native tests run on every pull request; nothing ships yet

### Fixed

- A decision you revoked is no longer given to the agent as in force, in the task context and in `workit handoff`
- **Needs you** no longer fills with status sentences: without a list, only direct questions, orders and waits for you are kept as `?` items
- A message with pasted text in Claude Code counts as yours: it ends away and brings the catch-up. Words inside the paste are not read as you leaving
- On OpenCode, the agent hears that you are back also after a compaction, and a restart right after a compaction no longer loses the recap
- `workit changelog apply` puts a blank line before every heading it adds
- OpenCode: a plain subagent is never held up by another worker's unclear stop, a finished worker's row says completed with its last message, and launch refusals are under 600 characters (#1335)
- A stopped release goes on or is refused with a command that works from any directory, and a version tag is never published on a second commit (#1297)
- `workit stack` no longer counts a reused branch name as merged, and `pr create` skips a merged stack parent and shows why GitHub refused (#1294)
- Cleanup: type files that Claude Code writes into `.claude-plugin/types/` no longer keep a merged worktree, and a slice's scratch directory goes to the trash with its worktree (`workit gc --restore` brings it back)
- `stack sync`: git refuses the printed undo command once the branch has another commit
- `release retag`: a retag that moved nothing no longer leaves the tag's commit unknown
- Without a home directory the CLI says to set HOME in one line instead of a stack

## [4.0.0] - 2026-12-23

### Added

- `workit catch-up` says what happened while you were away: what needs you, what is done, what runs, what is in trouble and what comes next. `--agent` prints the same facts as a recap with ids, and `workit handoff` includes the open questions, running work and failures (#1322)
- Workit keeps the questions and to-dos an agent leaves for you until they are answered, done or closed with `workit catch-up --done <id>`; `--expired` shows older guesses
- `workit ledger risk high --why "<why>"` asks for a stricter review of a branch
- `workit youtrack note` and `update` warn, and never refuse, when the comment holds the time spent, and their help says that time goes to `--minutes` (#1334)
- Merge records keep the PR title, each release gets one `released` record (a retag adds the new commit), and the prompt hook notes when you typed something, never what; `workit ledger list --type person.seen` shows those rows

### Changed

- OpenCode: the host now decides whether a subagent still holds its worktree, so a missed or late event no longer blocks a launch or lets two workers share one. A message to a worker holds its worktree from the moment the host has it, and a refusal names the step that frees a worktree held by a run of another or a dead server
- Reading the ledger is faster and takes far less memory: `handoff`, `pr status`, `ledger list` and recording a verdict no longer load the whole file
- `workit gc` removes config backups past a safe limit; the newest always stays (#1308)
- Internal: a Rust workspace with the schema of a future store, built and tested in CI on Linux, macOS and Windows; nothing ships yet

### Removed

- **Breaking:** `workit policy`, `workit evidence` and `workit state`, and the tools `workit_policy`, `workit_state`, `workit_evidence` and `workit_init_apply`. A review is raised with `workit ledger risk`, findings are dismissed or deferred with a reason, and setup is `workit init` (#1255)
- **Breaking:** the worker tool-call budget, `workit sessions link` and `workit sessions time`; briefs keep their minutes, and YouTrack time stays in `workit youtrack`
- The setup wizard's review no longer lists environment variables that nothing reads

### Fixed

- Commands Workit asks you to paste work from any directory, quote paths and names, stop at the first error, keep the workspace's lists and never print a remote's credentials (#1321)
- Uninstall, upgrade and `workit gc` touch only what is Workit's: your own Pi entries stay, the old `@brainervirus/workit-opencode` entry goes, and every config edit keeps the file's owner and group where the system allows it (else the new group gets no access)
- A purge no longer stops with "Directory not empty" when a keep waits for the same worktree

## [3.3.0] - 2026-12-23

### Added

- The review lane also reads the changed code: login, permission, SQL, process, file-deletion, secret, CI and new-dependency lines make it stricter and are named with file and line; a change of PNG files only needs the author's own verdict, and a check the merge base does not configure counts as new
- A branch that you restore is safe from cleanup for 7 days, and `workit stack sync` no longer drops a kept worktree
- Workit's worktree cleanup is model checked with TLA-ts (`bun run models`), in CI when it changes and before a release

### Changed

- `workit check` runs a red test run's failing files again alone, once, and says which are likely flaky; the check stays failed. It also runs on the Node version the repository pins when that one is installed
- A passing `workit ledger verdict` that is not `--self` must name the commit it judged with `--head <sha>`, and is refused when the branch has moved since, unless the patch is the same
- The git guard and subagent confinement read literal commands and paths, and a raw `git cherry-pick`, `revert`, `am` or `merge` on a protected branch is refused with the workit command to use
- The ledger, registry and config guards refuse only an edit tool or a shell write to a literal path; the identity-variable and hook-entry scans are gone, so scratch cleanups and isolated test runs are no longer denied by mistake

### Fixed

- `workit uninstall` removes the Codex plugin, marketplace and agents that Workit installed, Claude Code's marketplace entry and an empty OpenCode `plugins` list, keeps your indentation, and says `edited` for a file it only changed
- OpenCode: a subagent that ends right after its launch, for example on a usage limit, no longer keeps its worker running and its worktree held
- Two cleanups at the same moment no longer put one worktree inside another in the trash, and `workit gc --restore` says which tracked files are missing and how to bring them back, also for entries of 3.2.1 and older
- A raw `git push --follow-tags` or a refspec for every tag is refused like `--tags`, and each refusal, also by `workit git push`, names the push of one tag
- Cleanup: a slice merged next to a later trunk change no longer stays for ever, a killed cleanup or a moved state directory loses nothing, the trash is limited to 5 GB per repository, and `workit gc --trash --purge-now` empties it
- OpenCode: skill loads are recorded, a finished run with an open obligation such as unpushed commits is held once, after its subagents ended, a background worker that hits a usage limit moves the next launch to the next model (on `claude-agent` per Claude family), and event delivery survives an error
- OpenCode: `general`, `explore` and your own agents launch without a worker assignment, refusals are short and print calls that run as they stand, a judge is never bound as an implementer's worker, and only implementers hold a worktree
- `workit pr merge --squash` lands the PR title as its header, a forge 5xx is reported with its status and request id, reads are retried and a create is looked up before it is sent again, `workit pr <verb> <n>` means `--pr <n>`, unknown values name the nearest valid one, and `workit ledger verdict --pr <n>` is refused unless the checkout stands on the PR's current head
- A file edited while the hooks of a partly staged `workit git commit` run keeps that edit and its unstaged changes, and two `workit run --bg` starts of one server at the same moment leave one running
- Two `workit stats` or `workit sessions` runs at once no longer double a Claude Code session's token and call counts, and the next sync repairs counts already doubled while the transcript is still on disk; `workit gc` keeps an old log or capture that was just stored again
- `workit stack plan` and `workit fanout plan` no longer overwrite what another session recorded meanwhile: a landed slice stays recorded, and a conflicting re-plan is refused with a retry
- Overlapping or killed upgrades always leave a `workit` that starts, on Windows too; `grant set`, `workspace set`, `--set-updates`, setup and branch-policy changes made at the same moment no longer overwrite each other or truncate the file; moving a folder's old `.workit` store to another disk keeps rows written meanwhile
- `workit check` keys a check that waited in the queue to the tree it runs on, reuses a pass recorded while it waited, and no longer counts a pass whose worktree changed during the run
- `workit release start`, `finish`, `retag` and `publish --draft` go on from where they stopped when run again, a finish merges in a base that moved before its push, and `release tag` names the command that clears a tag only this checkout has
- Usage limits hit by several subagents at once are all kept, a dead worker is sent again only once, and a nudge no longer undoes what another hook recorded for the session
- Calls running at the same time no longer rerun one head's CI twice or lose a changelog entry or a `workit lock heavy` pattern, and a YouTrack comment or time entry that got no clear answer is no longer reported as failed or posted twice when it lands late
- OpenCode: a worker's end is no longer lost when another write comes in between, a launch that fails half way leaves no half-made worker, a judge is not refused because it names an implementer being launched, and nothing is created in repositories Workit does not manage
- A cleanup no longer deletes a branch that got a new commit or was restored in the same moment, and a merged parent that `workit stack` deletes has a backup for 14 days
- OpenCode: a continuation that fails after a plugin reload frees its worktree, a late end or failure of an older run no longer stops a continued worker, and a scope line such as `RUN: bun test only` is kept
- A keep recorded while a cleanup or purge is running is honored until the deletion of that item begins; a later one is refused with the commit to restore from
- `workit uninstall` replaces host config files whole, keeps a backup and never overwrites another program's change; an interrupted Codex marketplace move keeps Workit loaded and finishes at the next `workit upgrade`
- OpenCode: a follow-up that comes too late for a worker's run keeps its worktree until its own run ends, so another launch can no longer start there in between
- `workit fanout worktree create` or `release` that was killed or failed part way can be run again and finishes, and two at once on one slice no longer collide, and they delete only what is proven to be Workit's

## [3.2.1] - 2026-12-22

### Fixed

- OpenCode: a launch that names a Workit worktree or a planned slice assigns its own worker, `workit-decider` needs no assignment, a finished implementer continues by its `sessionID`, a worktree held by a live worker is refused, and a judge can no longer be continued as an implementer
- `workit gc --branches` reads the pull requests of all branches in one call, and a change that differs only in whitespace no longer counts as landed
- OpenCode: Workit's contract, orders and task context now reach Claude models run through the `claude-agent` provider, in lead and child sessions; before, that provider dropped them
- `workit handoff` and `workit sessions continue-in` show the newest recorded `--next` step first, with its age and, when its branch landed or is gone, why it may be outdated; the computed command follows as `gates:`, then other sessions' steps
- `workit stats` counts a Claude session run through OpenCode once, counts hook denials only from real host hooks, and credits PRs merged in sibling repositories
- `workit_finding` and `workit_worker` accept git SHAs, empty fields and fields of the other action, and name what they ignored
- `TIER: high`, `medium`, `low` and similar words in a spawn prompt select the matching tier with a note, and an unknown word is refused with the valid tiers instead of silently running as `standard`
- `workit check --timeout` always ends at its limit plus a short grace, even when the runtime loses the command's exit, a passing run that ends near its limit is no longer recorded as failed because a leftover process holds its output, and the log says when output may be incomplete
- Claude Code: a finished verifier or reviewer no longer counts as running, so the session is held again for a missing verdict; the hook launcher clears it at `SubagentStop` without loading the runtime

### Added

- `workit gc --trash` lists the worktrees and branches that cleanup removed in the last 14 days, and `workit gc --restore <name>` brings one back

### Changed

- Merged worktrees go to that trash by themselves once nothing uses them, even when `workit pr merge` ran inside one; before, they stayed on disk until `workit gc --worktrees --apply`

## [3.2.0] - 2026-12-17

### Fixed

- A Claude Code tool call whose hook starts late under machine load is now judged instead of passing unjudged: past the 8 s hook deadline the `PreToolUse` hook still runs its gates until a 12 s hard limit (Claude Code kills a hook at 15 s), and records the late start first. Context events (session start, prompt, stop) still skip at 8 s. `workit doctor` (`hook_deadline`) counts these as tool calls judged after a late start, apart from skips.
- The shell hooks now judge a command hidden where the shell still runs it: a `$( … )` or backtick in an unquoted heredoc body (`cat <<EOF` … `$(git checkout -b main)` … `EOF`, `<<-EOF` too) and a PowerShell `$( … )` inside a double-quoted string or `@" … "@` here-string are denied like the plain command. A quoted delimiter (`<<'EOF'`, `<<"EOF"`, `<<\EOF`), a single-quoted PowerShell string or `@' … '@` here-string stays text and runs. Quotes inside a PowerShell `"…$( … )…"` restart, so `echo "$(echo '"')"; git checkout -b main` is judged too. A command with an unterminated quote, or one that would take the tokenizer too long to read (deep nesting, `((((…`), is denied as unanalyzable instead of being half-read or outlasting the host's hook timeout. A PowerShell `@' … '@` here-string body is read as text, apostrophes and quotes included, and an `@" … "@` body runs its `$( … )`. A command nested more than four scripts deep (`$( )`, `eval`, `bash -c`) is denied as unanalyzable instead of its inner levels going unread.
- OpenCode subagent launches bind the worker a pasted `workit fanout brief` names through its `BINDING:` line, so briefs launched in parallel each bind their own worker instead of being refused as ambiguous; a brief from another repository or task, or naming no assigned worker, is refused with the call that fixes it. A `BINDING:` line wins over a conflicting `WORKER:` line, and a brief whose worker another call is still launching is refused with the wait-or-cancel call. Every started worker, whether a `BINDING:` or a `WORKER:` line bound it, keeps a binding on its record, so its Workit tools keep working after a plugin restart and its `workit_worker` `report` may leave out its worker id; a `workit-verifier` or `workit-reviewer` launched without an assignment can report its verdict on the lead's task. `WORKER:` lines still bind (#1205).
- Commands nested more than four scripts deep are denied by every shell guard (the worktree and scratch confinement, the write, ledger and registry guards, the hook-entry, identity and asked-verb readers), not only by the raw-git reader: each one stops at the same four-level cap and treats what lies past it as unanalyzable instead of skipping it. A command run through more than four wrapper hops (`xargs`, `find -exec`, `workit check --`) is denied the same way. Four levels are judged as before, except that the write guards count a wrapper (`timeout`, `env`, `nice`) as one more level.
- Past a hook's hard limit (Claude Code 12 s, Codex and Cursor 45 s), a tool call where the hook is the only gate is now denied unjudged instead of passing: a raw `gh pr merge`, `glab mr merge` or `git push`, a `gh api`/`glab api` write, a `ytrack` call, a write naming a Workit registry, and a confined subagent's write. The reason says to retry once and, if it repeats, run the workit verb (`workit pr merge`, never in the class). Every other call still passes unjudged. The Claude Code launcher answers this before loading the runtime. `workit doctor` (`hook_deadline`) names "N denied unjudged, M skipped".

## [3.1.0] - 2026-12-16

### Fixed

- OpenCode's `/workit-sessions` picker rows read repo, branch, age and the id's start within the dialog's width, instead of an id and a cut-off absolute path; the filter matches each of them, and the description carries the date, the whole branch, the model and the full id. The TUI plugin loads from the `opencode.json` `plugins` entry alone: the 3.0.0 note to list it in `cli.json` was wrong (#1213).
- workit youtrack note, time, meeting, update and create post only a text that an earlier --show printed (a changed text needs a new --show), so no comment reaches YouTrack before the user has seen it (#1196)
- OpenCode delegation refusals name the change that makes the retry pass. A subagent call whose `sessionID` names no child of the coordinator (often an invented one) says to omit `sessionID` and shows the same call without it. A launch that fits several assigned workers lists every assigned worker id with its objective and says that `WORKER: <id>` and `WORKIT WORKER ID: <id>` lines both bind, so a batch of launches retries in one step. A `workit_*` tool field that belongs to another action (`candidateId` on a worker report) names the fields the sent action takes, and the example is always for the sent action (#1199).
- a refused commit subject now names the allowed Conventional Commit types and offers a rewritten subject to retry with; pr create and pr edit --title also check commitlint's subject-case, type-case and subject-full-stop
- Repositories with unprefixed release tags (`1.14.4`, `2.0.0`) work with nothing configured: when no `releaseTagPrefix` or `gitflow.prefix.versiontag` is set, the prefix comes from the newest `[v]X.Y.Z` tag, and every release refusal and unblock names the repository's own `<version>` shape instead of `v<version>`. A raw `git push origin 2.1.0` of a release tag, made or not yet made, is judged as a tag push with the release-tag reason, never by the branch-name policy (#1174).
- A raw `ytrack issue comment restore` (ytrack 0.10.0) asks like `comment delete` instead of being refused as a comment without an issue.
- Each workit_* tool's advertised schema lists the fields each action takes (required ones starred), and a call that sends another action's field is refused with that action's own fields and an example built from the same table, so an agent's first retry passes (#1205).
- The heavy-check lease wraps only the heavy part of a command (inside a user's flock, inside $(…), keeping $vars expandable), bun -e scripts are not read as heavy, raw git refuses setting core.hooksPath or skipping hooks on pull and rebase, and a pgrep/pkill -f that would match its own shell is refused once with the bracketed pattern (#1177, #1182).
- The ledger guard no longer refuses removing a temp copy's .git reached through a variable or a cd (D=/tmp/x; rm -rf $D), and its refusal for an unset variable names the variable (#1185).

### Added

- `workit git merge [<base>]` brings the freshly fetched base into a PR branch through the repository's hooks when a rebase is unwanted or conflicts: a conflict stops with the merge in progress and lists the paths, `--continue` commits the resolution (linted message, session trailer) and `--abort` restores the branch; the next push needs no force. In a Workit workspace the shell hook now refuses raw `git commit|merge|push|cherry-pick|revert|am` that skip the hooks (`-c core.hooksPath=…` however spelled, `--no-verify`, `-n` on commit), naming the workit verb to use (#1200).
- `workit release retag <tag> <sha>|--head` moves a published release tag that went out on the wrong commit to a commit on its release branch, only after you type the tag at your own terminal (an agent's shell gets the exact command to ask you to run). The local and remote tag move, leased and verified; the GitHub release is re-pointed (GitLab's API cannot, and it says so); a `release.retagged` ledger row records the old and new commit. It refuses alias tags, unpublished tags and commits off the release branch (#1197).

## [3.0.0] - 2026-12-11

### Added

- `workit deslop scan <paths…> | --all [--limit <n>] [--json]` scans existing code with no diff: every line of each named file, every file under a named directory, or (`--all`) every tracked file in a language the scanner knows. It reports the findings per file and class, ranked (default the top 20 files; `--limit 0` lists all), and counts the files it skipped. The output is advisory: the classifier was tuned on added lines, so expect false positives on old code. The workit-deslop skill gains a standing-code section (#1131).
- The OpenCode package exports a TUI plugin (`@workit-dev/opencode/tui`; list it under `plugins` in `~/.config/opencode/cli.json`). It adds `/workit-sessions` to slash completion and the command palette, which runs `workit sessions list --json` when invoked and opens a picker of the newest sessions grouped by host; a pick shows the `workit sessions resume <id>` command. Checked on OpenCode 2.4.3; the desktop app does not load TUI plugins (inferred from opencode 2.4.3's plugin-entry detection; not tested in the app) (#1057).
- `workit sessions ask <id|prefix> "<question>" [--host <host>] [--print]` asks a host run headless (`claude -p`, `codex exec`, `opencode run`; default the session's own host) about a session from its cwd, the prompt the question plus the resume brief and transcript path; `--print` prints the command. The MCP server adds read-only `sessions_list` and `sessions_show` tools for Codex, returning the rows of `workit sessions list|show --json` (#1057).
- `workit sessions link <id|prefix>` ties a session to the YouTrack issue its branch names (`feature/APP-123-x`), or to `--issue <ISSUE>`, and `workit sessions time <id|prefix>` drafts the time it took: an estimate from its activity, gaps over 5 minutes capped (Claude Code sessions today). The draft names the `--log --issue <ISSUE> --minutes <n> --date <day>` call that logs it through `ytrack work-item add` after your yes, through the same gate as every `workit youtrack` write (the host's prompt on Claude Code, else `workit approve` in a terminal); the stored work item id keeps a second `--log` from posting a duplicate. Links and logged entries live in `threads.db`, now at schema v2 (#1057, #330).
- `workit dashboard` shows sessions and manages the session index: the page lists, searches and shows indexed sessions (`GET /api/sessions[?q=&host=&limit=]`, `GET /api/session?id=`, the `workit sessions` data with every string stripped of terminal escapes and HTML-escaped), and its settings form turns host sources off and sets a retention in days (`GET`/`POST /api/settings`). A disabled host is not read by any sync (its rows already indexed stay), and a session not updated within the retention leaves the index. A POST without the `x-workit-dashboard: 1` header gets 403 (#1057).
- `workit ledger check` and `workit ledger verify-integrity` copy the ledger into the per-clone `store.db` (rows appended since the last copy, by byte offset; a torn last line waits for its newline) and compare the copy with `ledger.jsonl`: row count, order and each row's hash. A copy that differs is a warning naming the first differing row, rebuilt on the next run; `--json` reports it under `store`. `ledger.jsonl` stays the only file written and the one every command and hook reads (#1057).
- On GitHub, `workit pr merge` posts a `workit/verdict` commit status (state `success`) on the merged head once the forge reports the PR merged: its description names the accepted verdict, its kind and result, the lane, fresh or carried, `self`, and an `--unverified` or `--unreported-ok` override (`verdict none lane=none exempt` for a lane-none PR). It is best effort: without commit status write on the token (GitHub `repo` or fine-grained "Commit statuses: write") the merge stands and prints one warning, and `verdictStatus` in `--json` records it. GitLab gets no status (`verdictStatus: null`): its status API adds an external pipeline job to the project. The GitHub adapter gains `setCommitStatus` and `commitStatuses` (#1133).

### Changed

- The CLI keeps tasks in `store.db` too (`task` and `task_event`): a task is imported from its `tasks/<id>/events.jsonl` the first time a CLI command touches it, each later event is stored once, and the CLI reads a task from its stored state plus any events its log gained since. Its `events.jsonl` and `snapshot.json` are still written, so hooks and OpenCode (which never load SQLite) and an older Workit read every task as before; `workit gc` compaction makes the next touch import the folded log again (#1057).
- `workit ledger verdict --capture` also stores each capture in the clone's `store.db` (zstd, by digest), as `workit check` does its logs; the file under `blobs/captures` is still written, and a capture recorded before this still reads from its file (#1057).
- `workit gc --store --apply` also drops the `store.db` rows of tasks whose `tasks/<id>/` dir is gone, then vacuums `store.db` and reports the bytes reclaimed; the dry run counts the task rows it would drop (#1057).

### Removed

- **BREAKING: Cursor and Pi are no longer supported hosts.** Workit supports Claude Code, OpenCode and Codex. The `@workit-dev/cursor` and `@workit-dev/pi` adapters, their hooks, extension, doctor rows, session readers and the `workit-mcp` registration for Cursor are gone; the MCP server (`workit-mcp`) is registered by Codex only. `workit setup|install --hosts=cursor|pi` and `workit sessions … --host cursor|pi` exit `invalid_input` naming `claude-code`, `codex` and `opencode`. *Migration:* `workit upgrade` removes an existing install and prints one row per host: for Cursor, `~/.cursor/plugins/local/workit`, Workit's entries in `~/.cursor/settings.json` and `~/.cursor/mcp.json`, and Workit's block in `~/.cursor/cli-config.json`; for Pi, the `npm:@workit-dev/pi` entry in `~/.pi/agent/settings.json` `packages`, the package under `~/.pi/agent/npm/node_modules/@workit-dev/pi` and old `~/.pi/config.json` entries; and Workit's recorded `ytrack` skill copies for both. A host file it cannot parse is reported as `skipped` and left unchanged, and the upgrade still succeeds. Your own files (such as `~/.cursor/rules/*.mdc`) are never touched. `workit uninstall --hosts=cursor|pi` still works on a leftover. Stored `cursor` and `pi` values in `index.db`, the ledger and `workspaces.json` still read without error ([migration](docs/guides/migration.md#300-cursor-and-pi-are-removed)).

### Fixed

- An older Workit keeps reading and writing a SQLite store (`workit.db`, `threads.db`, `index.db`, a clone's `store.db`) that a newer one changed only by adding tables, columns or indexes, instead of refusing it as written by a newer Workit and silently dropping run and hook-denial telemetry. Each store now records `compat_version`, the lowest schema version that can still write it, and a build refuses only a file whose `compat_version` is above what it knows; `workit.db`'s v2 (`last_failures`) is additive, so its `compat_version` is 1. This protects releases from this one on: 2.44 and older still refuse any newer file (#1057).
- On OpenCode a native subagent launch whose prompt carries the `WORKER: <slice>` line `workit fanout worktree create` prints binds the assigned worker whose objective, stopping condition or scope names that slice, instead of being refused as ambiguous; a refused launch now names the exact `WORKER: <id>` line to add for each candidate.
- On OpenCode (TUI and desktop app) Workit approvals use OpenCode's own permission prompt instead of sending you to `workit approve` in a terminal: a YouTrack write, `workit sessions time … --log`, `workit release notes approve <v>` and `workit pr merge --unreported-ok` show their full text in the prompt on the agent's call, and your Allow runs that one call (once, two minutes, same records as Claude Code's prompt); Reject runs nothing. An agent's `workit approve <id>` is asked the same way and records your answer.
- On OpenCode `workit ledger void <id> --reason "<why>"` is asked in OpenCode's permission prompt, showing the verdict, checkout and reason; your Allow voids that one verdict, Reject voids nothing, and a shell no prompt asked still refuses. Claude Code and Codex keep the terminal-only rule (#1130).
- YouTrack issue ids with a mixed-case project short name, such as `brACMEdevops-1234`, are accepted by every `workit youtrack` verb, the raw-ytrack hook, `workit_context`, issue links and the branch-to-issue match; `workit_context` names why YouTrack context failed instead of only "unavailable". The hook reads `ytrack issue comment add <id>` as the comment it is (a `--duration` such as `7h30m` maps to `--minutes 450`) and `ytrack issue comment list` as a read (#1148).
- On OpenCode a raw `ytrack` write no `workit youtrack` call carries is asked in OpenCode's own permission prompt instead of asking you to run it in a terminal. The prompt shows the whole command with each `$(workit dir <kind>)` resolved, the text of each file it posts and each attachment by name and size. It asks only on one plain `ytrack` call it can read in full; a chain, pipe, wrapper, variable, another substitution, `--editor`, stdin, a missing file or an option in a glued form (`-Ffile`) is refused naming the plain call. Claude Code and Codex are unchanged (#1149).
- On OpenCode `workit pr merge` in a workspace that does not grant merge is asked in OpenCode's prompt: your Allow merges that one PR (CI, threads and the verdict still gate it; no grant is written; the next merge asks again), Reject merges nothing. `workit grant set` stays a terminal-only step, and other hosts keep the grant's refusal (#1149).
- On OpenCode the refusals around worker launches name a step that works as printed: a `workit-verifier` or `workit-reviewer` launch needs no worker assignment; a launch with none names the exact `workit_worker` assign call; a subagent that tries to launch its own is told to use its own read, grep and glob tools or report back (#1141); continuing a reported worker names its slice's `workit fanout brief <slice> --name <plan> --mode resume`, a new judge launch, or the assign call; and the `workit worker report|cancel` retry command carries `--cwd` of the task's checkout, so it works from another worktree (#1150).
- An approval prompt shows every line of the text your yes covers: a YouTrack comment or description, and any multi-line field `workit approve` shows, is no longer cut after 60 lines with "N more lines", so nothing past the cut can be approved unseen (#1156).
- A ledger guard refusal names the path the command resolves to and the ledger it holds (`removes / …, which is or holds <repo>/.git/workit/ledger`), instead of a bare `/` or the dir as written. When the path came from a variable that is unset or empty (`rm -rf $S/` resolving to `/`), it quotes the operand as written and says to name the path literally. A refused `mv` advises moving the files you made, or asking the user to move the repository, instead of removing files by name (#1151).
- The test suite no longer writes your real `~/.local/state/workit`. A hook a test ran with an env that had no `WORKIT_STATE_DIR` fell back to the real home and counted its run in `hook-runs/`, so `workit doctor`'s `hook_runs` line showed Codex and Cursor as active hosts. The test preload now gives `HOME` and `os.homedir()` a temp home for the run and fails every test file if a state dir still resolves outside the run's temp dirs (#1132).

## [2.45.0] - 2026-12-08

### Added

- `workit sessions show <id|prefix>` prints one indexed session (host, id, cwd, branch, model, start and update times, token totals) with its title read from the host's own store at display time, never stored; an ambiguous prefix exits `invalid_input` listing the candidates. `workit sessions search <query>` lists the sessions whose id, cwd, branch or model contains the query, and `search` and `list` take `--host`, `--repo <dir>` and `--since YYYY-MM-DD`. A host whose store cannot be read is a warning while the others still list (#1057).
- `workit check` also stores each log in a per-clone SQLite file, `<git-common-dir>/workit/store.db` (zstd, by digest), which keeps it while a ledger row names it; the `log:` path it prints is unchanged. `workit gc --store` lists, and `--apply` drops, the stored logs no ledger row names that are older than 30 days. The write gate denies an agent's edit or shell write to `store.db` and its `-wal`, `-shm` and `-journal` like the ledger (#1057).
- `workit sessions resume <id|prefix>` resumes a session in its own host (`claude --resume`, `codex resume`, `opencode --session`, `agent --resume`, `pi --session`) from its recorded cwd, and `workit sessions continue-in <id|prefix> --host <host>` starts a new session in another host whose first prompt is a resume brief of at most 4 KB naming the source host, id and transcript path plus the cwd's git and ledger state. Both run an argv with no shell; `--print` prints the command instead. A subagent is refused naming its lead, and a session whose cwd no longer exists is refused naming the directory (#1057).
- Claude Code: `/workit-sessions` opens a Workit sessions pane beside the chat, a mod in the plugin that lists `workit sessions list --json` (host, id, branch, model, last activity, tool calls) and refreshes on open or on its Refresh button (#1057).
- `workit dashboard [--port <n>]` serves a read-only local web view of `workit stats`: it binds 127.0.0.1 only (a free port unless `--port`), prints its token URL once and stops on Ctrl-C. A request without the token (in the URL or as `Authorization: Bearer`), with a Host other than `127.0.0.1` or `localhost` on that port, or with another Origin gets 403, and no CORS header is sent. `GET /api/stats[?since=&until=]` returns the same envelope as `workit stats --json` for that window; the page ships in the package, with no CDN (#1057).

### Changed

- `workit gc` (and `workit gc --apply`, the same default) also removes the per-user state markers hooks read once they pass their retention: `stale-plugin/` and an `agent-stamps/` session after 7 days, `live-sessions/` and `drafts-shown/` after 30, a `worktree-bind/` binding once its worktree is gone, and a lead's `issued/` ids with their `issued-tokens/` only when all are 30 days old and no live-session marker of that lead is left, so a resumed verifier keeps its token; `--dry-run` counts them. Each session's last failure for `workit feedback` now lives in `workit.db` (`last_failures`); the CLI imports an older Workit's `last-failure/` files once and deletes them (#1057).

## [2.44.0] - 2026-12-08

### Added

- `workit check <name>` on a clean tree whose exact tree and configured argv already passed (and has not failed since) reuses that run instead of spawning the command: it prints `reused passing run <row id> (same tree <short>, <age> ago); --force reruns`, exits 0 and records a row naming the reused run with no duration (and a zero-duration task observation), so gates and task requirements see passing evidence on the head and `workit stats` counts no hours for it; an interrupted run does not block reuse. `--force` reruns; a dirty tree, a changed argv, a failed last run and an ad-hoc `-- <cmd>` always run (#1053).

## [2.43.0] - 2026-12-08

### Added

- `workit ci wait` on a PR keeps polling after CI passes while the forge still settles it (`babysit: wait-forge`: mergeability computing, or the PR in a merge queue), then exits 0 once it settles (`reason: merged` when the queue lands it); past `--timeout` it exits 4 with `reason: forge_settling`, naming `wait-forge`. The ship skill and babysitter agent run one background `workit ci wait` on `wait-forge` instead of a `sleep` and `pr status` backoff loop (#1053).

## [2.42.0] - 2026-12-08

### Added

- `workit stats` reports check time and token cost by kind: `checks.hours`, `checks.byName[]` (runs and hours per check name, the top three and `(other)`) and `checks.repeatGreenShare` (the share of check hours that re-ran a tree and argv which had already passed), and `tokens.byModel[]` (weighted tokens and share per model, the top three and `(other)`) with `tokens.subagentShare`. The human output gains one line for each (#1053).

## [2.41.1] - 2026-12-08

### Fixed

- `workit release start` holds the local release branch it creates, so the Stop hook no longer asks to push it before `release finish` (#773).

## [2.41.0] - 2026-12-08

### Added

- `workit workspace set <ws> releaseNotesLocale=es` (or `pt-BR`, `null` to unset) names the language of its release notes: `workit release notes draft` opens the draft with one hidden comment naming it, and `release notes draft` and `show` print it; unset, the draft is unchanged. `workit release finish` now prints a first line saying to run it in the background when the host's shell timeout is shorter, like the other long verbs (#773).

## [2.40.0] - 2026-12-08

### Added

- `workit release publish --draft <tag> [--latest] [--wait]` publishes a tested draft GitHub release under the release grant: it refuses unless the forge release for the tag is a draft (`not_a_draft`, `no_draft_release`, `ambiguous_draft`) and the tag is on the remote trunk (`not_tagged`, `not_on_trunk`), publishes it (Latest only with `--latest`), records one `release.draft_published` ledger row and, with `--wait`, waits for the workflow runs on the `release` event and verifies the tag and the published release. GitLab has no draft releases, so it refuses `no_draft_releases` there. `workit verify-delivery release --tag <tag> --published` confirms the publish from the forge (a `forge_release` observation; a draft does not count, a failed forge read answers `unavailable`), and `release publish --draft` names it as its next step. A failed release workflow under `release tag --wait` now names `workit ci rerun --run <id> --reason flake` (#1011).

## [2.39.3] - 2026-12-08

### Fixed

- `workit changelog apply` no longer folds duplicate `###` category headings (an entry goes under the first matching heading, later duplicates stay, and a note names `--normalize-only`, which still folds them); `workit release finish` fast-forwards a local base branch strictly behind its remote and says so, a diverged branch is still refused, and `--dry-run` moves nothing (#1009, #773).

## [2.39.2] - 2026-12-08

### Fixed

- A squash merge can no longer land a commit header over the repo's commitlint `header-max-length` because of the ` (#N)` GitHub appends: `workit pr merge` on GitHub without `--subject` checks `<PR title> (#N)` and refuses `title_too_long` with a shortened `workit pr edit --title …` to retry (`workit stack land` refuses it in its pre-flight, before any PR merges), `pr create` and `pr edit --title` keep 8 characters of the limit free for the suffix, and a JS or TS commitlint config naming `config-conventional` (without its own `header-max-length`) is now held to 100 characters instead of left unchecked (#939).

## [2.39.1] - 2026-12-08

### Fixed

- `workit feedback --post` no longer needs a configured login when gh holds exactly one github.com account (the ask names it and the post uses it), and `workit gc --worktrees --apply` removes an already empty legacy `<repo>-wt` directory beside the project (#1022).

## [2.39.0] - 2026-12-08

### Added

- `workit release tag vX.Y.Z --float-major` moves the floating major tag (`v1`) to an already released vX.Y.Z on the trunk under the release grant: it updates only `refs/tags/v1` with a lease, verifies the remote tag, records a `release.float_major` ledger row and never creates a forge release; `workit git push --release v1` (or `v1.4`) and a raw `git push origin v1` now refuse an alias tag and name this command (#650, #1015).

## [2.38.0] - 2026-12-08

### Added

- `workit ci wait --tag <tag>` waits on the CI runs a pushed tag started and says at once when no workflow runs on tag pushes; `workit ci rerun --run <id> --reason flake|infra` reruns the failed jobs of one workflow run (a tag's release run), under the same grant, record and once-per-head rule (#1052).

## [2.37.0] - 2026-12-08

### Added

- A live `verified` verdict by a non-author carries recorded proof: `workit ledger verdict verified --kind live --capture <file>` (repeatable, at most 5 MB each) stores each log, screenshot or HTTP transcript under the store's `blobs/captures/` by sha256 and lists them on the row (`captures`); `--evidence <evidence id>` naming a passing check run on the head (the id `workit check` printed, or its ledger row id) stands in. With neither the verdict is refused `capture_missing`. Every verified verdict's `checkEvidence` now names the check run it relied on (`rowId`, `logDigest`). `workit gc` prunes captures with the check logs. The verifier agent, the verify-app skill and the verifier's SubagentStart text show how to attach one (#1051).

## [2.36.0] - 2026-12-08

### Added

- `workit stats --audit [--since --until] [--json]` reports the share of merged PRs in the window that carry an accepted non-author verdict at the merged head (fresh or carried by the merge gate), lists each miss by class (outside Workit, no verdict, self only, unread head) with the verdict kind mix and overrides used, and is the weekly verdict audit in the release checklist (#1051).

## [2.35.0] - 2026-12-08

### Added

- `workit pr merge --unreported-ok --reason <why>` merges a PR head whose CI never reported (external CI that posts no status, a required check that never registers) after the user's yes in the host's prompt on that call (Claude Code, Pi) or a run in their own terminal; workspace `unreportedChecks: allow`, which only the user sets in their own terminal, lets agents take it without asking. It never overrides a failing or running check, waits until CI was awaited 20 minutes (`ci wait`'s default) on that head, and records each override as a `merge.unreported_ok` ledger row with the missing checks, the wait and the reason (#1038).

## [2.34.3] - 2026-12-08

### Fixed

- `workit pr merge`, `workit stack land` and `pr status` now decide CI readiness through the same rule as `ci wait`: a PR head where every check was skipped and none passed reads checks `pending` and `WAITING_CI` (`checks_not_registered`) instead of passing and READY, and is not merged (a skipped required check beside a passed one still counts as satisfied), and the forge merge carries the head that ready read named. A ready PR wait now reports `reason: passing` or `reason: no_ci` (was `checks_passing` / `no_checks`), the branch wait's names (#1050).

## [2.34.2] - 2026-12-08

### Fixed

- a finding resolved as fixed no longer re-opens when the branch moves on; it re-opens only on failed evidence that names one of its refs, and closing accepts any current passing check recorded after the finding (#1005).
- `workit ci wait --branch <b>` no longer reports a tip green when nothing passed: a wait that ends inside the 2-minute grace with no check on the tip now exits 4 instead of `CI none`, and a tip whose only checks were skipped (on a branch or a PR head) waits like an empty set instead of reading ready. The PR and branch waits now decide through one readiness rule; a branch with no CI still ends `CI none` (`reason: no_ci`) after the grace (#1050).

## [2.34.0] - 2026-12-08

### Changed

- Every spawned Workit worker now reads one short set of worker orders first: at the top of `workit fanout brief`, at the start of the SubagentStart text on Claude Code and Codex, and in OpenCode's `<workit-standing>` part; the agent files and the brief's RULES no longer repeat them (#1049).

## [2.33.1] - 2026-12-08

### Fixed

- `workit pr create` on a branch a recorded stack places on a parent now opens the PR against that parent when `--base` is absent, and refuses an explicit `--base` elsewhere (such as `main`) with a `Retry as:` naming the parent, so a stacked child no longer opens against the trunk by mistake (#1049).

## [2.33.0] - 2026-12-08

### Changed

- A Workit verb whose exit code is its answer (`check`, `ci wait`, `pr merge`, `release …`, `verify-delivery`) now ends a failed or refused run with one stderr line naming the verb and the exit code (`workit: error: check did not pass (failed, exit 1)`), `--json` included, so `| tail` or `| head` on stdout can no longer hide it; the hook that denied piping these verbs into `tail` or `head` is gone (#912, #1048).

## [2.32.4] - 2026-12-08

### Changed

- Subagent confinement no longer refuses a write whose target it cannot read (a variable, `eval`, `cd -`, an inline script); it still refuses a write to a literal path outside the worktree or scratch dir, an unquoted heredoc that runs a command substitution, and an implementer's git changes that belong to the lead (#1048).

## [2.32.3] - 2026-12-08

### Changed

- Claude Code no longer runs a Workit hook on `Read`, `Grep` or `Glob`: it only counted a budgeted worker's tool calls and started a node process on every read (about 145k in six weeks). A worker's TIMEBOX budget now counts its shell, edit, spawn and skill calls (#1048).

## [2.32.2] - 2026-12-08

### Fixed

- Step 0 stores, hardened (#1061): the session index reads a huge transcript line in linear memory and skips a line over 64 MiB; the hook-denial drain picks up spool files a killed CLI left behind and never counts a line twice; a verb that calls process.exit still records its run; an internal OpenCode launch error is no longer counted as a hook denial; the write gate now guards threads.db and index.db like workit.db; and the sqlite-text-column repo rule also catches ANY, untyped and interpolated columns.

## [2.32.1] - 2026-12-08

### Fixed

- the Claude Code plugin ships its icon (the existing Workit mark), so Claude Code 2.1.339's strict plugin validation no longer fails on ICON_MISSING (#1060).

## [2.32.0] - 2026-12-07

### Added

- `workit stats [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]` prints a window's baseline (default: the last 7 days), each metric with its n: hand-offs per week, hook denials per 1k tool calls, refusal rate by model, weighted and raw tokens per merged PR (from the Workit ledgers of the repos the sessions ran in, with coverage), check p50/p95, and what Workit recorded itself in workit.db; `--json` is one envelope under 2 KB. index.db now rereads every host store when its readers count differently, and a hook denial is no longer also counted as a refusal (#1047).

## [2.31.0] - 2026-12-07

### Added

- Workit now records its own events in a per-user `<state>/workit.db` (mode 0600): one row per CLI run (verb, envelope code, refusal reason, a hand-off flag for refusals only the user can clear, exit code, duration), verdict results, each check run's duration with CPU and max RSS (Linux), and hook denials from every host but Pi. Numbers and keyed hashes only: no argv, environment, error text, path or branch name is stored. Recording is best effort and never changes a run's output or exit code (#1047).

## [2.30.0] - 2026-12-07

### Added

- `workit sessions list [--limit <n>] [--json]` lists the newest Claude Code, Codex and OpenCode sessions (20 by default) from a new per-user index, `<state>/index.db`: host, id, lead, updated, model, token kinds (and cost where OpenCode records it), tool calls, Workit calls, hook denials, refusal codes and hand-offs (Claude Code). Each run first syncs only what changed (Claude Code transcripts from a byte watermark per file; the Codex and OpenCode databases read-only, never written). The index keeps numbers plus the native id, cwd, branch and model, never a title, prompt or tool input; a new repo rule (`sqlite-text-column`) refuses any other TEXT column in a Workit SQLite migration. Cursor and Pi sessions are not read yet (#1047).

## [2.29.6] - 2026-12-02

### Fixed

- a release whose npm publish hits a transient sigstore TLOG_CREATE_ENTRY_ERROR (409) retries up to three times with growing pauses (10, 30, 90 s) instead of holding back the host packages and the CLI, as 2.29.5 did

## [2.29.4] - 2026-12-02

### Fixed

- on Claude Code in auto mode, a granted Workit write is no longer handed to the user's terminal: `workit setup` and upgrade refresh the auto-mode line to also cover the granted verbs run with `--cwd <dir>` on another checkout (the CLI applies the grants of the workspace covering it, or its defaults: merge and release refused) and `workit ledger verdict` (the author's `--self` and a hook-issued verifier's or reviewer's; `ledger void` stays the user's), stating only what the CLI refuses; the session rules and the ship skill on every host say to rerun a classifier-denied chained granted verb once alone, verb first, and to ask in chat when a plain call is denied, never to hand it to a terminal; and a denied wrapped `workit youtrack` write or `release notes approve` (and the CLI's own approve refusal) names one plain call with the sub-verb before `--cwd`, keeping the `cd` only where a word reads the directory (#1013).

## [2.29.3] - 2026-12-02

### Fixed

- a raw `gh pr ready`, `gh pr merge` or `gh pr edit` (and glab's) is denied with the matching `workit pr` call as `Retry as:`, so an agent uses the granted verb instead of handing the command to the user; `gh api` / `glab api` writes that create, move or delete refs (REST git/refs, GraphQL createRef and similar) are denied like a raw push to that ref, and so are branch-protection, ruleset and default-branch writes; a GraphQL call whose document the hook cannot read (a file, a shell expansion) is denied in a workspace unless it provably only reads; a retry printed from the agent's words never turns a quoted `$(…)` into a live one; a raw first push or root commit names `workit git push` / `workit git commit` (#1014, #1027).

## [2.29.2] - 2026-12-02

### Fixed

- an agent can no longer turn off the release-notes review, judged per release line: lowering `releaseNotes` (or a track's) from review, unsetting it, removing the entry that holds it, or remapping which line a tag resolves to where a line is review (a track's `tagNamespace` or branches, a release package's namespace, the tag prefix, a track or package added or removed, `defaultProfile`) is the user's, asked at their terminal; the grant seal (now version 2, after the user runs `workit workspace seal` once; existing version-1 seals keep working) covers all of it, so a direct file edit reads as review for every tag that was on a review line, and `WORKIT_WORKSPACE_NAME` takes the stricter of the named entry and the folder's own; `workit release tag` now waits for approved notes under review too, as release finish and `git push --release` do, refusing with nothing tagged until the user approves the draft (`--dry-run` reports the mode); all three hold a tag under a review track's `tagNamespace` at review whatever line it resolves to, so a tag prefix from `gitflow.prefix.versiontag`, `WORKIT_PROFILE` or a named entry cannot lower it, and a tag a review track without a `tagNamespace` shares with the workspace line takes the stricter review (#1030).

## [2.29.1] - 2026-12-02

### Fixed

- a hook's `Retry as:` suggestion now does what the denied command did: it copies the command's words and leading env assignments as you wrote them (quotes, escapes, `~` and empty arguments kept), leaves out identity and state assignments the identity guard refuses, turns a leading cd into --cwd only when its dir is one certain word and every word plainly means the same from any directory (no `$`, glob, `<(…)`, `~+`, path-like assignment such as `NODE_OPTIONS=--require=./x.js` or relative command after `--`; otherwise the cd stays as written, and a cd in a subshell or the background never moves the call), gives no retry when a `<(…)` is glued to another word, carries a cd-wrapped YouTrack write's directory, and names the file an earlier step writes for the call to run that step first; an implementer's `PATH=… workit check --cwd <worktree>` is accepted as one plain call instead of a cd chain (#1020).

## [2.29.0] - 2026-12-02

### Fixed

- a checkout no workspace glob covers (an agent's scratch clone, a renamed or moved repo) belongs to the workspace whose `remotes` list claims every URL of its origin (a whole-repository claim before `owner/*`), but gets that workspace's grants only for targets the same list claims (a push or forge repository elsewhere gets the defaults), and `grant show` says which rule matched. An action or read without a named target is judged by the remote a push from here uses, so a fork's fetch-only `upstream` caps nothing. A `remotes` pattern `owner/*` names that owner on the workspace's forge (`vcs.host`, else github.com or gitlab.com), where before it was invalid; `owner/repo` keeps naming the repository `repo` on the host `owner`, so write `github.com/owner/repo` for an exact repository. The user changes a workspace's glob with one command, `workit workspace set <ws> glob=<g>`, keeping its grants; a relative glob or one at the filesystem root or home folder is refused (#1018, #1017).

## [2.28.0] - 2026-12-02

### Fixed

- under the push grant, `workit git push` makes the first push of a protected branch to a remote that lacks it (an empty remote, or one whose protected branch already holds the commit; never a commit only an unprotected branch or a tag has: a remote with refs but no protected branch refuses, and the user makes that first push with `git push -u origin <branch>`), only creating the branch; `workit git commit` makes the root commit of an empty repository (no refs, no commits) on a protected branch; and `pr create` without --base targets the trunk when the remote reports that the configured target (develop) does not exist, and refuses when the remote cannot be asked (#1016, #1012).
- `workit release tag` works on trunk repos with a bare version tag scheme and no trunk CI: `releaseTagPrefix` (empty allowed) is a workspace setting, `trunkCi: if-present` tags a trunk with no CI while red or pending CI still refuses, the changelog refusal names the exact heading it looked for, and `release tag --wait` with no workflow that runs on the tag push refuses at once instead of waiting silently. `trunkCi` applies only to the workspace entry that sets it, its grace runs from when the tip was pushed (GitHub's activity feed) (#1010, #1006).

## [2.27.13] - 2026-12-02

### Fixed

- a verdict refused for uncommitted tracked changes names the files (quoted when a name holds control characters); a refusal for a run on uncommitted changes says how to get a clean run; a head_moved after an unstamped (piped) check run says so and names the plain rerun; check names are validated before they appear in a suggested command; and a docs-only --self verdict no longer warns about a missing check test when the repo configures none (#999, #1012; refs #1007).

## [2.27.12] - 2026-12-01

### Fixed

- an agent's `workit release --cwd <repo> notes approve <v>` (--cwd before or after the verb, or a cd-wrapped call's suggested retry) now gets the host's inline ask on Claude Code and Pi, and a refused approval names that plain in-agent retry first, with the outside terminal only as the last resort (#1019).

## [2.27.11] - 2026-12-01

### Fixed

- a PR head with no checks yet where CI runs on the PR, or where that cannot be read, reads pending (checks_not_registered), never ready: pr status, babysit, pr merge, stack land, the fanout board and ci wait (PR and --branch mode) wait for checks to register and fail at the bound instead of passing on an empty set. On GitHub the forge decides, 120 s after the PR's last update: an Actions run for the head, or only external statuses on the base tip, means CI still to report; no run reads none and says why (Actions started no run on this head, or no CI configured) (#1003).

## [2.27.10] - 2026-11-26

### Fixed

- on Codex, a subagent's and a lead's workit check runs are each bound to their own thread (CODEX_THREAD_ID), so a verdict is held to and cleared by only its own thread's runs, and the Codex hooks now deny a command that changes an identity or state variable around a workit call (#994).

## [2.27.9] - 2026-11-26

### Fixed

- a workit call run with another WORKIT_STATE_DIR, XDG_STATE_HOME or HOME can no longer forge an issued session's bound verdict: the hooks deny such a call on every host, and each checkout reads its issued-session registry from the state dir its host's hooks pinned (#983).

## [2.27.8] - 2026-11-26

### Fixed

- an agent's shell command that runs Workit's own hook entry (any host's launcher, source or bundle, by name or resolved path) or removes or moves .git, .git/workit or a dir holding the ledger is denied on every host

## [2.27.7] - 2026-11-26

### Fixed

- on every host, a verdict (--self included) or commit is refused as foreign_host_session when two of OPENCODE_SESSION_ID, PI_SESSION_ID and CODEX_THREAD_ID are set, or when one names another host than the shell's own (WORKIT_HOST, Claude Code's marks, Cursor's CURSOR_AGENT), so prefixing OPENCODE_SESSION_ID=nobody-N in a Codex, Pi or Cursor shell no longer records an independent verdict (#986).

## [2.27.6] - 2026-11-26

### Fixed

- in a Claude Code shell, OPENCODE_SESSION_ID, PI_SESSION_ID or CODEX_THREAD_ID no longer let a session record a verdict or commit as an invented nested-host session; the identity guard also denies changing those variables, CLAUDECODE or CLAUDE_CODE_ENTRYPOINT beside a workit call (#981).

## [2.27.5] - 2026-11-26

### Fixed

- on Claude Code and Codex a verdict is held only to check runs whose agent id a claimed hook stamp named, so an agent id set from the shell no longer binds or clears a verdict; a run no stamp named prints that it is bound to no agent and the plain workit check call to rerun.

## [2.27.4] - 2026-11-26

### Fixed

- a verdict under a hook-issued verifier or reviewer id now needs that id's token even from a shell with its host variables cleared (no WORKIT_HOST, WORKIT_HOST=cli, or a host named without its session); the merge gate also refuses such rows already recorded (unbound_session).

## [2.27.3] - 2026-11-26

### Fixed

- `--body-file -` on Node no longer drops the start of a piped body when the writer is slow to close the pipe

## [2.27.2] - 2026-11-26

### Fixed

- the identity-variable guard now reads the script in glued short-option clusters such as `script -qc`, `su -lc` and `runuser -lc`, so an identity change inside them is denied.

## [2.27.1] - 2026-11-26

### Fixed

- Removing a worker's scratch directory now retries a busy or racing directory under Bun as well as Node; Bun accepted the rmSync retry options but never retried.

## [2.27.0] - 2026-11-26

### Added

- a Claude Code or Codex subagent's `workit check` runs now carry its own agent id, so a verifier's verdict is held to its own check runs and a lead's verdict no longer counts its subagents' runs; OpenCode and Pi children are held to the runs their own session made. On Claude Code and Codex the hook also refuses a command that changes Workit's identity variables: a guard against careless changes, not a sandbox.

## [2.26.2] - 2026-11-26

### Fixed

- the write confinement counts more loader environment names (SSH askpass, cargo and rustc wrappers, JVM and .NET startup options, BUN_OPTIONS, NODE_PATH, npm_config_*, PROMPT_COMMAND, PATHEXT, PSModulePath), reads a pwsh -WorkingDirectory before the script as a cd, and lets a judge run a read after a non-loader env or prefix assignment

### Changed

- hooks load about 9 KB less: the workspaces.json editor descriptions now live only in the CLI's schema generator

## [2.26.1] - 2026-11-26

### Fixed

- `workit changelog apply` writes CHANGELOG.md through a temp file and a rename, keeping its mode, CRLF line endings and symlinks, and the roll before it reads every release tag's changelog in two batched git calls, so `pr create --changelog` no longer pays a git process per tag.

## [2.26.0] - 2026-11-26

### Changed

- `workit changelog apply` and `workit pr create --changelog` now move [Unreleased] entries a release tag already shipped into their release sections before adding the new entry, in the same commit; the output says how many moved.

## [2.25.6] - 2026-11-26

### Fixed

- under worktree and scratch confinement, a PowerShell statement (a pwsh -c script or the PowerShell tool) or a cmd /c statement now passes only when its command is a known read; writer cmdlets and aliases, .NET static calls, & and dot-source invocation, script paths, stdin scripts, glued -EncodedCommand forms, xargs -J and find -exec {} count as writes in their run directory

## [2.25.5] - 2026-11-26

### Fixed

- under a judge's or an implementer's confinement, a pwsh or powershell -File script (and pwsh x.ps1), an -EncodedCommand (-enc, -e), iex or Invoke-Expression inside a -Command script, a cmd /c link or write target spelled with a %VAR% or !VAR! variable, and an xargs or parallel command whose name stdin fills in (xargs -I{} {} f) count as a write in the directory they run in; pwsh -c Get-ChildItem, cmd /c dir and xargs cat still run (#880).

## [2.25.4] - 2026-11-26

### Fixed

- a Workit command writing the threads store no longer fails as busy while another process makes many short writes; it waits until five seconds pass with no commit (#963).

## [2.25.3] - 2026-11-26

### Fixed

- a judge's or implementer's read-only python -c, node -e or heredoc script with f-strings, template literals, whole-line comments, division, a string's .replace, .to_bytes or a Map's .delete now runs, and inline-script escapes (node --eval=, python3 -mpip, NODE_OPTIONS set anywhere in the command, NAME+=value before a command, Reflect and operator calls, a backslash-newline in an unquoted heredoc) are refused.
- a judge's or implementer's inline python -c, node -e or bun -e script may import only the modules Workit reads (json, re, pathlib, os.path, sys reads, Node's path, url, util, fs reads and the like) and use a module only as name.member, so string-run sinks (timeit, runpy, pickle, ctypes, numpy writers), Node's module globals, process.binding, awk system() and print >, sed w and e, deno eval, tsx -e, flock, ssh and watch are refused, and a verifier's refusal names the import with a retry from its scratch dir.

## [2.25.2] - 2026-11-26

### Fixed

- shared-workspace warnings match Workit only as a whole word in any script, so a non-ASCII letter or digit next to it (Workité) no longer counts as a boundary.

## [2.25.1] - 2026-11-26

### Fixed

- the registry guard now reads a compound `cmd /c "…"` or `pwsh -Command "…"` script statement by statement, and judges `xargs` or `parallel` fed a guarded path on stdin, so a link into a guarded path hidden there is denied.
- the registry and ledger guards deny a link or mount (`ln`, symbolic too, `cp -l|-s`, `mount`, `bindfs`) whose source is or holds Workit's state, config or a ledger, so a write through it later in the same command no longer slips past; a ledger under a git common dir not named `.git` (a bare repository, `--separate-git-dir`) is guarded; and the Stop hook stops trusting a `pr.gate` row once the verdict it cited is voided or its set cover expires (#891).

## [2.25.0] - 2026-11-26

### Added

- a workspace `shared: true` setting makes `workit pr create` and `workit pr edit` warn (never block) when the PR title, body or a new Markdown doc names Workit

## [2.24.0] - 2026-11-25

### Added

- set verdicts (#891): `workit ledger verdict … --set <name>` shares one non-author review with every PR on this machine whose diff is the same (a lockfile outside the hash needs green CI), `ledger void` retires it, and a sealed workspace `additiveRiskPaths` lets a listed workflow's guarded appends follow the rest of the diff's review lane instead of `--unverified` per PR.

## [2.23.2] - 2026-11-25

### Changed

- hook bundles are about 60 KB smaller: hook-loaded schemas validate with zod/mini, and the operation request schemas no longer load in hooks.

## [2.23.1] - 2026-11-25

### Fixed

- Checks running without a slot no longer starve an aged suite waiting on memory; a killed or hung one is pruned or reaped (`workit lock status` shows `stuck?`, `workit lock reap` frees it); wait estimates count no slot for short or io waiters; `workit lock`, `workit run` and `workit fanout plan` read a check's own `heavy`.

## [2.23.0] - 2026-11-25

### Added

- `workit doctor` warns (`changelog_released`) with the count of [Unreleased] entries a release tag already shipped and the oldest release, and names `workit changelog roll`; it says nothing without release tags, in a shallow clone or without a changelog. `workit changelog release --notes-format github` puts the notes between `<!-- workit:changelog <tag> -->` markers, cut at 24,000 characters with a compare link; `workit release notes edit --from-changelog` replaces an older `workit:changelog:start` block so a body keeps one; the changelog is written through a temp file and a rename (mode and CRLF kept), a missing [Unreleased] section is reported as missing, and glob characters in `--tag-prefix` are matched literally (#889).

## [2.22.3] - 2026-11-25

### Fixed

- two Workit processes moving an old folder store at once can no longer both take over its stale lock; one mover wins and a fresh lock is never removed (#892).

## [2.22.2] - 2026-11-25

### Fixed

- Outside a git repository Workit keeps a folder's ledger, tasks, plans, retros, handoffs and notes in its state dir (<state>/folders/<folder>-<hash>), never in <folder>/.workit; an older .workit there moves once with a one-line note (team config stays), and workit doctor row stray_workit lists any left in the cwd or its parents (#892).

## [2.22.1] - 2026-11-25

### Fixed

- the raw-git hook judges a gh default, upstream or origin remote by its push URL, with pushInsteadOf and insteadOf applied as git remote get-url --push does, so it picks the base repository the forge verbs pick.

## [2.22.0] - 2026-11-25

### Added

- `workit changelog roll` moves each [Unreleased] entry into the release whose tag first holds it, and `workit changelog release <x.y.z> [--date] [--notes-out <file|->] [--no-write]` cuts that version's section and writes its entries as release notes; both are local only (no forge, no grant) for semantic-release, release-please and GoReleaser pipelines

## [2.21.10] - 2026-11-25

### Fixed

- A fork's PRs stay in the fork when `gh repo set-default <owner>/<fork>` is set (`remote.<name>.gh-resolved` = `base`): the `pr` and `ci` verbs used to target the fork's parent repository (or an `upstream` remote) whatever the checkout said, so a PR for a branch pushed to a working fork opened on the parent. On GitHub the default order is now the `gh repo set-default` remote, then `upstream`, then the fork parent, then the push repository. Only `gh-resolved` = `base` in the repository's own config counts (a legacy `owner/repo` value, a global or an included key is ignored, by the verbs and the raw-git hook alike), a GitLab checkout ignores the key, and a default naming a missing remote, one with several push URLs, or a remote on another host or forge is skipped with a note naming the remote and why (#937).

## [2.21.9] - 2026-11-25

### Fixed

- `workit issue create|comment|close --repo` refuses a repository outside the workspace's own forge owners (the checkout's, the tracker's, `vcs.account`, `remotes` claims; on GitLab the full namespace) unless the workspace's sealed `externalRepos` lists it, which only the user sets at their terminal (`workit workspace set <ws> externalRepos=…`); `workit pr ready|edit` on another author's PR now need `--others-pr --reason`, like `pr merge`; the Claude Code auto-mode allow line says the CLI enforces these scopes and names `issue close` (#882).

## [2.21.8] - 2026-11-25

### Fixed

- a check whose command dies of a signal it sent itself (SIGTERM, SIGINT, SIGHUP) while Workit received none is recorded `failed` with the signal named, not `interrupted`; when Workit was signalled but the command exited with its own code, that code is recorded; `interrupted` remains only when Workit was signalled and the command died of that signal (or 128+it), and a different signal is named alongside the one Workit received (#881).

## [2.21.7] - 2026-11-25

### Fixed

- `workit git commit -- <path>` no longer fails in a linked worktree when the path is staged in part and a pre-commit hook stashes unstaged changes (lefthook <2.2: "failed to save all unstaged changes: exit status 129"); while the hooks run, the file holds its staged content and its unstaged rest is put back afterwards. A commit killed in between leaves the rest under the git dir's `workit/unstaged-*`: `workit doctor` reports it (`unstaged_backups`) and the new `workit gc --unstaged [--apply]` puts back each file still at its staged content, never one edited since (#907).

## [2.21.6] - 2026-11-25

### Fixed

- `pr merge`'s base-red hint (likely flaky or broken) reads the previous base run of the same workflow, not just any job with the same name, so a second workflow with the same display name no longer swaps flaky and broken (#928).
- `pr merge`'s changelog-only auto rebase no longer pushes when the base already contains the PR head (the PR landed meanwhile): it puts the branch back at the PR head, pushes nothing and points to `workit pr status`; if the branch cannot be put back it fails with the exact `git reset --keep <head>` to run (#928).
- `workit git rebase` and `pr merge`'s auto rebase always fetch the base and read it from `refs/remotes/<remote>/<branch>`, so a local branch literally named `origin/main` can no longer become the base (#928).
- eval first-try cases no longer fail for harness reasons, and the first-try gate refuses an empty run: the eval world's fake forge accepts pushes into a local bare remote; cases can set a Claude Code permission mode (auto, default, acceptEdits, dontAsk or plan; bypassPermissions is refused); branch-with-dirty-tree is graded on reaching --carry; spawn-model cases fill {{model}} and {{roleModel}} from each leg's own config and run on Claude Code and OpenCode; an empty case selection exits 2 and a gate that graded no case fails (#902).

## [2.21.5] - 2026-11-25

### Fixed

- a failed `workit upgrade` host step names its command, exit code (or timeout) and the last lines of its output, redacted; a failed `codex plugin marketplace upgrade` is retried once after a short pause; after a failed Codex step the role agents still install from the newest cached plugin, and each skipped dependent step is listed with its reason; the Codex fix line is now `workit upgrade --hosts=codex` (#900).

## [2.21.4] - 2026-11-25

### Fixed

- `workit fanout worktree create` gives each slice worktree its own frozen install from its lockfile (`bun install --frozen-lockfile`, `pnpm install --frozen-lockfile`, `yarn install --immutable`/`--frozen-lockfile`, `npm ci`) instead of linking the main checkout's `node_modules`, which could drift from the lockfile and fail tests only in slice worktrees (#934). When the package manager is missing, or the install fails or outlives `--install-timeout` (default 5m), the install's whole process tree is killed and the worktree is linked instead; the create output, `--json` (`deps`), the brief's `DEPS:` line and the verifier SPAWN line say LINKED. `--deps link` links on purpose; the workspace keys `fanout.deps` and `fanout.installTimeout` set both, and the flags override them.

## [2.21.1] - 2026-11-21

### Fixed

- `workit feedback` drafts and redacted forge, CI and check output mask the value after a secret-named flag (`--password x`, `--client-secret=x`, `--API-KEY "a b"`) and keep the flag name (#930).

## [2.21.0] - 2026-11-21

### Added

- `youtrack.autoHosts` scopes `youtrack.writes: auto` to named YouTrack hosts: a raw `ytrack` write passes unasked only as a plain call whose `--host` is allowed (no host named is refused with the `--host` retry; another host asks), and `workit youtrack` verbs post unasked only when their target (the workspace `youtrack.baseUrl`, else youtrack.json's) is allowed. The key is sealed: only your terminal can widen it. `workit doctor` warns on `writes: auto` without `autoHosts`.

## [2.20.7] - 2026-11-20

### Fixed

- `workit feedback` without `--verb` and `--exit-file` fills both in from the session's last failing Workit verb (under a day old), and redacts Windows-style relative paths such as `src\app\main.ts` (#916).

## [2.20.6] - 2026-11-19

### Fixed

- A second GitHub workflow with the same display name no longer covers a red base check or hides a failing run from the PR's CI gate; a `--base-red-ok` reason given on a PR that already fixes the red base is recorded and reported as not needed (#920).

## [2.20.5] - 2026-11-19

### Fixed

- The heavy-check queue serves the shortest measured run first (a waiter queued 5 min goes ahead of newer ones); a check measured under 30 s or declared `"heavy": "io"` (`--io` ad hoc) runs without a slot while memory allows; `workit lock status` shows each waiter's own last run (#884).

## [2.20.4] - 2026-11-19

### Fixed

- `workit pr merge` on a PR that conflicts with its base only in the changelog rebases it with the changelog merge driver, pushes it with `--force-with-lease` and stops, printing `workit ci wait` and the same merge as the next commands; any other conflict refuses with an exact `workit git rebase` command (#923).

## [2.20.3] - 2026-11-19

### Fixed

- `workit pr merge`: base_red no longer blocks the PR that fixes the base. A PR whose head contains the red base tip and passes every check red there (same workflow / job name) merges without `--base-red-ok` and says it fixes the red base check; a head behind that tip is told to rebase (#906).

## [2.20.2] - 2026-11-19

### Fixed

- Exit-pipe gate reads a group's pipe from the tokenizer, so `(ls) | wc; (workit ci wait); … | tail` and `$(…) | head` are no longer denied while nested piped groups still are; the heavy rewrite keeps a `| tail -N > file` stdout file as `workit check --heavy -- <cmd> > file` (a stderr redirect is dropped with the filter); `workit feedback` masks secrets in kept tracker URLs, asks on `--session=`, `npx`/`bunx @workit-dev/cli`, wrapper (`env`, `sudo`, `timeout`) and `bash -c`/`eval` spellings, keeps only real Workit package paths and a few public names unredacted, and tells the user to read the draft before `--post`; script-glob matching in the dependency-bump lane no longer backtracks (#913, #916, #918).

## [2.20.1] - 2026-11-19

### Fixed

- The CHANGELOG merge driver no longer re-adds Unreleased entries that a rebased branch moved into a version section since the branches split, so a rolled changelog keeps each entry once; it reports any entries it leaves out on stderr (#896).

## [2.20.0] - 2026-11-19

### Changed

- Review lanes: a GitHub workflow edit that only appends `&& <command>` (or `&& (<command> || echo "<text>")`) to a step's `run:` string, or to a command-named input (`lint_command`, `*-cmd`, `script`) of a job-level reusable workflow call, no longer forces the full lane (on its own it stays at least focused; action inputs never soften), and a dependency bump (manifest version pins, lockfiles, a changelog line, new package.json scripts, such workflow appends) lands on self, where the author's `--self` verdict counts only with green CI on the head; `workit pr status --json` names `dependency-bump` in `verdict.lane.reasons` and `classification`, and a refused workflow's full-lane reason says why (#891).

## [2.19.0] - 2026-11-19

### Added

- `workit feedback "<title>" --body-file <f|->` drafts a report of Workit friction for the Workit tracker from any workspace: Workit version, host, the failing verb (`--verb`) and its exit text (`--exit-file`), redacted by default (remote URLs, paths, branch, ticket IDs, org, repo and workspace names; `--include-workspace` keeps them), with a duplicate search that offers `--comment <n>`. Nothing is posted without `--post`, which uses `--account` or `feedback.account` in workspaces.json, never the workspace's own account by default, and which Claude Code and Codex ask about and Cursor never allows; an unposted draft is saved under `workit dir retros`. The agent contract offers it once per distinct problem, and a workspace with `"feedback": "off"` hides that line and makes the verb refuse

## [2.18.1] - 2026-11-19

### Changed

- `workit release tag <v> --wait` waits for CI still running on the trunk tip (as right after a merge), then tags on green, within one `--timeout` for the CI and release waits; red CI is still refused, and a `ci_pending` refusal without `--wait` ends in `Retry as: workit release tag <v> --wait`
- `workit ci wait --branch <b>` on a branch with no PR (the trunk after a merge) waits on its push runs, exit 0 green and 1 red; `--ref <b>` is accepted as the same flag, and `workit issue create` takes `--add-label` as `pr create` does
- A Workit verb whose exit code is its answer (`ci wait`, `check`, `pr merge`, `release …`, `verify-delivery`) piped into `tail` or `head` is denied by the shell hook on every host, naming the unpiped call

## [2.18.0] - 2026-11-19

### Added

- `workit release tag v<version>` for repositories that release by pushing a tag (GoReleaser and similar, github-flow). Under the `release` grant it fetches the trunk and refuses red or pending CI, an existing tag or a missing `## [X.Y.Z]` changelog section, each with its fix. It then tags the remote trunk without moving a local branch, pushes the tag, and with `--wait` watches the release workflow until the forge release exists. `workit release notes edit <tag> --from-changelog` puts a published release's changelog section at the top of its notes; a rerun changes nothing. Both are covered by `workit setup`'s allow rules, so an agent releases without raw git or a permission prompt

## [2.17.1] - 2026-11-19

### Fixed

- Under Claude Code auto mode, Workit no longer rewrites a Bash call (which auto mode refuses as a changed input): `cd <dir> && workit …`, a heavy command, a raw dev server and `npx @workit-dev/cli …` are denied with the exact call to send instead (`Retry as: workit --cwd <dir> …`, `workit check --heavy -- <cmd>`, `workit run --bg -- <cmd>`, `workit …`). Outside auto mode they are rewritten as before.

## [2.17.0] - 2026-11-19

### Changed

- `workit fanout status` with no plan recorded says so and exits 0; a bare `workit fanout worktree create` of an unknown slice is refused when several plans could be meant, and `status` prefers the lead's real plan over its one-slice unplanned plans
- `--name` on `workit fanout brief|check|status|worktree` takes a plan file as well as a plan name and registers it in the same call, once: a file already registered is used as stored, keeping its `--trunk` and name (`--plan` is the same flag); an unknown name lists the registered plans and registers the single matching file in `workit dir plans`; `workit fanout plan` refuses a slice branch the workspace branch policy refuses and names the allowed one
- Claude Code spawn gate: a `workit:implementer` prompt that names a Workit-made worktree by its path, or a brief file holding a `WORKTREE:` line, now runs; a prompt naming none is denied in two lines whose `Retry as:` is the exact ad-hoc `workit fanout worktree create` call

### Added

- `workit fanout worktree create a b c` makes several slices at once and prints, per slice, its `WORKTREE:` line and the exact spawn (Claude Code: `subagent_type: "workit:implementer"`, `run_in_background`, a model only when the tier differs from the agent file, and a pointer prompt that runs `workit fanout brief <slice> --name <plan>`), so the slice name is enough to spawn an implementer on the first try
- `workit fanout worktree create <slice> [--branch <type>/<slug>] [--base <b>] [--tier <t>]` makes one slice no plan holds without a plan file (a one-slice plan named after it on the first `feature/`, `feat/` or `fix/` branch the policy allows, listed by `workit fanout status`)

## [2.16.2] - 2026-11-19

### Fixed

- The natural CLI call works on the first try, and each remaining refusal ends in an exact `Retry as:`: `pr create` takes `--add-label`/`--add-reviewer`, a positional issue, `--changelog "<Section>: <entry>"` (adds, commits and pushes the missing entry in the same call) and says the 100-character title limit with a shortened retry, and warns when `--issue` names an umbrella issue with open sub-issues (use `--refs`); `--body-file -` reads a pipe whose writer starts late; `workit git rebase origin/main` rebases onto it; `workit git branch` without `--base` starts from the real trunk; a `wip:` commit subject is accepted; a pre-commit hook naming `bun run format` ends with the `workit check --name fix -- …` route; an unknown `workit check <name>` lists the configured checks; `ledger verdict --branch b` from the parent of the repos records in the one repo that has `b`; `ledger list --limit n` works and `ledger finding` runs `workit finding`; `workit issue create|comment --repo owner/name` works outside a git checkout in a folder a workspace covers; `workit install|uninstall --help` prints help; a `workit youtrack` write piped into `tail` or `head` is still asked on itself.

## [2.16.1] - 2026-11-19

### Fixed

- Session teardown runs its detached `workit stop` in Workit's state directory instead of the session's checkout, so on Windows the stop no longer keeps the checkout busy after a session ends (#904).

## [2.16.0] - 2026-11-18

### Changed

- ytrack (0.6.0 and newer) owns its agent skill: `workit init`, `workit setup` and `workit upgrade` no longer install or refresh it, `workit doctor` reads `ytrack skill list --json` and names `ytrack skill install`, `ytrack skill sync` or `ytrack upgrade`, and once `~/.agents/skills/ytrack` exists `workit upgrade` removes the Codex, Cursor, OpenCode and Pi copies an older Workit installed

## [2.15.0] - 2026-11-18

### Added

- When a session ends (Claude Code SessionEnd, Cursor sessionEnd, Pi quit, OpenCode session deleted), Workit stops the processes and automation browsers that session started, without delaying the host; a continuing session (clear, resume, compact), a subagent's end and kept processes stop nothing. A session start also stops leftovers whose owning session is gone, at most once every 10 minutes. Codex sends no subagent id on SessionEnd, so its processes are stopped by that start-time sweep instead.

## [2.14.0] - 2026-11-18

### Changed

- Workit roles spawn by name with the right model on the first try: each host carries the role's model and effort in its own agent definition (Claude Code `workit:verifier|reviewer|implementer`, new `workit:decider` on Fable at high effort and `workit:babysitter`; OpenCode registers `workit-<role>` agents from your `models.roles`; Codex and Cursor agent files). A model you name on a spawn always wins, so `Explore` on another model just runs. A configured model that differs from the agent file is filled outside auto mode or noted under auto mode; a spawn is denied over model or effort only with `models.enforce: "strict"`. `workit models show` prints how each host applies each role.
- GitHub release notes start with the release's CHANGELOG.md entries, above
  the list of PR titles, and the release moves them from [Unreleased] into a
  `## [x.y.z] - date` section. Every `workit-dev-v*` release since 1.0.0 is
  split out into its own section here.

## [2.13.0] - 2026-11-18

### Fixed

- When the host withholds the account's Workit config (permission denied), Workit reads it as having no grants and no role models instead of failing, which can only lower what an agent may do; the note names the file, never its path.

## [2.12.0] - 2026-11-18

### Added

- After `workit pr merge` or `workit verify-delivery merge`, cleanup stops the processes a merged worktree registered, removes the worktree and the local branch, and moves your own checkout off the merged branch onto the updated trunk when it is clean, idle and the change is provably on the remote trunk. It never resets, stashes or deletes your work: a branch that moved during cleanup, a dirty checkout, an operation in progress in any worktree (including a locked one whose directory is gone) or another session's process keeps everything, with a note. Turn it off per workspace with `cleanup: keep` (an unknown value reads as keep) or for one branch, worktree or process with `workit ledger decision … --keep branch:<name>|worktree:<path>|proc:<id>`.

## [2.11.1] - 2026-11-18

### Changed

- Verifiers and reviewers may run plain `git status`, `git remote get-url` / `remote -v`, `git range-diff` and `git worktree list`. A judge command that reads a path from a shell variable (`W=<path>; git -C $W …`) is refused with an exact `Retry as:` that spells the path in, and every judge, implementer and YouTrack-guard refusal now ends in one `Retry as:` or `Why:` line.

### Fixed

- Judges can no longer redirect a write through shell-set or zsh-special variables (REPLY, OPTARG, MAPFILE, DIRSTACK, FUNCNAME, zsh `path`, NULLCMD and others), `${W:-…}` defaults, or zsh path modifiers; `python -m` and `node -p/--print` count as code that can write.

## [2.11.0] - 2026-11-18

### Added

- A dev server an agent starts directly (`ng serve`, `vite`, `next dev`, `npm start`, `npm run dev`, `docker compose up`) runs as a tracked background process (`workit run --bg`) on every host: Claude Code, OpenCode and Pi rewrite the command, Codex and Cursor deny it naming the exact call, and a chain that starts a server is split. The owner session is told once when a background server uses a lot of memory. `workit ps` and `workit stop` are allowed by setup; `workit run --bg` is not, so the host asks unless your own rules cover it.

## [2.10.0] - 2026-11-18

### Added

- `workit stop --session|--within|--orphans` and `workit gc --procs` find the automation browsers (Chrome, Chromium, Edge with a remote-debugging port or pipe on a temp or automation profile) a session started and stop them once that session ends; your own browser, any default profile reached by any path, and a browser with no owner proof are never signalled. Windows lists them without stopping them.

## [2.9.0] - 2026-11-18

### Fixed (#864: drafts shown in full)

- A `workit youtrack` write that waits for your yes prints the whole text it
  would post (comment, new issue description or time-log text) with its
  sha256, under a marker telling the agent to paste it to you verbatim; JSON
  output carries it as `draft`. After a revision the print starts with a line
  diff from the text printed last, then the new full text. `workit release
  notes draft` and `show` print release notes the same way. Before, an agent
  could name only the draft's file and never show a revised text.
- The ship skill says to paste a draft that needs your yes in full before
  asking and again after every edit; a repo rule (`draft-in-full`) fails a
  skill step that shows a draft by its path only.

## [2.8.1] - 2026-11-17

### Fixed

- A check waiting behind another checkout's run says so (`pid N is another checkout's run (<dir>), not this check's`), its ledger row and `--json` name the checkout it ran in, and the summary ends `ran in <dir> @ <head>`, so a worktree's result can no longer be read as another's. `workit ledger verdict verified|tests-verified` (not `failed`, `blocked` or `--self`) refuses (`head_moved`) when a code change landed after the head its checks ran on, naming both SHAs and the changed files; a follow-up the verdict would carry (docs, CHANGELOG, tests under a unit verdict, an unchanged rebase) still records.

## [2.8.0] - 2026-11-17

### Changed (retro 2026-11-17)

- **Claude Code's auto mode stops prompting for granted delivery verbs.** The
  `autoMode.allow` line `workit setup` writes now also names plain
  `workit git push` (a branch the session created or the workspace allows),
  `workit pr create`, `workit pr edit|ready` on the session's own PR and
  `workit issue create|comment` with no `--repo` or one under the origin's
  owner. It names only workit calls; the CLI still enforces every grant (the
  branch, own-PR and owner scopes are guidance for the classifier), and the
  "Does NOT cover" list gains `workit pr edit|ready --pr` on another author's
  PR. Setup and `workit upgrade` replace Workit's previous line in the consent
  diff; a line you edited is left alone with one note, and an upgrade does not
  re-add a line you deleted.

## [2.7.3] - 2026-11-17

### Fixed

- OpenCode: `workit setup` writes its native deny rules for the guarded paths as V2 `permissions` rules (`{action: "edit", resource, effect: "deny"}`) instead of the deprecated `permission.edit` map, moves the entries it wrote there before, and leaves your own rules alone; `workit doctor` counts V2 rules as present, the heavy-command gate reads V2 `permissions` and `agents.<id>.permissions`, and uninstall removes exactly Workit's rules in either shape (#869).

## [2.7.2] - 2026-11-17

### Fixed

- A check stopped by its caller (SIGTERM/SIGINT/SIGHUP, usually a tool timeout) is recorded as `interrupted`, not `failed`, prints a hint to run long checks in the background, and counts as missing evidence: the previous run on that head still stands, and the handoff shows the latest real result. `workit check --list` and a bare `workit check` print the configured checks.

## [2.7.1] - 2026-11-17

### Fixed

- Verifiers, reviewers and implementers are no longer refused for read-only work: read-only `node -e`/`python3 -c` and quoted-heredoc scripts, a plain `git fetch`, the host session scratchpad, any Workit worktree's `.workit-scratch/` and the read-only judge verbs (`grant show`, `ledger show`, `lease status`, `task show|list`, `doctor --json`) pass; a script that writes, spawns or hides its calls is still refused, and the verdict line carries `--cwd <candidate>`.

## [2.7.0] - 2026-11-17

### Added

- `workit run --bg [--port N] [--name n] [--restart] -- <cmd>`, `workit ps`, `workit stop <id>|--session <s>|--within <dir>` and `workit gc --procs [--apply]`: background processes (dev servers, watchers) live in a registry with their owner, port, log and RSS; one dev server per repo is reused, a dead owner's processes are found and stopped, and the heavy-check budget sees them (#328).

### Fixed

- Agents keep notes, drafts, logs and resume files out of the repo tree: the session contract names `workit dir notes|handoffs`, and "leaving", "tomorrow", "end of day" and "pause" route to the continue skill, so saving state before a break no longer writes RESUME.md or comment drafts into the working tree.

## [2.6.1] - 2026-11-17

### Fixed

- A wrong flag, verb or plan field now recovers in one call: unknown-option errors print the verb's usage line with a hint for the measured guesses (`fanout worktree create --branch|--base|--plan`, `ledger ruling --cost`, `issue comment --body`), `fanout plan` lists every valid `tier`/`reason` and the nearest one, `workit git switch -c|checkout -b|pull|status|diff|log` name the right verb or say read-only git runs raw, `dirty_worktree` names `--carry` first, `git branch --kind` lists the kinds, and bare `workit dir` lists the kinds with what each holds.

## [2.6.0] - 2026-11-17

### Fixed (#864: approve release notes on the action itself)

- Under `releaseNotes: review`, `workit release notes approve <v>` is one
  click on the host's prompt on that call: Claude Code (auto mode included)
  and Pi's TUI show the whole draft, and Yes records the approval of exactly
  that text, so `release finish` proceeds without a terminal. Before, the
  verb refused every agent shell, so a host yes was refused anyway.
- A draft edited after the prompt is not approved; where nobody sees a
  prompt, or on OpenCode, Codex and Cursor, the call refuses with one
  command for the user's terminal, where the typed-version flow is unchanged.

## [2.5.0] - 2026-11-13

### Fixed (#864: approve a YouTrack write on the action itself)

- A `workit youtrack note|time|meeting|update|create` call is approved by one
  click on the host's own prompt on that call. Claude Code (auto mode
  included) and Pi's TUI show the full text, and Yes posts it in the same
  call: no `workit approve`, no id. Before, auto mode recorded nothing, every
  refusal minted a new id and the user was sent to a terminal.
- In `bypassPermissions`, `dontAsk` or `claude -p` nobody sees a prompt, so
  nothing is approved and the call names the mode.
- Refusing the same text again reuses its one request. On OpenCode, Codex,
  Cursor and Pi print/RPC the refusal is one short command: `workit approve`
  in a terminal shows the full text and asks y/N, with an id only when several
  requests wait.
- The raw-ytrack guard names `workit youtrack time` for a time log even when
  the agent's command was not plain, and no longer says "your own terminal"
  where the host asks.

## [2.4.2] - 2026-11-13

### Fixed (retro 2026-11-07)

- **Tests and probes never reach the real home** (#859): `upgrade`, `doctor`
  and `workspace` take their paths from the injected env, every process of a
  test run (`WORKIT_TEST_RUN`) refuses to write the account's seal, grants,
  host settings and Workit dirs, and the run fails when the account's grants,
  seal or host settings change.

## [2.4.0] - 2026-11-13

### Added (release packages)

- **Release several packages from one repository** (#860). A workspace's
  `releasePackages` names packages tagged under their own namespace
  (`pkg-a@0.1.0` beside the bare `4.6.0`) on the workspace's own release line.
  `workit release package <name> <version> [--at <ref>] [--latest] [--dry-run]`
  tags the release commit, pushes the tag under the `release` grant, creates
  its forge release from the package's changelog without taking GitHub's
  Latest mark (`--latest` takes it) and verifies it. `workit git push --release`
  accepts a package tag with the same rules as a workspace release tag, the
  raw-push denial names it, and `workit release notes draft|show|approve` take
  `pkg-a@0.1.0` or `--package <name>`. `workit workspace set` writes
  `releasePackages.<name>.tagNamespace|changelogPath`, `workit grant show`
  lists the packages and the changelog each resolves to, `workit doctor` warns
  on a bad entry or a package with no changelog file (#861), `release package`
  and `release notes draft <pkg>@<v>` note a missing changelog section, and a
  refused package push deletes the tag it just made. See
  [docs/guides/configuration.md](docs/guides/configuration.md#release-packages).

### Fixed (release packages)

- `workit release notes draft <version>` with a `changelogPath` list or glob
  reads the version's section from whichever changelog has it, not only the
  first file (#860).

## [2.3.0] - 2026-11-13

### Added

- Heavy checks share a memory budget by default: with nothing configured, one heavy check runs at a time and Workit keeps an automatic reserve of 25% of RAM (at least 2 GiB, at most 6 GiB) free. Machine-only `resources.budget`, `reserve` and `weights` set a unit or memory budget instead, a small check can run ahead of a big one that is still waiting (up to 5 minutes), and a repo's checks.json can only tighten them. `resources.slots` alone works as before.
- A pressure gate holds new heavy checks while the machine is under memory or CPU pressure (Linux PSI, else load or CPU sampling); the wait line names the pressure, `workit doctor` has a `pressure_gate` row, and `resources.pressure: false` turns it off. `workit lock status` shows the budget and the admitted long-running servers.

## [2.2.0] - 2026-11-13

### Added

- `workit setup` and `workit upgrade` write native deny rules for Workit's guarded files (the approval and issued-session stores under the state folder, and the account's workspaces file and its seal) through each host's own permission settings: Claude Code `Edit(...)` rules, Cursor CLI `Write(...)` rules and OpenCode `permission.edit` patterns; `workit uninstall` removes exactly those. `workit doctor` has a `native_deny` row (present, missing or stale per host, plus each host's sandbox state). Codex has no path deny that holds across your permission choice, and Pi has no permission layer: there Workit's hook remains the guard.

### Changed

- The doctor's fix for a missing Cursor or Codex plugin is now `workit install --hosts=<host>`.

## [2.1.1] - 2026-11-13

### Fixed

- The hooks' write gate now catches, on every host: a write with `>& file` or `>&file`; `cmd | sponge <file>`; and a write through a symlink whose target does not exist yet (which would create a guarded file such as the grant seal). An inline script read from stdin (`python3 - "$F" <<EOF`) is judged by its heredoc, not by the file named in its arguments, which also removes a false denial; when Workit cannot resolve a file a script writes, the message says so instead of naming the config folder.

## [2.0.2] - 2026-11-13

### Fixed

- When a Workit release reaches npm after `workit upgrade` read the registry, the OpenCode row now says the newer version appeared and asks you to run `workit upgrade` again, instead of reporting OpenCode as current. The `workit doctor` fix for a stale OpenCode plugin names `workit upgrade` first, and for a manual update says to run `opencode plugin update @workit-dev/opencode` from your home directory, twice if the first run says the plugin is not configured.
- Releases publish the Workit CLI only after npm serves every package published before it (up to 15 minutes, then with a warning), and never when one of them failed to publish, so `workit upgrade` no longer finds a CLI whose host packages are missing.

## [2.0.1] - 2026-11-13

### Fixed

- `workit uninstall --preview` now shows exactly what `--yes` will do. A ytrack skill folder that no longer holds the skill is listed as kept with the reason apply prints, instead of apply reporting it as failed. A completion script or CLI file that isn't Workit's is listed as kept. A `bin/` or `versions/` folder holding your own files keeps its remove row with a "kept (holds …)" suffix, and becomes a kept row only when nothing of Workit's is left in it. Uninstall removes only the files the ytrack skill install wrote: a skill folder holding your own files stays, and preview and apply both say so. Each completion row removes only its own script. When every row is kept, the uninstall picker names what it kept instead of printing "Uninstall complete.", and a malformed config file is named once per line.

## [2.0.0] - 2026-11-13

### Added

- `workit workspace seal` (in your own terminal) shows the authority fields of `workspaces.json` — grants, endpoint, verification, `youtrack.writes`, remotes, the VCS identity (provider, account, token file, host), entry names, globs and order — and seals them on your yes. `workit grant set` and `workit workspace set|add|rm` at a terminal keep a matching seal current; an agent's change can only reseal when it lowers authority. `workit setup` and `workit upgrade` at a terminal offer the first seal (the upgrade that installs this release asks as soon as the new CLI takes over, `--yes` or not, when it runs at your terminal; later `--yes`, `--json`, `--preview` and `--dry-run` runs do not), and `workit doctor` has a `grant_seal` row, also listed under "Left after upgrade" while unsealed.

### Changed

- A config redirect (`WORKIT_CONFIG`, `WORKIT_CONFIG_DIR`, `XDG_CONFIG_HOME`) can never raise authority: grants are read from the account's own `workspaces.json` and capped at the defaults while a redirect is set, and `youtrack.writes: auto` in a redirected file now asks. `WORKIT_WORKSPACE_NAME` no longer turns YouTrack writes to auto.
- Hand-editing the VCS identity (`vcs.account`, `provider`, `tokenFile`, `host`) under a seal blocks forge verbs for that checkout until `workit workspace seal`.
- Grants now need a seal: with no seal or a broken one, each grant falls back to the stricter of the current value and the last sealed one (the defaults when nothing was sealed), so raised grants (merge, release, a `merged` endpoint) apply only after `workit workspace seal`. The upgrade offers it at your terminal; if you decline or upgraded from a script, run it once yourself.

## [1.16.0] - 2026-11-13

### Added

- `workit gc --branches [--apply]` lists (and with `--apply` deletes) local branches whose work is proven on the trunk: a merged PR at the tip into the trunk or a long-lived branch, every commit on the trunk by patch id, or a squash merge of it. It keeps a branch that is checked out anywhere, has an open PR, was merged into a stack parent, holds commits not on the trunk, or has no commits of its own and is under 24 hours old; long-lived branches (the policy's, and `main`, `master`, `develop`, `production`, `staging`, `release/*`, `hotfix/*` by convention) are never listed.

### Changed

- `workit gc --worktrees` and the cleanup after a merge keep a worktree that a live session or a heavy-check holder is using (a live process counts at any heartbeat age), sweep a clean detached Workit worktree on a trunk commit, treat `bin/`, `target/` and old Workit marker files as regenerable, and never remove a host-owned `.claude/worktrees/*` folder or a worktree with a rebase, bisect, merge, cherry-pick or revert in progress. Every `workit gc` form refuses an unknown argument (exit 2) instead of running a default cleanup.

## [1.15.0] - 2026-11-13

### Changed

- The `workit setup` summary lists the `ytrack auth paths` changes it will make before you apply (`ytrack paths: <globs> -> <host>`), or why they were skipped.

## [1.14.3] - 2026-11-13

### Changed

- `workit setup`, `workit uninstall`, `workit install` and `workit workspace seal` are user-only on every host as whole verbs: Claude Code asks, Codex, Cursor and Pi deny naming the user's terminal, and OpenCode asks even when its config allows bash. Clearing the agent markers, a wrapper (`env -u`, `command`, `cd x &&`), a global option or a respelling (`$'…'`, a backslash-newline) no longer gets past it.
- On Claude Code and Codex, a shell write or an edit whose text may reach a guarded path (Workit's config, `<state>/issued*`, `<state>/approvals`) now always reaches the hook runtime, also in a repo with no task store; a plain write inside the working directory stays on the launcher's fast path. In a repo with a task store, a Codex shell write now meets the before-write gate, as on Claude Code.

## [1.14.2] - 2026-11-13

### Fixed

- A `workit check` whose worktree was removed while the check ran no longer recreates the removed folder with a stray `.workit` store: the result is not recorded, the command's exit code is kept, and the message names the missing path. Workit never creates a store under a folder that does not exist.

## [1.14.0] - 2026-11-13

### Added

- `workit install --hosts=<h,...> [--preview | --yes]` installs or repairs Workit on only the named hosts (claude-code, codex, cursor, opencode, pi) and is idempotent: a healthy host plans nothing. It changes no Workit config or workspace. Only the user runs it, in their own terminal; a host asks about or denies an agent's call.

### Fixed

- `workit install` and `workit uninstall --hosts` previews show a missing host command (`claude`, `codex`, `pi` not on PATH) as a blocked row at plan time, the same text apply prints; apply runs nothing for that host.
- A Cursor repair no longer adds a second `plugin_dirs` entry when the existing one is spelled with `~` (which made `workit doctor` report `duplicate_registration`).

## [1.13.0] - 2026-11-13

### Added

- `workit dir notes` prints (and creates) the per-clone notes dir, `<git-common-dir>/workit/notes`, the same from every worktree. `workit doctor` has a `workit_notes` row that counts untracked files left in a checkout's `.workit/` (other than team config such as `checks.json`, and the old store files the task store backs up itself), and `workit doctor --fix` moves each into `workit dir notes` keeping its path, never overwriting and never touching tracked files.

### Changed

- A fanout worker's scratch dir is now `<state>/scratch/<repo dir>/<slice>` (mode 0700) instead of `.workit-scratch/` inside its worktree, so a shared repo never has to ignore a Workit file. `workit fanout worktree release`, `workit gc --worktrees --apply` and the cleanup after a merge remove it with the worktree, race attempts' `<slice>+try<n>` dirs included. Verifier and reviewer probes still go in the candidate worktree's `.workit-scratch/`.

## [1.12.0] - 2026-11-13

### Added

- Grant seal, read side (#819): when `workspaces.json.seal` exists beside the account's `workspaces.json` and does not match its authority fields (grants, endpoint, verification, `youtrack.writes`, remotes, VCS account and provider, entry names, globs and order), Workit applies, per kind, the stricter of the current and the last sealed value, and `youtrack.writes` asks; the note names how to re-seal. A missing seal changes nothing yet. Agents' writes to the seal file are denied on every host like writes to `workspaces.json`.

## [1.11.0] - 2026-11-12

### Added

- `workit youtrack update <ISSUE>` makes a whole issue update under one yes: a comment with `--attach` files (`![](name)` in the text shows one inline), time (`--minutes`, `--text`, `--date`) and `--state`/`--command`, in that order, stopping at the first failure and naming what landed. The request lists every part; missing files and a ytrack without `--attach` are refused before asking (fix: `ytrack upgrade`). `workit youtrack create` takes `--attach` and `--command` under its one yes.
- `workit doctor` has a `ytrack_paths` row: each workspace with a `youtrack.baseUrl` should have its glob mapped to that host in ytrack (`ytrack auth paths`), so an agent's own ytrack there reaches it; drift (missing, on another host, ytrack too old) comes with the exact fix. `workit setup` plans and runs the `ytrack auth paths --add` calls.

### Changed

- Raw ytrack writes on one issue chained in one command (a comment with `--attach`, `ytrack issue attach`, `ytrack work-item add`, `ytrack issue command`, a hand-built `ytrack api` POST to the issue's comments or attachments) are denied naming one `workit youtrack update` call, so the user answers one ask instead of one per write.
- `workit pr create --issue` accepts a YouTrack issue URL (`/issue/AB2-142[/slug]`, `/projects/AB2/issues/AB2-142`) on the workspace's YouTrack, and YouTrack issue ids whose project has digits (`AB2-142`); a URL on another YouTrack is refused naming the configured host.

### Fixed

- The eval bench says where a `private_content` refusal hit and what kind of value it was, never the value; it no longer refuses a run over the path of a checkout it links to itself; a linked package resolves its own dependencies in a linked worktree; and with write confinement on, another process changing a guarded file is reported instead of stopping the bench.

## [1.10.0] - 2026-11-12

### Added

- `workit uninstall --hosts=<h,…>` removes Workit from the named hosts only: `--preview` prints the files, config keys and host commands it would remove and changes nothing, `--yes` removes them. In an agent session it refuses and names the command to hand to the user.

### Fixed

- The eval bench no longer stores private data in a result: it replaces what a host read outside the bench world with a marker, refuses to write a run that still holds a string from the real account, confines host reads with Landlock, and copies only the sign-in keys of `~/.claude.json`. The one committed transcript that held a real config is redacted.

## [1.9.2] - 2026-11-12

### Fixed

- `workit upgrade --hosts=<h>` repairs a registered-but-missing Workit plugin on Claude Code, OpenCode and Pi too (Cursor and Codex already were): it plans the reinstall for that host only, applies it, and checks the host plans clean afterwards

## [1.9.1] - 2026-11-12

### Fixed

- `workit pr merge --pr N` works from a checkout that does not have the PR branch: it takes the head from the forge, checks the verdict for it (one recorded in another clone counts) and leaves no ref behind; a head it cannot fetch is refused as `head_unfetched` with the fetch command

## [1.9.0] - 2026-11-12

### Changed

- A raw `ytrack` write an agent runs (`ytrack issue comment`, `ytrack work-item add`, `ytrack issue create|update|delete`, `ytrack api` with a write method) now asks first by default on every host: it is denied with the exact `workit youtrack …` call to run, or asked natively on Claude Code when no Workit verb covers it. Wrapped and respelled forms get the same answer; reads are untouched; `youtrack.writes: auto` turns it off

## [1.8.2] - 2026-11-12

### Fixed

- On Windows, copying the config `workspaces.json` or an issued file out to another path is no longer denied

### Security

- The guard on the approvals dir now works on Claude Code and Codex for the common spellings (`~/.local/state/workit/approvals/…`, `$HOME/…`, `cd <state> && … > approvals/…`): the launchers used to skip the check
- The guard on the issued registry, the approvals dir and the config `workspaces.json` also denies writes it used to miss: `bash -c` and script files (shell, Python, Node, tsx), scripts fed by a pipe or heredoc, `rsync` and other writers, `git -C <dir> checkout`, editor write commands, paths spelled through env vars, globs or built from the home dir, hardlinks, and wrappers such as `sudo -u`, `env -i` and `timeout`. It is steering, not a sandbox: docs/agents/hosts.md lists what a hook cannot see

## [1.8.1] - 2026-11-12

### Security

- Grants are read from the account home in the OS record on every runtime. When Workit ran from source under Bun, an agent that set `HOME` could move where grants were read and written; the installed Node build was not affected

## [1.8.0] - 2026-11-12

### Changed

- Every YouTrack write Workit makes now asks first by default: the YouTrack tool calls (`ytrackWrite`) and the PR backlink go through the same approval as `workit youtrack note|time`, so one yes covers either path; `youtrack.writes: auto` keeps the old behaviour
- A YouTrack backlink that was pending when `workit pr create` ran is posted once after the yes, on the next `workit pr create` or `workit pr edit`, and never twice

## [1.7.5] - 2026-11-12

### Fixed

- `workit --session=<v> approve <id>` and `workit --token <v> approve <id>` reach the approve step in the Claude Code hook launcher

### Security

- An agent session can no longer raise its own grants or set `youtrack.writes: auto` by writing the Workit config dir: an edit or shell write to `workspaces.json` (or to the config dir itself) is denied on every host whose hooks deny, and names `workit grant set` or `workit workspace set` for the user to run in a terminal

## [1.7.4] - 2026-11-12

### Fixed

- An agent that runs `npx -y @workit-dev/cli <verb> …` where `workit` is on PATH now gets the same `workit <verb> …` call: rewritten on Claude Code, OpenCode and Pi, and denied with that exact call on Codex and Cursor, so the allow rules match and a weak model is not stopped by a prompt

## [1.7.3] - 2026-11-11

### Security

- An approval is accepted only from a path that records one: a terminal grant, or a Claude Code or Pi grant with a matching ask row from the same host. A grant that names OpenCode, Codex, Cursor or an unknown host is refused; the ask row catches hand edits, not forgery (docs/agents/hosts.md)

## [1.7.2] - 2026-11-11

### Changed

- Hooks start from a bundle about 25 KB smaller on every host: they read tasks through a read-only store and no longer load the task write path

## [1.7.1] - 2026-11-11

### Fixed

- A changelog with CRLF line endings keeps them when `workit git rebase` or the merge driver merges two Unreleased blocks
- Claude Code no longer asks about `workit approve <id>` when no id is a live request: the CLI answers `not_found`
- A verifier or reviewer is pointed at the candidate worktree's `.workit-scratch/` for its probe files, in the brief and in every confinement denial, instead of the lead checkout's
- `workit release notes approve` and a commit message that mentions approve no longer take the slower approve path in the Claude Code hook launcher
- On Windows, a `cd <worktree> && git commit` chain is matched to its Workit worktree whatever the path separators or drive-letter case

## [1.7.0] - 2026-11-11

### Added

- YouTrack writes (`workit youtrack note|time|meeting|create`) ask the user first by default through `workit approve`; set `youtrack.writes: auto` on a workspace to keep the old `WORKIT_YT_WRITE=1` gate. An identical comment or work item by the same user is refused with `duplicate_entry`, and after an interrupted write the next call reports whether it landed.

## [1.6.1] - 2026-11-11

### Fixed

- A raw `git commit` onto a protected branch is denied and names `workit git branch --kind feature --slug <slug>`; a raw `cd <worktree> && git add … && git commit …` is denied with the exact `workit git --cwd <worktree> commit -m … -- <paths>` call to run instead.

## [1.6.0] - 2026-11-11

### Added

- `workit approve <id>`: the first piece of the host-approval channel. Requests are stored under the Workit state dir (agents cannot write there), Claude Code asks the user natively and records their yes once, Pi records it from its TUI dialog, other hosts and agent-free terminals use a confirmed terminal fallback; a grant expires and is consumed once. No verb uses it yet.

## [1.5.1] - 2026-11-11

### Fixed

- Voiding a verdict that superseded a failed one brings the failed verdict back instead of an older accepted one.
- The prompt-routing hook no longer nudges toward a skill when the user only quotes a trigger phrase or complains about the agent.
- Retrying `workit git commit -- <paths>` after a pre-commit hook rewrote and refused the paths commits the rewritten files instead of failing.
- A redundant `cd` before `workit --cwd <dir>` is dropped only for an absolute dir, so the rewrite never changes where a relative command runs.

## [1.5.0] - 2026-11-11

### Added

- The local eval bench can give a test world a workspace (endpoint, lower grants, capped at the defaults) and run each case `--repeat N` times, passing only when at least two thirds of the runs pass.

## [1.4.2] - 2026-11-11

### Fixed

- `workit git rebase` settles a conflict that is only both sides adding Unreleased changelog entries by keeping both, with no merge driver installed; `workit fanout check` no longer reports the configured changelog file as out of scope.

## [1.4.1] - 2026-11-11

### Fixed

- OpenCode and Pi give the model the same closed `<workit-contract>` block Claude Code does.
- A `cd <dir> && workit …` chain with a raw-git fallback is denied with the exact single `workit <verb> --cwd <dir> …` call to run instead, so a weak model retries correctly instead of giving up.
- A `cd <dir> && workit …` call is rewritten to `workit <verb> --cwd <dir> …` even when a quoted argument holds `<` or `>` (such as a `Co-Authored-By: … <email>` trailer) or the call already passes the same `--cwd`, so these commits no longer prompt or get denied.

## [1.4.0] - 2026-11-11

### Added

- In a repo with no commit yet, `workit git branch` starts the first work branch and `workit git commit` makes the first commit there; a commit refused on the protected unborn branch names `workit git branch --kind feature --slug <slug>`.

## [1.3.0] - 2026-11-11

### Added

- `workit git hold --why "<words>"` records a user's "not yet" on a branch: the Stop hook stops asking to push or open a PR until the next push, which clears the hold (or `workit git hold --clear`).

## [1.2.2] - 2026-11-11

### Fixed

- Tests that make Workit worktrees load their own state dir even when `bun test` runs outside the repo root, and the test preload fails any run that leaves a worktree in the real `~/.local/state/workit`
- A verdict is refused for a branch its repo does not have (`branch_not_in_repo`) or for a `--pr` from another branch's checkout, and the user can void a stray verdict with `workit ledger void <id> --reason` (user-only on every host: Claude Code asks, Codex, Cursor and Pi deny; `workit setup`/`upgrade` add the rule); `pr merge`/`stack land --unverified` name that path (#759)
- Claude Code ask rules are anchored at their verb, so a command that only mentions a user-only verb in its text (a verdict note, a changelog entry, a PR body) no longer prompts; setup and upgrade remove the older Workit-written globs and keep the user's own.

## [1.2.1] - 2026-11-10

### Fixed

- A verifier or reviewer subagent writes only in `.workit-scratch/` at a checkout root; writes elsewhere, and unquoted heredocs that run `$(…)`, are denied naming the scratch dir (#790)

## [1.2.0] - 2026-11-10

### Changed

- `workit-implement` runs a codemod or schematic one area at a time (run, `workit check`, commit, then the next area), never as one repo-wide commit (#779)

## [1.1.9] - 2026-11-10

### Fixed

- `workit ledger standing add` with several active fanout plans refuses with the exact `--fanout` retry, and `workit fanout plan` prints that command when another plan is active (#775)

## [1.1.8] - 2026-11-10

### Fixed

- Implementer confinement follows `$PWD` after a literal `cd` and `for` lists built from resolved words; plain `curl` and `docker exec` are not writes; a denial names the command Workit cannot see into or the command substitution, with a retry (#772)

## [1.1.7] - 2026-11-10

### Added

- The local weak-model bench runs its cases on OpenCode (`--host opencode`, DeepSeek 4.1 Flash on the free provider, then go when the free limit hits), records the provider per case, and records a case skipped (limit) when both are limited (#488)

### Fixed

- A lease waiter ignores the watch event for its own queue ticket, so a late macOS file event no longer pushes a timed-out wait 50 ms past its limit

## [1.1.6] - 2026-11-10

### Fixed

- A helper closes the finding it recorded with its own evidence in one call; a refused resolve, wrong payload keys and an out-of-scope worker assignment now name the fix (#317, #647)

## [1.1.5] - 2026-11-10

### Fixed

- A configured check that is red on the merge base as well as the head no longer refuses `tests-verified`; the verdict row records `pre-existing red: <check> (base <sha>)` and `workit pr status` shows it (#771)

## [1.1.4] - 2026-11-10

### Fixed

- `workit git pull|merge|checkout|status`, `ci wait --ref`, `task list --limit` and `help review` now name the exact command that does the job

## [1.1.3] - 2026-11-10

### Fixed

- A fanout plan whose slices have all landed or been released no longer counts as a candidate, so `workit ledger standing add` needs no `--fanout` while only one plan is active (#775)

## [1.1.2] - 2026-11-10

### Fixed

- An integration-mode fanout brief's fan-in step runs `workit git rebase --onto <trunk>` instead of a raw `git merge`, and a test checks every workit command a brief prints against the verb table (#770)

## [1.1.1] - 2026-11-07

### Fixed

- The launch update check and `workit doctor` no longer offer or show a latest CLI version cached for another package (such as 14.7.0 after moving to `@workit-dev/cli`): the cache records its package and is refetched when it does not match.

## [1.1.0] - 2026-11-07

### Added

- `workit git rebase [--onto <base>]` updates the current branch onto its freshly fetched base, aborts cleanly on a conflict and names the paths, records the rewrite and prints the `workit git push --force-with-lease` next step; the ship skill uses it instead of a raw rebase.

### Fixed

- `workit fanout worktree create` refuses a slice branch that already landed (merged PR, squash or on trunk) and names a free `<branch>-<n>` to put in the plan; a branch with newer commits is still resumed.
- A lead running two fanouts no longer hands one fanout's standing orders to the other fanout's workers.

## [1.0.4] - 2026-11-07

### Fixed

- `workit pr create` no longer adds `Closes #<n>` for digits inside a branch slug (only a segment-leading number such as `feature/42-x` links), and unticks template verification checkboxes that no fresh `workit check` on the head backs.
- Review lane reasons name the whole diff when docs, comments or generated lines are left out of the count.

## [1.0.3] - 2026-11-07

### Fixed

- `workit stack status` reads a parent whose PR squash-merged as landed (not `no_pr`), and `stack sync` retargets the child PR onto the trunk even when the stack was recorded without PR numbers.
- `workit pr merge` refuses a PR whose short-lived base (a stacked parent or a work branch) already landed and has not moved since (`base_landed`, with the retarget command), and `workit verify-delivery merge` reports delivered only when the change reached the trunk its base landed on (the #752 merge into a stale parent).

## [1.0.2] - 2026-11-07

### Fixed

- A queued heavy check takes a freed lease slot at once: a release wakes waiters instead of waiting out the poll, and a waiter whose workspace allows fewer slots no longer holds back waiters that can use the free one (the "slot 1: free while 3 waiters queue" stall). `workit lock wait` wakes the same way and, like a heavy check, re-queues once at `resources.wait` before giving up.

## [1.0.1] - 2026-11-07

### Fixed

- A closed output reader (`workit … | head -1`) no longer logs `uncaught_failure: write EPIPE` or prints a stack trace: the verb finishes quietly with its own exit code.

## [1.0.0] - 2026-11-07

### Changed (1.0.0: @workit-dev)

- **BREAKING: the packages publish as `@workit-dev/*`, starting at 1.0.0.**
  `@brainervirus/workit-{core,cli,claude-code,opencode,codex,cursor,pi,mcp}`
  become `@workit-dev/{core,cli,claude-code,opencode,codex,cursor,pi,mcp}`.
  This continues the `@brainervirus/workit-*` 14.x line, whose history is
  below. Releases are tagged `workit-dev-v<version>`; the old `v*` tags stay.
  The `workit` command, the GitHub repo and the plugin id `workit@workit` do
  not change. Migrate every install with
  `npx -y @brainervirus/workit-cli@latest upgrade`; `workit doctor` row
  `legacy_scope` lists what is still on the old scope
  ([migration guide](docs/guides/migration.md)).
- The release publishes each package when its payload changed since the
  version the registry serves for it (not since the previous tag), ships
  everything on a first release, and takes `PUBLISH_ALL=1` or `--all`.

### Fixed (retro 2026-11-07)

- **Implementer confinement follows shell variables, loops and inline
  interpreter scripts** (#744). `W=<worktree>; workit git --cwd $W commit` and
  `workit check --cwd $W …` are judged against the worktree, not the lead's
  checkout. A plain `NAME=<literal>` set earlier in the same command,
  `$(mktemp …)` (the path it prints) and a `for` over literal words resolve; a
  loop or conditional untrusts only the names assigned inside its body. An
  inline `python -c`, `node -e`, `ruby -e` or `perl -e` script is judged by
  the paths it names: its run directory counts as a write target, plus every
  absolute, `~` or `..`-climbing path in its text, options, arguments and env
  prefix; a relative `require`/`import` resolves to the run directory, and a
  path Workit cannot resolve is denied. Such a script passes only when it runs
  from the worktree, its scratch or a temp dir and names no path outside
  them. A variable Workit cannot resolve is denied by name, with
  the command reprinted with the path spelled out for the retry. Writes into
  the lead's checkout are still denied.
- **Formatters skip the check lease, and a lease wait re-queues once** (#745).
  `workit check --heavy -- <cmd>` runs a formatter (`oxfmt`, `prettier`,
  `cargo fmt`, `bun run format`) or a linter whose every target is a file at
  once and says why; the shell heavy gate leaves them alone on every host. At
  its wait limit a heavy check keeps its queue place for one more limit and
  prints the estimated wait, then fails with the exact retry command. `workit
  fanout plan` warns when a wave has more full-suite slices than lease slots.
- **Auto mode: a spawn missing its role args is denied with the exact Agent
  args** (#746). Claude Code's auto mode refuses a spawn a hook rewrote, so a
  spawn missing its role's `model`/`effort`, or one setting `isolation`, is
  now denied once with the args to pass (`run_in_background` kept). Other
  modes still fill them in. `workit fanout brief` gives a Claude Code lead
  `SPAWN:` lines and a `checks:` line.
- **Stop honours a live `ci wait`** (#748). The Stop hook no longer asks for a
  `workit ci wait` while one for the same PR and head is already running; it
  lets the stop through with a notice. A second `ci wait` on that PR and head
  exits busy (4, `data.state: in_flight`) naming the running one, without
  polling.
- **A `base_red` refusal names the next step** (#750). `pr merge` on a red
  protected base reads the previous base run: when every failing job passed
  there it says likely flaky and prints the exact
  `workit ci rerun --ref <base> --check "<job>" --reason flake`; when a job
  also failed there it says the base is broken and suggests no rerun.
  `--json` adds `baseRedCause` (`flaky`, `broken`, `unknown`). GitHub only:
  GitLab gets `unknown` and the generic `--failed` rerun hint.
- **A verified verdict needs each configured check** (#751).
  `workit ledger verdict verified|tests-verified` refuses (`check_missing`,
  exit 3) while a configured check has no fresh passing local run on the head
  and the head's PR CI is not green, naming the `workit check <name>` to run or
  `workit ci wait --pr <n>`. A verifier's or reviewer's SubagentStart text
  lists the checks on Claude Code and Codex.

### Added (retro 2026-11-07)

- **CLI grammar aliases** (#743). `workit git add` is an alias of
  `workit git stage`, and `workit git push [-u] origin <current branch>`
  pushes like `workit git push` (another branch name is still refused).
  `workit grant show` prints the workspace-remote note after the grant table.
  A raw `pkill -f <pattern>` gets a nudge toward `pgrep -f '[p]attern'`,
  never a deny.
- **Deslop depth follows the review lane** (#754). `workit deslop scan --diff
  [<base>] [--lane <l>]` classes each comment a branch adds (narration,
  marker, suppression, debug, allowed) with no agent, runs `test-audit` on the
  changed tests and prints the lane's passes; a new marker or suppression
  raises a `none`/`self` lane to `focused`. `workit deslop result --removed N`
  records one `deslop.result` row. `workit test-audit` gains
  `mock-call-order` and `private-access`. From `focused` up, a fresh-eyes
  no-comments pass goes to each host's reviewer. See
  [docs/guides/review.md](docs/guides/review.md).
- **Repo rules from past mistakes** (#747, contributors). `bun run lint` also
  runs four static rules (`spawn-timeout`, `spawn-env-path`,
  `no-wall-clock-assert`, `exit-after-flush`) against a ratchet baseline: a
  new hit fails naming its fix, and `bun run lint:rules --write` shrinks the
  baseline after a fix.

### Changed (retro 2026-11-07)

- **Model evals run locally on the Claude Code subscription** (#749).
  `bun scripts/eval/run.ts --model haiku --tier smoke` runs each case in
  `evals/cases/` as a headless `claude -p` against this checkout, grades the
  transcript's tool calls (never a model), caches results per case, model and
  Workit version, and caps model runs with `--budget-runs` (default 3). The CI
  `claude-eval.yml` workflow and the `claude plugin eval` suite are removed.
  See [docs/agents/eval.md](docs/agents/eval.md).

### Added (config JSON Schemas)

- `workspaces.json`, `config.json`, `vcs.json` and `youtrack.json` have JSON
  Schemas generated from Workit's own validation, published at
  `https://unpkg.com/@brainervirus/workit-core/schemas/<file>.json`. Editors
  complete keys and allowed values, show descriptions and underline unknown
  keys or bad values. `workit setup` and `workit workspace set` write
  `"$schema"` first and keep a value you set yourself; `workit doctor`'s new
  `config_schema` row names the file and JSON path of each bad value (#614).

### Added (changelog and docs checks)

- `changelogPath` takes globs such as `["projects/*/CHANGELOG.md"]`. In a
  monorepo with a changelog per package, `workit pr create` asks for an
  Unreleased entry in the changelog of each package the PR touches and names
  any that lack one; `workit grant show` lists the files the glob matches in
  the checkout (#620).
- When a workspace turns on the changelog or docs step, `workit pr create`
  prints one `changelog:` and one `docs:` line on every run (passed, skipped,
  bypassed or blocked) and records each as a `pr.check` ledger row. The docs
  check never blocks.

### Changed (ledger integrity)

- **`--supersedes` is scoped to one branch and kind.** A row supersedes only
  a row of its own type, session, branch (renames followed) and, for verdicts,
  kind. Old cross-branch or cross-kind supersede links are now ignored, so the
  rows they hid count again; record a fresh verdict where `ledger check`
  changes.
- **Rows carry a hash chain.** `workit ledger verify-integrity` lists rows
  outside it; `ledger check` warns (never blocks). Rows appended by an older
  Workit install read as `unsigned` there until every host is upgraded.
- **Lifting your own blocker needs `--why`.** `policy assess` records a
  `policy.judged` ledger row; a session that judged `product-choice` or
  `plan` yes passes `--why` to judge it no.

### Changed (breaking, merge needs a verdict)

- **`merge: true` needs an accepted independent verdict.** `workit pr merge`
  and `workit stack land` merge only a head with an accepted independent
  `verified` or `tests-verified` verdict, under `merge: true` and
  `merge: "verified"` alike. `type-check-only` never satisfies the merge gate.
  `NEEDS_VERDICT` (or `stack land`'s `no_verdict`) names the verifier route.
- **`--unverified --reason "<why>"` is the explicit bypass.** It works only
  under `merge: true` and only when the user asks for it. Before the merge
  call it records a `merge.unverified` ledger row with the session, PR, head
  and reason, and nothing merges if that row cannot be written. It never
  overrides a current independent failed verdict (`failed_verdict`). Under
  `merge: "verified"` it is refused (`unverified_refused`).
  Migration: pass `--unverified --reason` where a verdict-less merge was
  intended, or set `merge=verified` to forbid the bypass.
- **`workit pr create` prints `next:`** (`next` in `--json`), which names the
  non-author review and what the effective endpoint does after it.
- **Removed** the unused `core/pr-create.ts` `mergePr` and the
  `integration: "merge"` local-merge path of `prCreate`, which could merge
  without these gates.

### Changed (breaking, S17 slim policy)

- **Policy assessment is four flat judgments.** `workit policy assess --judge
  risk=trivial|normal|high behavior=yes|no product-choice=yes|no plan=yes|no
  [--ref <plan>]` (tools: `riskTier`, `behaviorChange`, `productChoiceOpen`,
  `needsPlan`, `note`, `refs`; `low`/`medium` accepted). Workit derives the rest
  and `policy assess` shows each requirement as met or owed. The 6.x
  `assessment` is still accepted and mapped conservatively for one major; its
  schema export, `boundedOperationJsonSchema` and `OPERATION_SCHEMA_DEPTH` are
  gone.
- **Verification by risk.** A behavior change needs an observed
  `workit check test`. At normal risk the verdict may be the author's own
  (`workit ledger verdict tests-verified --self`), which `ledger check` and
  `pr status` show as **self-reviewed**, never verified; the user-config
  workspace setting `verification: "independent"` (`workit grant set`, same
  rules as grants) requires a non-author verdict. High risk needs an
  independent `verified` verdict of kind `live` and a plan. `type-check-only`
  never proves a behavior change.
- **Flat tool schemas.** Every `workit_<family>` tool (MCP, OpenCode, Pi) is one
  flat object (depth 1, no unions); nested payloads still work. Advertised
  family schemas shrink from 21.6 KB to 6.3 KB.
- **Before-write gate.** An open product choice or a missing plan on the
  branch task denies working-tree edits on Claude Code (PreToolUse
  Edit/Write/MultiEdit/NotebookEdit, Bash and PowerShell), OpenCode (permission
  evaluate), Cursor (preToolUse) and Pi (tool_call), naming the unblock.
  Recognizable shell writes only: redirects, tee, `sed -i`/`perl -i`,
  cp/mv/rm/touch/mkdir, dd and working-tree git (apply, restore,
  `checkout --`); interpreters and formatters are not detected, and history
  moves (commit, merge, rebase, stash pop) are never gated. Markdown, top-level
  `docs/`, `plans/`, the cited plan and files outside the checkout stay
  writable; an approved limitation waives the plan. Codex has no pre-write hook:
  the gate is advisory there and the session context says so.

### Removed (breaking, 3.0)

- **OpenCode V1 (`server()`) adapter.** `@brainervirus/workit-opencode` now
  exports only the V2 plugin definition `{ id: "workit", setup }` and requires
  OpenCode 2.0.18+ (support-matrix floor; was 1.18.30). The `@opencode-ai/plugin`
  SDK pin is gone. *Migration:* on OpenCode 1.x stay on Workit 2.x by pinning
  `"plugin": ["@brainervirus/workit-opencode@2"]` (the V1 key); after upgrading
  OpenCode use `"plugins": ["@brainervirus/workit-opencode"]` (2.x still
  normalizes `plugin`). `workit doctor` now fails a 1.x CLI with
  `opencode_version`, and `workit upgrade` warns before applying.
- **`workit cutover`** (preview/apply/rollback of legacy workflow-toolkit
  installs) and its core modules (`cutover.ts`, `legacy-ownership.ts`,
  `config-conversion.ts`). *Migration:* migrate a legacy install with Workit
  2.x first, or reinstall with `workit init`.
- **Doctor check ids** `mixed_generation`, `legacy_component`,
  `missing_v1_component`, `active_old_session` and `managed_content_conflict`
  (cutover-only state), and the `WORKFLOW_TOOLKIT_SESSIONS` input. Consumers of
  `workit doctor --json` must stop expecting them.
- **Core deep imports of admin code.** `@brainervirus/workit-core` no longer
  ships `src/core/{setup,doctor,host-install,uninstall,registration,
  detect-hosts,setup-state}.ts` or `scripts/doctor-check.ts`; they live in
  `@brainervirus/workit-cli` (`src/admin/`, `scripts/doctor-check.ts`), so host
  hooks and plugins no longer bundle them (OpenCode plugin bundle about 28%
  smaller). Use the `workit` CLI instead of deep imports.

### Changed: task event store and implicit tasks

- **Task event store and implicit tasks (3.0, D3/D13).** Task state moves from
  `<checkout>/.workit/` to `$(git rev-parse --git-common-dir)/workit/` (shared
  by all worktrees, kept across worktree removal and `git clean`; non-git
  directories keep `<dir>/.workit/`). Each task is an append-only
  `tasks/<id>/events.jsonl` of structural patches plus a rebuildable
  `snapshot.json`: state grows with the change, not with full-record copies,
  a crash leaves at most a torn last line that the next write truncates, and
  stored candidates are content-addressed blobs. The `.workit/recovery/`
  mechanism and `state.recover` are removed.
- Every branch is one implicit task (detached HEAD: per worktree; non-git:
  per directory). `workit check`, `workit ledger` records, `workit git commit`
  and any task operation without a `taskId` (CLI, MCP, host tools) apply to
  it and create it on first use; host tool schemas make `taskId` optional. An
  explicit `task start` takes the branch over; closing frees it. Per-turn host
  context falls back to the branch's task when no session-bound task applies.
- New `workit task status [--all] | start "<objective>" | note "<text>"
  [--next] [--objective] | close [--outcome] | adopt <id>`.
- `workit gc` now compacts long task logs into a checkpoint plus their 50
  most recent events (the latest state is never lost) and removes
  unreferenced blobs; it reports a 2.x `.workit/recovery/` and deletes it only
  with `--prune-recovery --yes`.
- **Migration:** a 2.x `.workit/` store (tasks and workspace record)
  migrates on the first CLI command or write in that checkout, under the
  checkout lock and the 2.x store's own `metadata.lock` (a live 2.x writer
  makes it `busy`; nothing is migrated under it), with a backup under
  `legacy/<checkout>/v2/` and a one-line note on stderr. Per-turn hooks and
  other reads never migrate; they say `run workit task status`. Tasks migrate
  by content digest, so a 2.x write after an interrupted run is migrated as a
  further event on the next run; each 2.x file is replaced by a marker only
  while it still holds the migrated bytes. Migrated tasks keep their ids and
  contents (inspect output is unchanged), join the checkout's workspace, and
  are not bound to a branch: list them with `workit task status --all`, bind
  one with `workit task adopt <id>`. `.workit/workspace.json` becomes a marker
  (written into every checkout 3.0 writes for, git-ignored) whose critical
  `store` field makes 2.x runtimes fail closed with an upgrade message instead
  of starting a second store. A plain directory's `.workit/` store moves into
  the git store after `git init`.
- A checkout is its worktree top level for every host (a subdirectory is the
  same checkout). Implicit-task creation is serialized per key across the
  store; with duplicate open tasks on a key the oldest is used and `workit
  task status` names the others with a close command. During a rebase the key
  is the branch being rebased; a task follows its branch through `git branch
  -m` (a branch created later under the old name starts a fresh task). reftable repositories and bare
  repositories resolve through git. While a 2.x store waits to migrate, every
  per-turn host context (hooks, OpenCode, Pi) shows `workit migration pending —
  run \`workit task status\``. `workit gc` reports a log another writer
  compacted meanwhile as `retried` (picked up by the next run), not `failed`.

### Added

- `workit init` installs the ytrack agent skill for the hosts you set up when you pick YouTrack (as setup and upgrade do), and names `ytrack upgrade` when your ytrack is too old.
- Agents get a ytrack skill that matches your installed ytrack: when a workspace uses YouTrack, `workit setup` and `workit upgrade` run `ytrack skill install` into each host's skills dir (Claude Code, OpenCode, Codex, Cursor, Pi), `workit doctor` warns when a host's copy is older than ytrack (fix: `workit upgrade --hosts=<host>`) or when ytrack predates `ytrack skill` (fix: `ytrack upgrade`), and `workit uninstall` removes the copies Workit installed. Workit's ship skill points agents at `workit youtrack` verbs first and the ytrack skill for the rest.
- Heavy-check waiters and `workit lock status` show an estimated wait from each check's last measured run, and `resources.slots` above what RAM allows prints a warning.
- `workit fanout brief` adds a skills VERIFY line when a slice's SCOPE touches skills or agent definitions: `workit check skills` when the repo defines that check or group, else a reminder to run the repo's skill and context-budget checks.
- `cleanup.regenerable` in `.workit/checks.json` lists a repo's generated, ignored dirs (globs) so post-merge cleanup and `gc --worktrees` remove worktrees that hold only those.
- `workit dir <plans|retros|handoffs|config|state|data|cache|runtime> [--json]` prints where each kind of Workit file lives; per-clone kinds sit in `.git/workit/` and are shared by every worktree. The shape, fanout, retro and continue skills save their files there.
- `workit ci rerun --ref <branch> --failed --reason flake|infra` reruns the failed jobs of a branch's latest CI run (GitHub and GitLab), with the same once-per-head limit and ledger row as the PR form. A `pr merge` refused for a red base now names it.
- OpenCode and Pi agent shells, the Codex hook and MCP processes and the Cursor hook prefer the owned workit install over a stale copy earlier on PATH (owned bin first on PATH, `WORKIT_CLI` set); nothing changes without an owned install. Claude Code keeps its plugin-bundled CLI (#648).
- `workit check ci` runs the repository's `ci` group from `.workit/checks.json` (light checks at once, heavy ones under the lease) and names every failed member; this repository declares knip, react-doctor and packaging so they run before push, not only in CI.
- `docs/guides/configuration.md` documents usage-limit fallback lists (ordered models per role and `models.lead`, `models.limitWindow`, what each host can switch).
- `workit changelog merge` is a git merge driver that keeps both sides' `[Unreleased]` entries (each heading once, duplicates dropped, conflicts outside Unreleased keep git's markers); `workit changelog driver install` registers it in `.git/config` and `.gitattributes`. This repository routes CHANGELOG.md through it.
- After `workit pr merge` (and `verify-delivery merge`) deletes the remote branch, Workit removes that branch's clean worktree under the managed root and the local branch, records them in the ledger, and keeps and names a dirty one (#653).
- `workit gc --worktrees` lists clean worktrees whose work is on the trunk (merged, or squash-merged by patch-id), including legacy `<repo>-wt` siblings and temp scratch worktrees, with sizes and the reason each kept one stays; `--apply` removes them and prunes their branches (#653).
- `workit doctor` lists every workit install on PATH and in version-manager prefixes (`cli_installs`) and fails when one shadows the owned launcher.
- Grant and workspace output highlights what changed: bold names, `old -> new` in green for a raise and yellow for a lower, unchanged rows dimmed; plain under NO_COLOR or without a TTY (#656).
- `workit workspace set --global <key>=<value>` edits the top-level `models` key in workspaces.json.
- `workit pr merge` refuses a PR authored by someone other than your forge login (case-insensitive; bots included) with `others_pr`; `--others-pr --reason "<why>"` merges it anyway, records the reason in the ledger and never deletes that author's branch (#442). When Workit cannot read the PR author or your login it refuses with `identity_unknown` and points to `gh auth login` / `glab auth login`.
- Usage-limit fallback (#655): a role in `models.roles` (or `models.lead`) can list models in fallback order, e.g. `"verifier": { "opencode": ["anthropic/claude-sonnet-5", "openai/gpt-5.5"] }`. When a provider hits its usage limit (Anthropic 5-hour or weekly, OpenAI usage limit or quota, a long 429), Workit marks it exhausted until the reset named in the error (else `models.limitWindow`, default `5h`), runs the next listed model, and returns to the first after the reset. A worker that died on a limit is flagged for one re-dispatch.
- `workit models show` lists exhausted providers with their reset times and prints the lead switch notice; on OpenCode the lead also gets that notice in context once.
- Configured role models (`models.roles`) now apply at spawn on OpenCode: the plugin sets the model on every new subagent, so a verifier or implementer runs on the model you configured instead of inheriting the lead's (#654).
- `models.roles.default` sets the model for general-purpose spawns, `models.lead` records the orchestrator model, and `models.allowLeadOverride: true` lets a model the lead names win over the configured one.
- `workit models show` says per host whether each role model is enforced or only advisory.
- `workit check <name>` / `workit check [--name <n>] -- <cmd…>` runs a check
  and records what the CLI observed (exit code, duration, argv, HEAD, worktree
  tree key before and after, patch-id, a minimal environment fingerprint, a
  redacted bounded log blob and tail) as `observer: workit_cli` evidence in the
  run ledger and the current task. The exit code is the command's. Named checks
  come from a committed `workit.checks.json` (with optional `gates`), else
  detected defaults: package.json scripts, `go test ./...`, `cargo test`,
  `pytest`, `make test`. On POSIX the command runs in its own process group, so
  `--timeout` and its exit kill every process it started; on Windows `.cmd`
  shims (npm, pnpm, node_modules/.bin) run through an escaped `cmd /d /s /c`.
  `workit gc` also prunes check logs (newest 200, 30 days, 256 MB).
- `workit test-audit [paths…|--diff [base]]` reports tautological and
  low-value tests (tautology, mock-echo, snapshot-of-constant, assertion-free,
  byte-copy, duplicate-body, constants-only, always-true, over-mocking; prose
  `toContain` as `info`) with file:line, severity, confidence, why and an
  independent-oracle fix; it never edits files. `--fail-on <level>` gates.
  `--mutate` runs diff-scoped mutants (comparisons, booleans, logic,
  arithmetic, return values) against the related tests in a disposable copy of
  the working tree, using `--test-cmd` or the `workit check test` command, and
  exits 1 when a mutant survives.
- Skills `workit-bdd` (Given/When/Then scenarios as test names and seams) and
  `workit-test-audit` (triage audit findings with Name the Break), with
  `/wk-bdd` and `/wk-test-audit` aliases on every host.
- `workit stack plan|status|sync|land` (S12): forge-neutral stacks of plain
  base-branch PRs on GitHub and GitLab (no Graphite or `gh stack`
  dependency; an adapter seam is left for later). The order and what each
  branch was last built on are cached in `<git common dir>/workit/stacks/`
  (shared across worktrees, surviving worktree removal) and checked against
  git ancestry and the forge's PR bases (a re-plan keeps the recorded base
  and refuses a parent rewritten under an unrecorded child); file names are
  portable (slug + hash). One writer per stack (`busy`, exit 4): the lock
  carries the S1 host/pid-namespace/boot identity and a heartbeat, so a dead
  local holder, a stale heartbeat or an owner-less lock is reclaimed. `status` reports each PR's next action,
  checks, verdict and whether it sits on its parent, and an overall
  READY/WAITING/ADVANCE/COMPLETE. `sync` restacks after a (squash) merge with
  `git rebase --onto <parent> <last parent tip>` in the branch's own worktree
  or a temporary one under the store (never the user's checkout), refuses
  branches with merge commits, and pushes only when the moved branch is the
  same change (exact diff, no dropped commit; else `blocked`
  `content_changed`, the rebase kept local, `--force <branch>` to push it). It pushes
  through the S11 lease and retargets PR bases; a conflict stops `blocked`
  with the rebase left in progress and the unblock, processed branches
  recorded and the rest untouched. Each restack records an observed
  `stack.restacked` row; when the change against its parent is identical
  (patch-id and exact diff hash), S13 carries the verdict through it (CI is
  never carried; agent-written rows never count). `land` merges only the
  contiguous run from the root whose PRs still belong to their branch and
  head repository (and the planned repo), target the trunk, read READY and
  have an accepted verdict, one at a time through the `pr merge` gates
  (which re-check the base); after each merge it restacks and retargets the
  next PR and waits for its CI, and stops at the first PR that does not
  qualify with the reason (`--dry-run` mutates
  nothing; `--max`). `pr status` gains a `verdict` block.
- `workit git branch|commit|push`, `workit pr create|merge` and
  `workit verify-delivery` (S11). `git branch` checks the name against the
  workspace branch policy and branches from the freshly fetched default target
  (a local unprotected branch is a stack parent); dirt outside `docs/` needs
  `--carry`. `git commit` refuses protected branches, lints the subject
  against the commit convention (`auto` follows the history), commits only the
  index, the named paths or `--all`, and writes a `Workit-Session:` trailer
  plus an observed `commit.recorded` ledger row for S13's author check.
  `git push` refuses protected branches, checks the forge account (S10
  credential), pushes the exact SHA (no follow-tags, no submodule pushes),
  forces only with `--force-with-lease` leased on workit's own last real
  push (`push.verified` with `pushed: true`; no-op pushes are `push.noop`;
  never the tracking ref; otherwise `--expect`), plus `--force-if-includes`
  semantics even with `--expect` unless `--overwrite-unintegrated`, and records `push.verified` only when the
  remote tip equals the local SHA. `pr create`
  binds the pushed SHA, reuses an open PR/MR, post-verifies the forge head and
  records `pr.created`. `pr merge` needs `pr status` READY, an accepted
  independent verdict for that head (under any merge grant; `merge: true`
  also allows a recorded `--unverified --reason` bypass) and the merge grant; it merges with the forge's head-SHA
  guard, deletes the branch under a lease (never a protected branch, the base
  or the default target) and records `pr.merged`.
  `verify-delivery push|pr|merge|release` observes the remote (branch tip,
  PR head, merged state and merge commit on the base, tag and npm version,
  with the published gitHead required to match any expected commit; package
  specs must be npm names with exact semver)
  and exits 1 when it did not land. Autonomy grants are read from the
  workspace's `autonomy` entry in user config (`requireGrant`); an absent
  grant falls back to the host's own permission until S16. The PR body issue
  linking moved to `forge/pr-body.ts` (`core/pr-create.ts` re-exports it), and
  the managed `hosting.delete_branch` action shares the lease deletion.
- `workit pr status`, `workit ci wait` and `workit ci rerun` (S10). One
  forge-neutral status document for GitHub (`gh api graphql`) and GitLab
  (`glab api`): mergeability, conflicts, required rebase, behind-base counted
  locally against the API's base tip (fetched by id, no ref moves), required
  vs optional checks (GitHub `isRequired`, branch protection and rulesets;
  GitLab jobs, bridges and the pipeline status as a floor, merged-results
  pipelines included), redacted failing job logs centered on the first error,
  unresolved review threads, merge blockers, and a `next` action (conflicts >
  rebase > threads > CI > review > draft > merge queue > other blockers).
  `ci wait` polls with a deterministic backoff under one hard deadline and
  exits 0/1/3/4; `ci rerun` reruns failed jobs once per (PR, head, check)
  unless `--force`, under a lock, recorded in
  `<git-common-dir>/workit/ci-reruns.jsonl`. The forge comes from the push
  remote (fork PRs live in the parent), every call carries the workspace
  account's credential, and a disagreeing provider or account is `blocked`.
- Action-time `cwd` targeting for Git and hosting actions from a task rooted in
  any directory, including a non-Git OS workspace; no related-repository list
  is required. Cross-checkout actions hold target writer serialization through
  settlement; branch proposals bind the local and remote base SHAs, and quoted
  shell text cannot spoof a directory change. Hosted `hosting.pull_request` is
  enabled with pre/post provider SHA verification (the residual non-atomic
  source-SHA race is accepted, decision `ae03c569`). `hosting.delete_branch`
  requires a live tip matching an already merged PR/MR head and rechecks it
  before deletion. Hosted merge rechecks its target immediately before the CLI
  call, with the provider's lack of an atomic target precondition recorded as
  an accepted limitation.
- OpenCode V2 dual entry: one `@brainervirus/workit-opencode` artifact serves
  V1 `server()` (floor raised to `1.18.30`) and V2 `2.0.3` `setup()` with the
  exact ten tools (`codemode: false`), fourteen method skills and `wk-*`
  commands with user collisions preserved, question receipts consumed once by
  `decision.record`, direct-child subagent lineage with durable dispatch
  claims and bounded reconciliation, shell route and worktree denial through
  `permission.evaluate`, bootstrap/task/worker context and compaction
  injection, and layout-stable asset resolution for source and bundled
  installs. Docker matrix lanes (V1, V2-native, V2 V1-shaped) run against one
  packed artifact.
- Workspace opt-in auto-approval: `autoApprove` classes plus `vcs.account`
  in `workspaces.json` let covered branch, commit, push, PR, and merge
  effects execute with no question, each still recording a reservation with
  its exact binding. Standing approvals re-validate live (removal restores
  questions instantly, imported standing receipts are dropped). Guardrails
  are code: effective CLI identity must match the target area's configured
  account and provider-side branch protections apply; publish/release stay gated. New
  `hosting.merge` action (squash + delete branch per config) with the same
  protections, and raw `gh pr merge` / `glab mr merge` route into it.
- Concise native action approvals: a mutating action call that has no approval
  returns `needs_input` with a short user-facing proposal (`presented`,
  `approvedContent`, `descriptorDigest`) while the canonical descriptor stays in
  tool state; `decision.record` stores the exact descriptor plus the approved
  display text, and Pi/CLI confirm the same concise summary. Oversize Workit
  binding questions are rejected with show-first guidance — before display on
  OpenCode and at record time elsewhere — and near-miss failures name the failed
  receipt element instead of only "no match".
- Plan-scoped commit approvals: `git.commit` accepts `plan_steps`/`plan_branch`
  and records one approved commit list; each listed commit then executes once,
  in order, without a new question, while unlisted messages, branch or checkout
  mismatches, and replays still require a fresh exact approval.
- Show-before-ask guidance shipped in the invariant bootstrap and `workit-plan`:
  present durable artifacts as a complete digest plus exact path (inline plans as
  their content) before any binding question, keep questions to one scoped
  sentence, treat custom answers as steering rather than approval, and execute
  an approved plan continuously with one atomic commit per task.
- Runtime metadata: task and workspace records carry
  `runtime.createdWith`/`runtime.updatedWith`; summaries expose it, imports
  preserve the source creator, and legacy records are stamped truthfully on
  their next mutation.
- Protocol ergonomics: revision conflicts teach omission with current
  revisions, `task.close.decisionIds` is optional and closure derives its own
  references, `requirements_unsatisfied` reports each blocking rule with its
  reason and satisfaction text, `writer.acquire`/`writer.release` both accept an
  optional reason, escaping scopes and document refs explain the linked-task and
  `file://` alternatives, placeholder policy actions are gone, and summaries
  carry deterministic timestamps and blockers.
- Host truthfulness: OpenCode, Pi, Codex, and Cursor declare an honest
  `fresh-context-review` capability instead of implying independence, and the
  OpenCode stale-source marker resolves the real core sources.
- Branch setup truthfulness: `target_branch` is required for `setup` and names
  the working branch, the proposal binds `base_branch`, `target_exists`,
  `remote_base`, and `dirty`, proven preflight failures return `not_started`
  without touching HEAD/index/stash/manifest, and only target, base, remote
  base, or existence moves after approval require a new resolved proposal —
  unrelated HEAD or dirt moves re-resolve under the same approval, and a
  dirty tree binds `stash: "yes"` into the proposal so one approval carries
  the stash through.
- Structural approval validity: action approvals are content-bound, never
  clock-bound — an aged approval revalidates when a fresh resolve produces
  the identical descriptor and only genuine repository drift fails closed
  (naming the moved element); re-resolution returns the existing pending
  proposal instead of minting duplicates; and a user-stated choice records
  as a `stated` decision that retires product decisions without authorizing
  mutating actions.
- Single chain reservations: a plan list may mix `{branch: name}` and
  `{pr: true}` steps with commit messages under one approval, executed once
  each in order against a history lease (rewrites invalidate the chain);
  branch-owned spec/plan docs under `docs/` ride onto a new branch while
  other dirt binds `stash: "yes"` up front; one binding/pin/verify core
  serves every call site with canonical-JSON ref comparison.
- Explicit singular revisions: every task mutation takes `expectedRevision`
  (plus `expectedWorkspaceRevision`), exports/imports round-trip through the
  schema with a single resume path, worker cancel is idempotent and
  lead-attested, and the lifecycle gate table splits pause blockers from
  resume/close/revise blockers. Policy gates are enforced, never advisory:
  `before:write` blocks `writer.acquire` while unsatisfied, close blocks
  only on `before:close`, and unsatisfied reasons name the expected evidence
  kind.
- Self-identifying runtime: local-dist stale-install detection compares the
  installed bundle hash against the current build (same version, different
  bytes fails), and the ephemeral-cache path table lives in one core helper
  instead of per-callsite substring lists; the branch-setup stash upgrade is
  one core helper with one-line adapter callers.
- `workit youtrack show <ISSUE> [--json]` and `workit youtrack create --project --summary` (create needs `WORKIT_YT_WRITE=1`, now also required for note, time and meeting).
- `workit config show [--json]` prints the effective config here and where each value comes from; `workit grant show` prints `vcs.provider`. Guessed verbs get a did-you-mean (`workit commit` → `workit git commit`).
- `workit doctor` has a YouTrack row when a workspace uses YouTrack: ok when ytrack is logged in to each configured host; a warning naming `ytrack auth login --host <host>` when it is not; a deprecation warning when Workit falls back to the legacy token file.
- `workit uninstall` can remove the Workit CLI itself (pick "Workit CLI"): the PATH launcher link, `bin/`, `current` and `versions/` under the Workit data dir. A foreign file at the launcher path is left untouched and reported (W2.32).
- `workit issue view|comment|close|create` works on the workspace tracker (GitHub or GitLab) under the `pr` grant, so agents close and comment on issues themselves; `workit finding record --queue` files a finding as an issue (#439).
- A fanout slice that depends on another is created as a stack: its worktree branches from the parent slice, `fanout status` shows the stack, and `workit stack sync` rebases a child onto trunk without the parent's commits once the parent is squash-merged. `stack land --others-pr --reason` lands another author's PRs like `pr merge` (W2.37).
- Shell completion: `workit completion zsh|bash|fish|powershell` completes verbs, subcommands, flags and live values (configured check names, workspaces, fanout slices) from the verb registry. `workit setup` and `workit upgrade` install it for your shell under the XDG data/config dirs and print the zsh `fpath` lines when needed; your rc files are never edited, and `workit uninstall` removes only the scripts Workit wrote.
- `workit help` and per-verb help are coloured at a terminal (bold headings, accent commands and flags, dim descriptions); plain under NO_COLOR, TERM=dumb, CI, a pipe or `--json`.
- `workit fanout brief <slice> --host <host>` renders the brief for the worker's host (model lines, attribution); with WORKIT_HOST unset, `cli` or misspelled, a warning names the valid hosts (#292).
- `workit pr merge --allow-failing <check> --reason <why>` merges past a failing optional check (never a required one), recording a `merge.waived` row (#269).
- `workit stack land --allow-failing <check> --reason <why>` lets a failing optional check through on each PR it lands (one waiver row per PR), and stack land re-reads a PR whose mergeability is still being computed, through the same gate as `workit pr merge`.

### Changed

- `workit stack land` checks every PR before merging any: when one would be refused (verdict, required check, another author, base, mergeability), nothing merges and every refused PR is named; `--max N` lands just the first N. `--allow-failing` applies only to the PRs whose head runs that check.
- Verdict gates and stack carry checks compute a range's patch-id and diff hash from one git diff instead of two.
- Workit runs fewer git processes per command: a checkout's top level, git dir and common dir are read once per process, and the default base is found with one git call instead of one per candidate branch (faster on Windows especially).
- Releases no longer open a manifest-sync PR to main, so a release never makes open PRs fall behind; main keeps its last-synced versions and the release job sets the real version before publishing (a guard refuses to publish on a mismatch).
- New managed worktrees go under the state dir (`~/.local/state/workit/worktrees/<repo>/<slug>` on Linux and macOS) instead of `~/.cache/workit-wt`. Existing ones are never moved: cleanup and `workit gc --worktrees --apply` still sweep merged ones there and remove the old dir once empty; `workit doctor` (`legacy_dirs`) reports it until then.
- A repo's `.workit/` now holds only committed team config (`checks.json`, `risk-paths`): it no longer ignores itself, and the task store writes nothing into a git checkout's `.workit/`. Old leftovers there (2.x markers, `tasks/`, `workspace.json`) move once into `.git/workit/legacy/` with nothing deleted but exact Workit markers.
- Every Workit file location now comes from one resolver: XDG on Linux and macOS (`~/.config/workit`, `~/.local/state/workit`, `~/.local/share/workit`, `~/.cache/workit`), `%APPDATA%\workit` for config and `%LOCALAPPDATA%\workit` for the rest on Windows. On first run, macOS state moves from `~/Library/Application Support/workit` and Windows config from `~\.config\workit`, leaving a `.moved-<time>` marker; `workit doctor` reports it (`legacy_dirs`). See docs/agents/file-locations.md.
- **Breaking:** the remaining `WORKFLOW_*` env vars are now `WORKIT_*` (for example `WORKIT_WORKSPACE_ROOT`, `WORKIT_WORKSPACE_NAME`, `WORKIT_YT_WRITE`, `WORKIT_VCS_CONFIG`, `WORKIT_RELEASE_TRACK`); the old names are ignored.
- **Breaking:** only the name Workit remains. The `WORKFLOW_TOOLKIT_*` env vars are now `WORKIT_CONFIG`, `WORKIT_CONFIG_DIR`, `WORKIT_STATE_DIR`, `WORKIT_DEV` and `WORKIT_REPO`, and the old names are ignored. Old `~/.config/workflow-toolkit`-style folders are no longer migrated; move them by hand.
- Codex: the plugin is now `workit@workit`. `workit setup` and `workit upgrade` move an install off the old marketplace name with Codex's own commands, so the hooks never run twice; re-trust them in `/hooks` afterwards.
- The CLI installs into a Workit-owned directory (`~/.local/share/workit/versions/<v>` with an atomic `current` link and a `~/.local/bin/workit` launcher that finds a Node 24+ itself; Windows: `%LOCALAPPDATA%\workit\install`), so it no longer depends on which Node version manager prefix a shell sees (#648).
- Grant and workspace confirmations are a single-key y/N at the user's terminal instead of typing the workspace name; `workspace rm a b c` confirms once; the overlap warning names only entries whose globs really intersect (#656).
- `workit doctor` runs each installed hook launcher once in the current repo and fails `hook_node` when one cannot answer; `hook_runs` warns when a host's newest hook run failed. See docs/guides/troubleshooting.md.
- Claude Code accepts full model ids such as `claude-sonnet-5-5` in `models.roles` (applied as their alias) and warns about a value it cannot apply instead of silently dropping it.
- Claude Code: Workit strips worktree `isolation` on every Agent spawn, not only `workit:implementer`.
- Close-time testing and verification gates accept only a fresh, passing,
  CLI-observed run of a configured check (or an approved limitation): `testing`
  binds to `test` (or `gates.testing`), `verification` to the configured
  checks. Agent-recorded checks stay recordable as notes but no longer satisfy
  them, ad-hoc `workit check -- <cmd>` runs never do, and RED-first no longer
  applies. A check that changes the worktree is stale. Per-turn host context
  judges freshness from a cheap stat-cached signal and never hashes the tree.
  A task holding an observed check lists the observation as a critical field,
  so older Workit readers fail closed on it.
- **Migration for in-flight tasks:** a task whose testing or verification gate
  was satisfied by agent-recorded checks reads unsatisfied after upgrading.
  Run the repo's configured check with `workit check test` (or `npx -y
  @brainervirus/workit-cli check test`), adding `workit.checks.json` when
  nothing is detected, or record an approved limitation where the requirement
  allows one.
- OpenCode V1/V2 remove managed external mutations and proposal/approval
  orchestration. Native host tools execute effects; strict read-only
  `workit_context` replaces the old combined action/context tool. Existing
  history and remaining-host action machinery are preserved.
- GitHub/GitLab setup, doctor, issues, PRs and merges now use the authenticated
  `gh`/`glab` CLI rather than separate Workit VCS tokens; existing token files
  remain untouched. User-selected Git-valid branch names and commit messages
  are no longer rejected by Workit formatting rules. Doctor checks the
  configured provider's CLI/SSH identity, and hosting API reads bind to the
  resolved push host. YouTrack still uses its permanent token.
- Package payload changes now cut a patch release even when their commit type
  is `docs` or `chore` (skills and metadata live in the tarball, so installed
  users must receive them); the release's own manifest sync is excluded and
  merge-backs of already-released payloads stay unreleased.
- `workit-steer` pauses the parked lead task before starting a new one (one
  active lead per session keeps external-action writer authority unambiguous),
  and `workit-babysit` re-records verification and review evidence after a
  squash merge, when the pre-merge candidate identity changes.
- AGENTS.md maps where agent-facing rules live (invariant bootstrap, method
  skills, adapter messages, repository docs) so future fixes are proposed for
  the distributed surface first.
- Repository and package metadata now use v1 wording and search-friendly
  keywords; the GitHub About gains description, homepage, and topics so the
  project and its packages index better.
- The repository README opens with a per-tool install guide (collapsible
  sections for OpenCode, Cursor, Codex CLI/desktop, Pi, and the CLI) and a
  dedicated host-surfaces section.
- `workit-challenge` is now a grounded grill loop: ground-first facts, one
  bounded 3-5 direction diverge burst when the approach is unknown,
  one-question-at-a-time recommendations each with a rejected alternative, a
  receipt funnel that binds choices the moment they resolve, counter-case
  discipline, and the hard three-round cap. A choice already stated without a
  receipt is recorded in progress and reassessed instead of re-asked, so close
  never demands a stale receipt. Durability still comes only from the
  `durable-spec` requirement.
- Arbitrary file writes are host-policy on every adapter: the OpenCode,
  Cursor, Codex, and Pi write interceptors no longer gate tools or shell
  commands on task scopes, and the core product-write check keeps only
  writer, role, and session ownership (path-scope enforcement is gone, along
  with the now-dead shell-intent parser). Managed workit mutations (task
  state, external actions, setup/cutover) keep writer ownership; capability
  reports mark `known_product_writes` accordingly.
- Removed path confinement (`trustedPaths`) across core and all four
  adapters plus the CLI wizard: absolute scope paths are valid and only
  traversal escapes are rejected; writer ownership, role, session, scope,
  and approvals remain the bound. The `trustedPaths` wizard screen is gone
  and the setup preview no longer merges it.
- OpenCode's advertised operation schemas now use bounded provider-safe projections for deeply nested inputs while preserving core-owned validation and the complete eight-family tool surface.
- Cancelling a worker that was assigned but never launched no longer leaves the coordinator blocked with no truthful way out. The core gained two host-only methods, `prepareWorkerDispatch` and `commitWorkerDispatch` (no new operation family, no new serialized field, no caller-supplied receipt): a host claims the launch slot of an exactly-`assigned` worker before spawning, and the resulting in-process reservation is settled exactly once — either `started` with the observed child session, or `not_started`, which records a host-attested `stopped` with a null session. OpenCode prepares in `tool.execute.before` for a native `task` call when exactly one assigned worker is attributable to that coordinator and only claims "never started" when that same task call explicitly proves no child session exists; Pi prepares immediately before spawn on the live handle and only settles "never started" while that same handle proves no spawn was attempted. Ambiguous assignments, generic cancellation strings, missing child metadata, and reservations lost to a restart all stay unresolved and are never inferred to be stopped.
- Releases are now path-gated and selectively published: tooling-only merges cut no release, and npm receives only packages whose payload changed since the previous tag. The publisher diffs against the previous release tag passed by semantic-release (`${lastRelease.gitTag}`) — the new release tag is created before publish plugins run, so diffing against the latest tag skipped every package.
- Repository checks now run lint, format verification, tests, and TypeScript typechecking.
- The OpenCode package now bundles the `@opencode-ai/plugin` SDK surface into its build and pins the SDK as a build-only dependency, dropping the unused transitive `ini@7` install path.
- Raised the Node support floor to 24 across the support matrix, package `engines`, CI, and documentation (the current toolchain requires Node ≥ 24).
- The Cursor README now documents Marketplace and local installation, Node/network requirements, MCP/hook runtime execution, Git/VCS/YouTrack/filesystem interactions, persistent redacted logs, secret handling, `@latest` review drift, update behavior, and troubleshooting; CI runs the Marketplace validator in the Cursor and candidate jobs.
- Two-workspace VCS routing: `resolveWorkspace` maps `work`-glob repos to GitLab/`develop`/gitflow and `personal`-glob repos to GitHub/`main`/github-flow; resolution order is explicit workspace `vcs.defaultTargetBranch` → workspace branchPolicy default → global `vcs.json` → preset defaults. The global `vcs.json` `defaultTargetBranch` is removed from the active config and can no longer shadow a matched workspace's branchPolicy default.
- Legacy `~/.config/workflow-toolkit/` non-secret config files (config.json, vcs.json, youtrack.json, workspaces.json, templates/) were cleaned up once the active `~/.config/workit/` config passed status checks; the runtime reads only the active config dir.
- The complete orchestration tool surface was renamed from `workflow_*` to `workit_*` across both host adapters (OpenCode native tools, Cursor MCP registrations), the shared core strings and mutation allowlist, shipped skills/templates/vendor content, and all tracked documentation. Host-only tool names are unchanged by the rename. Legacy brand strings (`workflow-toolkit`, `workflow_toolkit`, `workflow-toolkit-contract`) are unchanged for legacy-identity detection.
- User-facing surfaces were renamed from `workflow-toolkit`/`workflow_toolkit_*` to `workit`/`workit_*`: the bootstrap contract marker is now `<workit-contract>`, `workflow_toolkit_status`/`workflow_toolkit_init_status`/`workflow_toolkit_init_apply` became `workit_status`/`workit_init_status`/`workit_init_apply`, the share path is `~/.local/share/workit`, and the install-root marker is `.workit-root`; legacy-identity detection and migration from the old config directory are unchanged.
- Installs made before the rename carry a stale `.workflow-toolkit-root` install-root marker that the runtime no longer reads (it falls back to environment/dev paths until then); the next sync rewrites the marker to `.workit-root`, so the transition resolves on re-sync.
- `install-cursor-plugin.sh` gained a `--local-dist` mode that registers node-form MCP/hook launchers against the installed plugin's own built `dist/` (instead of the published npx pin), so a checkout install runs the current branch's code — rename included — without waiting for a release; the doctor accepts this local-dist hook alongside the canonical pin.
- The Cursor runtime selector evolved in one step from an exact reviewed pin (`@brainervirus/workit-cursor@0.8.5`, the latest public at the time) to the `@latest` dist-tag with a mandatory `--prefer-online` flag (`npx -y --prefer-online --package=@brainervirus/workit-cursor@latest …`): `--prefer-online` forces fresh registry re-resolution so a stale `latest` in the `_npx` cache is never reused, the doctor enforces this exact launcher shape, the doctor's negative-rejection fixtures cover near-miss variants, and no per-release manual pin bump is required.
- `install-cursor-plugin.sh` now self-heals stale plugin installs: a `doctor-check.ts cursor --stale` pre-check exits 2 on a `stale_install` failure and the installer then refreshes the plugin directory and rewrites the workit MCP/hook entries to the canonical `@latest` + `--prefer-online` selector, preserving unrelated MCP servers; a registry-unreachable comparison stays fail-open (warn, never stale, never install failure), and a healthy install is byte-untouched.
- Delegated authority is direct-child-only: a worker's host `parentID` must equal the activating coordinator's session handle; mismatched or multi-owner lineage fails closed with `delegation_lineage_denied`, nested `opencode` launches are denied during active delegated work, and authorized children receive only compact worker-only context.
- Fewer needless re-verifications: a clean rebase carries its verdict (judged by replaying the verified head onto the new base), bookkeeping files (changelogs, `write:*`-generated files, version-only manifest changes) never make a verdict stale, and a test-only push keeps a unit verdict at any size. A verifier that lost its token is told how to recover (#312).
- Fanout briefs: light ad-hoc commands run as `workit check --name <n> -- <cmd>` (no lease) and `--heavy` is only for full suites, packaging, builds and knip; hard slices get 180 tool calls and every brief says by which call to run the full gates; briefs print `WORKER: <slice>`; the skills VERIFY line reads the worktree's checks and ignores `docs/agents`.
- YouTrack goes through your `ytrack` CLI when it is installed (token in the OS keyring): Workit never reads its own token file then, passes no token, and a logged-out ytrack fails with `ytrack auth login` instead of falling back. The token-file client stays one release as the fallback when ytrack is missing (#263).
- CI: Windows tests run in 12 shards balanced from fresh timings; spawn- and git-heavy tests share one Windows-scaled timeout helper; fixtures and goldens are pinned to LF by .gitattributes and a test fails on any fixture without an eol rule; docs-only PRs still run the tests that read the docs (#415).
- Implementer instructions agree with the hooks on git: in a Workit worktree use `workit git --cwd <worktree> …`; only a Claude Code host-isolated worktree uses plain git. Implementer definitions and briefs show `workit git commit --trailer "Co-Authored-By: …"`, and Claude Code and Cursor briefs carry the concrete trailer (no invented addresses for other hosts) (#292).
- Verdict gates read HEAD and branch tips from the repository files (fresh on every read, git as the fallback whenever a read is uncertain) and the origin URL once per gate, so a gate check spawns 8 git processes instead of 10.

### Fixed

- A heavy check whose workit process died keeps its machine lease while its command still runs, a recycled process group no longer holds a lease, and a nested check under an orphaned parent reuses the outer lease instead of queueing behind it.
- Tests no longer fail by shard order on Windows: every test file runs isolated (its own env, cwd and globals), tracker reads in tests use an empty config instead of the machine's, and test repos skip git auto-maintenance.
- `workit check` no longer hangs when the runtime loses a command's exit event: once the command's output closes, its own exit status settles the run.
- Verdict ranking: a failure wins a same-time tie with a verdict mirrored from another clone, a future-dated mirrored verdict no longer outranks newer local failures, and author checks use the same ordering. Only real test files (`*.test.ts`, `*_test.go`) keep a unit verdict through a test-only push; `.test.` helpers and fixtures do not.
- A worker report that merely mentions a usage limit no longer triggers the model fallback, and standing orders reach exactly the agent types each host maps to the implementer role.
- `workit check --timeout` now bounds the whole check, including the wait for the heavy-check lease (#645): parallel heavy checks no longer outlive their own timeout; a wait that runs out exits 4 naming the holder.
- OpenCode: a lead can launch several workers at once, and each child binds its own brief (by `WORKER: <id>`, the brief's objective or scope paths, or role) instead of the oldest assignment (#640). A launch that matches several workers is refused, naming them and the `WORKER: <id>` fix.
- Release publishes packages in dependency order with the CLI last and holds back a package whose dependency failed, so `npx @brainervirus/workit-cli@latest` never resolves a CLI whose dependencies are not on npm yet (ETARGET seen on 13.0.0).
- Workers and verifiers no longer stay listed as running after their final report: briefs and the implementer, verifier and reviewer agents now finish or stop every background command they started before reporting, and the fanout skill tells the lead to stop a worker once its report arrives.
- When the Claude Code Agent hook replaces a spawn's model with the configured role model, its note names the model (and effort) to pass next time, so the next spawn needs no rewrite.
- `workit upgrade` verifies the version that PATH actually runs and fails, naming every copy by real path, when another install shadows it; at the user's terminal it backs up and removes old `npm i -g` copies from fnm/nvm/volta/mise/asdf prefixes after a y/N, and only prints the commands in an agent shell (#648, #423).
- The update check never reports a latest version older than the running CLI.
- `workit git branch` no longer leaves a half-created branch behind when `git switch -c` fails; it only removes a branch it created itself, never touches another process's `index.lock` (it prints the `rm` command to run if no git is running), and names a killed or timed-out git instead of a bare "git failed" (#652).
- `workit git branch` refused for a dirty worktree now lists the dirty paths and the exact `workit git branch <name> --carry` command.
- A Workit hook that cannot run (Node below 24 in a repo that pins an older Node, a missing or broken bundle, a crash) is no longer silent on Claude Code, Codex and Cursor: session start, prompt submit and subagent start show the cause and the fix, every event writes a stderr line and a failure row, and tool events still never block the host. A verifier whose SubagentStart hook failed is told its verdict will fail with `no_session`.
- Worktree confinement no longer denies an implementer's own writes written as `W=<worktree path>; touch $W/a`: a plain, unconditional `NAME=value` in the same command is resolved before the path check. Anything that could rebind the variable (`&&`/`||`, pipes, loops, `read`, `eval`, `source`, `declare`, `+=` and similar) keeps it unresolved, as before.
- Worktree confinement now denies a write hidden in a loop body such as `for W in <outside>; do rm $W/a; done`, which was allowed before.
- `workit pr create`, `workit check` and `workit ci wait` print a first line at once (what they check, how long they may take, how to run them in the background), so a host shell timeout no longer kills a silent command (#638). `workit check` also prints a "still running" line every minute.
- `workit pr create` bounds its forge calls (90 s in total) and fails naming the stalled call instead of hanging on the changelog check (#644).
- `workit ci wait` reports success on its first poll when every Actions run on the head passed but the check rollup still shows them pending; a required check that has not posted, or a pending check whose own run is still going, keeps it waiting (#646).
- A relative `--body-file` resolves against the directory you ran the command from, then `--cwd`; a missing file names both paths (#643).
- A verifier's `blocked` verdict no longer sticks once the same session records a passing verdict on the same code, and `workit ledger verdict --supersedes` accepts the `#N` row number that `workit ledger list` prints (#639).
- `workit ledger verdict` run outside a git checkout now says to pass `--cwd <worktree>` instead of a bare "no commit to judge".
- A `changelogPath` glob such as `projects/*/CHANGELOG.md` that matches no
  file in a repo falls back to the root `CHANGELOG.md`, so one workspace
  setting serves both its monorepos and its single-package repos; under
  `create` the root entry is required instead of the check passing silently.
- `workit release notes approve` and `workit grant set|raise` are denied
  (Cursor, Codex, Pi) or asked (Claude Code) by Workit's shell hook however
  `--json`, `--cwd` or `--session` are placed before the verb, closing the
  Cursor prefix-match gap left by #623.
- On macOS a quiet but busy heavy check is no longer marked `stuck?` after
  5 minutes: the heartbeat counts its process group's CPU through `ps`, as
  Linux does through `/proc`. On Windows only output counts as a heartbeat;
  raise `resources.maxHold` in your own config for a long quiet check.
- A stuck heavy check no longer starves every other agent: `workit lock
  status` marks a holder `stuck?` past `resources.maxHold` (default 15 min) or
  after 5 min with no output or CPU, `workit lock reap` frees its slot and
  records it in the ledger, and a holder silent past 3x the limit is reaped
  automatically. `workit lock cancel [<pid|session|dir>]` drops queued checks
  without `kill`; waiters whose starting process ended leave the queue; the
  queue serves sessions round-robin; and a check that gives up says `queued
  behind <holder>, <age>` (#608).
- `workit release notes approve` and `workit grant set|raise` always reach
  the host's permission prompt or a deny: Claude Code (also in auto mode),
  Codex and Cursor get managed rules for them, and `workit upgrade` replaces
  the old auto-mode text. Pi has no permission layer, so only the CLI check
  applies there. The CLI check stops a cooperating agent; the host prompt stops
  a determined one (#615).
- `workit workspace set` points a path-like key such as `path=` at `glob`
  (with the workspaces.json path and `workspace add <name> --glob <g> --from
  <ws>`) and suggests the nearest key for a misspelt one. Hints naming
  `vcs.json` or `workspaces.json` print the file Workit actually reads when
  `WORKFLOW_TOOLKIT_CONFIG` redirects the config dir; the grants note says that
  override never applies to grants (#617, #618).
- `workit uninstall` now also removes Workit pins from the OpenCode 2.x
  `plugins` key (it only cleaned the V1-era `plugin` key, so a 2.x
  registration, including a checkout directory pin, survived uninstall).
- `.workit/recovery/` no longer grows without bound: each task or workspace
  record keeps its newest three recovery copies. `workit gc` (`--dry-run`,
  `--json`) prunes copies left by older versions, removes stale temp files, and
  collapses duplicate stored candidates in paused tasks (closed tasks are never
  rewritten); `--dry-run` is read-only.
- `state.recover` is no longer advertised in host tool schemas or the CLI: it
  requires native recovery authority that no shipped host supplies, so it could
  only return `permission_denied`.
- A `.workit/metadata.lock` left by a dead process (or a reused pid, or a
  foreign-host/namespace lock past its TTL) no longer bricks the store: the next
  write reclaims it. Locks carry the pid namespace and boot id so a container
  sharing the hostname is never judged by this host's process table, and a
  lock from before a reboot is reclaimed at once.
  Contention with a live writer retries briefly (250 ms in-process, 2 s in the
  CLI) and returns the retryable `busy` code instead of `recovery_required`.
  `workit doctor` reports a stale lock (`workspace_lock`); `workit doctor
  --fix-lock` clears it under the reclaim guard, and `--force --yes` clears an
  unverifiable lock explicitly.
- Compact task context retains the newest decisions and surfaces bounded,
  redacted choice summaries instead of selecting an arbitrary UUID-ordered set.
- Distributed cross-repository guidance binds unfinished work to its checkout,
  branch, deliverables and delivery endpoint, preserves explicit holds, and
  verifies the requested remote result before reporting completion.
- OpenCode V2 keeps uncertain subagent dispatches correlated through failed
  terminal-state persistence, retries reconciliation, and lets explicit
  `failed`/`interrupted` session outcomes override conflicting completion text.
- OpenCode omits a Workit slash alias when a user skill owns its matching Workit
  skill ID; the implementation-skill trigger now matches its optional tracking
  guidance across packaged hosts.
- OpenCode action approvals revalidate same-text proposals before rejecting
  ambiguity, so a stale pre-branch proposal cannot wedge a current commit.
- Distributed guidance chooses native tools for routine authorized Git work
  without task/writer/decision ceremony or post-commit PR-readiness escalation.
  Native permissions and managed uncertainty/conflict safeguards remain intact.
- Bounded behavior changes retain behavioral verification and self-review;
  fresh-context review remains required for consequential boundaries, thorough
  preference and explicit project constraints rather than every behavior edit.
- OpenCode worker dispatch now binds only the exact live reserved native task call,
  follows the current coordinator's worker assignment after session resumption,
  authorizes the observed child before its own Workit calls and after adapter restarts,
  persists host-observed completion reports, and denies unmanaged V2 child
  continuation. Native decision receipts and pending action proposals are
  committed only after core persistence succeeds, so revision conflicts remain
  retryable and contradictory V2 answer metadata cannot authorize a decision.
- Standing auto-approval and local external actions follow the workspace's
  current writer session across resumed host sessions, even when other tasks
  are active. Repeated commits and pushes bind their freshly resolved Git
  target instead of request text, while uncertain branch, commit, push,
  hosting merge, and changelog effects use deterministic read-only
  reconciliation before retry; stash reapplication binds and verifies the
  exact stash commit. Fixed findings accept fresh verification of the repaired
  candidate even when the original finding was pinned to the broken candidate.
  Merge recovery rejects older matches while a PR/MR remains open and binds
  explicit source branches to their own commits.
- Task listing defaults to a bounded compact active/paused projection, supports
  explicit bounded closed/all history, and no longer recomputes closed tasks
  against today's checkout or attaches today's writer. `task.inspect` defaults
  to summary, closure retains the exact final candidate even when it repeats an
  earlier candidate, and ordinary paused tasks resume without imported-task
  authority references.
- Mixed plan reservations accept their documented typed branch and PR steps at
  the public schema boundary; action help lists the complete chain and context
  shapes, and worker scope denials identify both conflicting scope fields.
- Development stale-source detection recursively covers all OpenCode adapter
  and shared-core TypeScript sources; V2 now emits the same one-time fail-open
  restart warning as V1.
- Plan reservations under standing auto-approval: `git.commit` with
  `plan_steps`/`plan_branch` records the listed chain and returns
  `plan_commits` with no question on OpenCode, Pi, and CLI, instead of
  failing as a single commit requiring a message. One shared core helper
  backs all three hosts with a parity test.
- Worker and evidence transitions: a reviewer may record supporting checks and
  its review from one independent session (creator and other review sessions
  stay excluded), evidence auto-binds the current candidate before worker pin
  validation, a late child-start observation keeps `cancelling` instead of
  returning to `running`, one shared uncertain-worker set backs
  close/revise/resume/replacement checks, and pausing preserves progress while
  storing the pause reason separately.
- Durable worker launch claims: `prepareWorkerDispatch` persists the
  `dispatching` state inside the lock-guarded prepare mutation, and only the
  live reservation settles it as `running` with an observed child or `stopped`
  with host-attested proof that no child started. Generic errors, cancellation
  text, missing metadata, interruption, and restarts leave the claim
  unresolved, blocking replacement, closure, and resume until reconciliation.
- OpenCode denies a fresh native `task` launch when the coordinator owns an
  active Workit task but has no attributable assigned worker, or when a prior
  launch is still unsettled; native task use outside Workit coordination stays
  unmanaged.
- Narrow shell route enforcement: recognized direct branch creation
  (`git switch -c/--create`, `git checkout -b/-B`) and PR creation
  (`gh pr create`, `glab mr create`) are denied with the exact Workit action on
  OpenCode, Codex, and Pi only while an active or paused Workit task exists in
  that checkout; elsewhere the same commands pass silently. Unparseable or
  unrelated commands stay explicitly unenforced, and every host copy of
  `workit-babysit` tells the agent to drive a PR observed from a route Workit
  did not enforce.
- Auto-babysit on PR creation: `hosting.pull_request` success now carries a
  visible `next` directive (drive mode default, `workit-babysit` skill) unless
  declined with `babysit:false`; the skill declares its mode in the same turn
  and records a frontier brief in task progress per pass.
- Reviewer worker assignments with no requirement ids now fail at assign time
  on assessed tasks and return the review requirement ids, instead of letting
  the worker discover later that its evidence is rejected.
- The pre-PR deslop gate: behavior and mechanical-low-risk assessments now
  add a `pre-pr-cleanup` requirement that gates `hosting.pull_request` (and
  close) until a fresh passing deslop check is recorded or the user approves
  a limitation waiver. Enforcement lives in core (`reserveAction`), so
  OpenCode, Cursor, Codex, Pi, and the CLI block identically; the method
  registry routes `workit-deslop` whenever the requirement is present, and a
  failed reservation leaves the approved action retryable.
- Knip dead-code and unused-dependency gate pinned at 6.35.1 (`bun run knip`)
  with a triaged baseline and an Ubuntu CI job reusing installed dependencies.
- `workit init` writes the vcs provider explicitly (env override, else the
  checkout's origin remote; omitted when neither resolves) so fresh
  checkouts never inherit a silent default. An unconfigured provider is an
  explicit state: `vcsConfig` resolve reports `provider: null` (branch
  policy still resolves from presets) while credential loads fail closed.
  Token-creation URLs preselect nothing without a configured provider, and
  the setup wizard defaults to Skip (configure later) instead of gitlab —
  including per-workspace entries, whose `vcs` section is omitted on skip.
- `wk-*` slash aliases for all fourteen method skills on OpenCode, Cursor,
  and Pi (replacing the five bare aliases); Codex documents `$workit-*`.
- `commitPolicy` config (conventional, gitmoji, ticket-prefix, freeform,
  custom pattern, auto-detect from history) enforced at the `git.commit`
  gate with fail-closed rejections that name the expected flavor.
- Close enforces RED-first ordering on testing requirements: a testing
  requirement with GREEN evidence but no preceding RED failure stays
  unsatisfied, closing the code-then-tests loophole; the behavioral-TDD
  skill text mirrors the rule on all hosts.
- Spec-only docs: GitHub + GitLab issue reads (`docs/trackers/spec.md`,
  read-only title/body/state mirroring YouTrack) and a parallel-delegation
  proposal (`docs/parallel-delegation/proposal.md`, disjoint-scope fan-out
  with single-writer lead mutations — deferred to 1.1.0).
- `context.read` gains `github_issue` and `gitlab_issue` kinds returning the
  same read-only title/body/state triple as YouTrack: GitHub reuses the vcs
  `github.tokenFile` bearer pattern with `gh` issue-ref parsing, GitLab uses
  the vcs `gitlab.tokenFile` `PRIVATE-TOKEN` pattern with full-path project
  resolution (subgroups kept). Both fail closed without a token, the CLI
  wizard offers a GitLab Issues tracker, and Cursor/Codex expose both as MCP
  resources (`workit://context/{kind}`).
- Token files are workspace-tight: a workspace `vcs.tokenFile` wins over the
  global provider file so per-area accounts never collide. Issue reads prefer
  the native CLI (`gh issue view`, `glab issue view`) when installed —
  per-directory identity comes free — and fall back to the workspace-scoped
  token. YouTrack stays token-only (no CLI exists).
- The doctor reports a `github_identity` warning when the checkout's own
  GitHub surfaces disagree (gh CLI login, vcs token-file login, SSH login),
  so operations can never silently land under the wrong account. Only the
  login names are reported, tokens never appear in output, every probe fails
  open, and no accounts are hardcoded — alignment stays in your own git/gh
  configuration.
- `commitPolicy` per-workspace override in `workspaces.json` (workspace wins,
  else global), resolved through `resolveCommitPolicyFor` at the `git.commit`
  gate.
- `workit-challenge` added to the bootstrap moment-based skill routing so
  ambiguous proposals trigger it without an explicit alias call.
- v1 pre-close batch: deterministic spec triage (`triageTier`/`triageSignals`
  with Large/Medium/Small tiers plus recorded override), five bare slash
  aliases (`/challenge`, `/babysit`, `/implement`, `/plan`, `/debug`) on
  OpenCode/Cursor/Pi with `$workit-*` documented for Codex CLI, auto-start
  PR babysitting (`hosting.pull_request` `babysit?` flag, default on) that
  merges per `pr` settings after green, seven new method skills (babysit,
  blast-radius, deslop, diagram, mockup, green-run, steer) with upgrades to
  debug/review/challenge/plan/behavioral-tdd, spec-template tightening
  (Change line, SHALL/GIVEN-WHEN-THEN, skip marker, review checklist),
  `context.read` YouTrack bodies (summary plus description, fail-closed),
  and `scopeCovers` trailing-slash normalization.
- Validation fix program: the CLI documents and implements `workit <family>
<action>` (help, READMEs, contract, pinned help test), `workit writer
acquire --actor <id>` binds a writer to a Codex session the hook matches,
  and `workit_init_apply` is registered on OpenCode with the `branch_policy`
  action. Cutover failures are loud (unknown hosts, malformed resolutions),
  rollback parses flags anywhere, apply honors `--json`, and the uninstall
  picker covers all four hosts. Both hooks share one fail-closed shell parser
  with symlink resolution, the Cursor preToolUse matcher covers the guard set
  with doctor drift detection, and hook attestation no longer claims unsigned
  input.
- The CLI setup wizard now auto-detects installed hosts: detected OpenCode and
  Cursor installs preselect on the platforms screen, existing workit
  registrations are tagged "already configured", and detected Codex/Pi point at
  `workit cutover`. Detection is presence-only (CLI on PATH or home config
  marker, never a subprocess probe) via the shared `detect-hosts` core module.
- Acceptance fixtures, observable-action judge, 90-run evaluation plan, adapter
  capability matrix generator, and stable-release gate for Workit v1 qualification.
  Deterministic CA-31/CA-32 checks run in `verify:release-candidate`; the live
  batch remains behind explicit authorization (`docs/workit-v1/qualification.md`).
- Candidate capture now uses Git's ignore-aware inventory in Git workspaces,
  avoiding recursive scans of ignored dependency and build trees while keeping
  tracked files, relevant untracked files, and staged deletions visible.
- Codex CLI and desktop integration with a native plugin manifest, shared MCP
  transport, documented SessionStart/PreToolUse/subagent hooks, and separate
  CLI/desktop qualification records. Unsupported receipts and writer delegation
  remain explicitly unavailable.
- Optional external-action wrappers now bind concrete host-owned Git, hosting,
  YouTrack, time, and documentation effects to the exact canonical
  operation/target/payload approved by one native action decision, and preserve
  uncertain remote outcomes. OpenCode/Pi use native receipts, the CLI exposes
  an interactive TTY confirmation route, and caller-unattested MCP mutation
  requests remain unavailable.
- Added the read-only `context.read` surface for git/PR/YouTrack/changelog,
  release, and affected context across native adapters and the CLI, plus
  equivalent Cursor/Codex MCP resources. Context reads require no approval or
  writer and do not mutate the checkout or Workit metadata. Release reads now
  include a deterministic Markdown draft; affected reads identify files while
  edits remain existing writer/scope-guarded native actions.
- Pi v1 native extension with the stock package manifest, eight shared
  operation tools, seven canonical method skills, native session/compaction
  continuity, and truthful UI/trust/sandbox capability boundaries. The bundled
  coordinator now supervises fresh stock-Pi reviewer/investigator processes and
  explicitly scoped implementers with observed lifecycle and uncertain
  cancellation boundaries. A child-disabled `workit_worker_control` host
  orchestration tool does not expand the eight shared core families.
- Cursor v1 now uses the shared MCP transport, one documented native hook
  executable, and exactly seven canonical adaptive method skills. AskQuestion,
  session-start/compaction, subagent stop identity, arbitrary shell writes, and
  Tab edits are reported with their actual policy-only or unavailable assurance.
- OpenCode v1 integration now exposes the eight shared Workit operation tools,
  native receipt/lineage hooks, compact task continuity, and only the seven
  policy-selected method skills; the plugin build targets OpenCode 1.18.30.
- Added the shared `@brainervirus/workit-mcp` low-level transport for the eight
  core operation families, with trusted native context boundaries and
  host-specific activation left to the adapter tasks.
- Workit CLI task control over all eight shared operation families and 24
  schema-owned actions, with inline/`@file`/stdin payloads, exact `--json`
  Results, headless consent handling, and read-only `workit handoff --task`
  export plus compact destination context.
- Interactive `workit uninstall` CLI command: a TTY-only host picker (OpenCode/Cursor) with a reviewable action summary before any mutation; it applies the exact inverse of setup's registrations for the selected hosts only — unselected hosts and `~/.config/workit` are preserved byte-for-byte, malformed host files fail untouched, and exit codes are 0 ok / 1 partial failure / 2 non-TTY usage.
- Added an approved reliability-overhaul specification with full requirement, audit, and Ponytail traceability.
- Added pinned Oxlint and Oxfmt checks for first-party TypeScript and package metadata.
- Per-workspace branch policy (`workspaces.json` `branchPolicy`) with git-flow-style detection init and `integration: pr|merge` in the core and the CLI wizard (host init surfaces pending).
- Added a `validate:cursor-marketplace` gate that validates the tracked Cursor Marketplace artifact against the official Cursor JSON schemas and clean-checkout invariants (component paths, skill/rule frontmatter, logo, sanitized vendor parity, no ignored-`dist` runtime references).
- Added verbatim snapshots of the current official Cursor `plugin.json`/`marketplace.json` schemas with retrieval provenance.
- The doctor gained a `stale_install` finding on the Cursor/CLI hosts that detects plugin auto-load rot before it breaks features: legacy `--package=` pins in the plugin's own `mcp.json`, a sessionStart hook running a legacy selector, or a local-dist install behind the current/published runtime all surface with the exact repair step; canonical `@latest` installs never fail on version metadata (the selector resolves fresh at launch), and the sole network probe (the npm registry) fails open as a `registry_unreachable` warning — never a false `stale_install` and never a hard doctor failure.
- The release pipeline now syncs every tracked manifest (root, four platform packages, Cursor plugin manifest) to the released version through an auto-merged PR after each publish, ending the committed-version vs git-tag drift; the root workspace is renamed `workflow-toolkit` → `workit` and pre-aligned to v0.8.9.
- Cursor subagent execution now uses documented native `subagentStart` and bounded product-write hooks. AskQuestion, compaction/session-start continuity, exact subagent stop identity, arbitrary shell writes, and Tab edits remain truthfully marked policy-only, agent-guided, or unavailable where Cursor cannot attest them.
- Native decision receipts recognize the binding question semantically: host
  label qualifiers such as `(Recommended)` normalize for comparison while
  original bytes stay in the receipt, the rejected option description is
  presentation-only, and matching searches the session queue so a newer
  unrelated same-purpose receipt cannot shadow a valid match. Freshness uses an
  injectable clock, and the no-receipt failure now says not to re-ask: record
  the settled choice in task progress and reassess so the requirement retires.
- Policy-selected methods are projected through the shared compact task context
  on every OpenCode agent-loop call instead of only the first, and Pi's separate
  method rendering is removed.
- A worker that may still be `dispatching` blocks every closure outcome and
  resume reconciliation until its launch claim settles or host evidence
  resolves it.
- Cursor's canonical `npx` launcher now carries `--min-release-age=0` so npm's
  open `npx` exclusion bug cannot select an older cached Workit release despite
  the user's `@brainervirus/*` release-age exception.
- External changelog actions canonicalize the workspace root before deriving
  their approved relative path, so macOS `/var` → `/private/var` aliases and
  other symlink-spelled roots no longer look like escapes.
- Preflight failures now surface a failed external-action settlement instead
  of hiding it behind the original provider error and leaving a reservation
  blocked without recovery guidance.
- Codex workspace-root tests compare canonical roots, matching the runtime on
  macOS and other platforms with path aliases.
- Mechanical `self-review` requirements now accept the lead's fresh review
  evidence on every host. Independent reviews correctly reject the task creator's
  session even when it has not recorded any other evidence.
- Init always shows Codex and Pi status and separate setup guidance, clarifies
  that Apply configures only OpenCode/Cursor, and reserves cutover guidance for
  legacy migration.
- Doctor `stale_install` now detects when OpenCode's frozen npm `@latest`
  package cache (`~/.cache/opencode/packages/@brainervirus/workit-opencode@latest`)
  lags the published `@brainervirus/workit-opencode`. Bare / `@latest` pins
  are compared (exact `@version` and `file://` checkout pins are not); registry
  unreachable stays fail-open as `registry_unreachable`. Fix text names the
  cache directory to delete so the next OpenCode launch re-resolves.
- Published `workit init` OpenCode registration pins `@brainervirus/workit-opencode`
  instead of a fragile `file://` path into the pnpm dlx/`_npx` cache. Checkout
  installs still use `file://`. Doctor fails cache-path pins and only requires
  the active `vcs.json` provider token (GitHub-only no longer fails on a missing
  unused `gitlab.token`). Cursor plugin install now materializes a real
  directory under `~/.cursor/plugins/local/workit` when the adapter root is a
  pnpm symlink (previously `cpSync` left a cache symlink); doctor fails that
  fragile shape. MCP/hook launchers were already the canonical
  `@latest` + `--prefer-online` form.
- Post-release manifest-sync branches (`chore/manifest-sync-v*`) are deleted
  automatically after the sync PR merges. Deferred auto-merge was leaving those
  heads on the remote even with `gh pr merge --delete-branch`.
- Init project setup now defaults to No and `n` advances without adding files.
  Locale and timezone selectors scroll beyond five rows, preserving the current
  value instead of silently clamping English to `es-AR`.
- Binding approval questions repeat the `Workit decision: <purpose>` label in
  the question text, so host UIs that do not render headers still show what is
  being approved. The rule ships in the invariant bootstrap (all hosts), the
  challenge skill, and adapter messages, not only in repository docs.
- GitHub release notes now render breaking changes and features: the release
  pipeline loads the `conventionalcommits` preset (the angular default silently
  dropped `!` headers), and the v1.0.0 release body was backfilled.
- Clean-checkout CI builds, packs, and typechecks again: the Cursor MCP entry
  imports the shared transport's source subpath (matching the Codex launcher)
  instead of its gitignored `dist`, the Cursor build skips the in-place
  command-alias copy (Bun 1.4 `cpSync` rejects identical source and
  destination), and the check jobs fetch full history and run the declared
  Node 24 runtime so revision-range and doctor tests behave.
- Worker lifecycle observations that change nothing (same state, same
  session, no writer side-effect) no longer rewrite the worker entry or bump
  task revisions. Hosts observe on every session event, so the old
  rewrite-per-event storm invalidated the revision each call returned and
  worker sessions could never chain two calls (e.g. a reviewer could never
  record review evidence). Genuine transitions still mutate.
- The deterministic Ink TTY harness now drains Ink's lone-ESC disambiguation
  timer (~20ms) at every key boundary, so ESC-cancel races in wizard
  back-navigation tests are gone; `burst()` remains for atomic ESC-prefixed
  sequences.
- OpenCode Workit bootstrap and method skills now require `task.start` then
  `policy.assess` when `task.list` is empty, so ordinary product/debug work no
  longer skips Workit because no policy rule was pre-selected.
- Bind spec/plan approvals to exact-byte SHA-256 digests so edited documents invalidate stale approvals and require fresh reapproval; reject recursive handoffs; and restrict subagent-driven reminders and interception to active execution.
- OpenCode development installation now pins the active checkout and removes stale Workit plugin identities.
- The CLI initialization wizard no longer enters an unbounded render loop after an input change — unchanged controlled values now preserve state identity instead of constructing new drafts.
- Routine structured `info` logs no longer leak into the CLI or OpenCode terminal UI — the CLI sinks only `warn`/`error` to stderr and OpenCode uses native app logging, while durable JSONL diagnostics are preserved.
- CLI installation on Node 24.20 no longer reports an `ini@7` engine warning from workit's dependency tree.
- A fresh local Cursor install now uses `~/.cursor/plugins/local/workit` with `enabled_plugins.workit = true`, and migrates exact legacy `workflow-toolkit` entries only after the replacement succeeds.
- Feature branch creation and PR context now honor workspace/global target-branch policy instead of hardcoding `develop`.
- Cursor install rewrites the plugin mcp.json to an absolute path so plugin MCP servers start in any project directory (package-relative shipped manifest unchanged).
- Workspace matching tolerates OS temp-dir symlinks (`/var` → `/private/var` on macOS) so git-derived realpaths and logical config globs still match.
- PR template discovery returns the actual on-disk template name on case-insensitive filesystems (macOS/Windows).
- Doctor and verification runtime detection probes `*.exe` on Windows so installed node/bun/git are found.
- Plugin identity matching normalizes path separators so Windows `file://` pins are recognized.
- Log redaction and documentation-file listing emit portable path forms on Windows (home-prefix `~` and `./`-relative paths).
- npm publish no longer re-builds adapters inside `prepublishOnly` — the release workflow's build + release-candidate gate already verify the artifacts, and the npm lifecycle's node_modules restructuring broke subpath resolution (`@brainervirus/workit-core/src/*`) mid-publish.
- Cursor runtime commands now pin `@brainervirus/workit-cursor@0.8.0` so stale `_npx` dist-tag caches cannot break MCP/session-start startup; the pin is a deliberate reviewed update, bumped only after the target npm version is public, never a mutable `latest` dist-tag.
- GitHub `prCreate` now pushes the branch (`git push -u origin <branch>`) before `gh pr create` when `pr.pushBranch` is enabled (default), returning a structured `push failed` result on failure; `pr.pushBranch: false` disables the push.
- A caller-supplied PR target equal to the resolved workspace default (`main` under github-flow, `develop` under gitflow) is accepted even though protected; genuine differing overrides to protected or disallowed branches are still rejected.
- Menu receipt label matching now tolerates host qualifiers such as `(Recommended)` and `(new session only)`; original label bytes are preserved.
- Windows CI flake: the RL-03 pr-create target test now gets the 60s per-test budget already used by sibling heavy-git tests (Windows git cold starts).
- Branch setup no longer strands the pre-checkout stash when base/checkout resolution fails — the working tree is restored exactly as it was.
- Verdicts recorded in a throwaway clone are found by the real checkout's merge gate (#311): each verdict is mirrored per remote in the state dir and imported, hash-checked, when a gate runs.
- `workit upgrade` can no longer leave you without a working `workit`: a hand-written wrapper that runs an old install it removes is backed up and replaced by the owned launcher link, the npx cache copy is never treated as an install, and when your shell's `workit` still misses the new install it fails with the exact fix instead of reporting "Verified".
- `workit doctor` no longer counts host plugin launchers (Claude Code, Codex, Cursor, OpenCode, Pi `bin/workit`) as stray CLI installs, and names the obsolete `timezone` key in config.json with its removal fix.
- Claude Code: a spawn that already passes its role's model and effort is left unchanged, and a rewritten spawn's note names the exact model and effort to pass, so auto mode stops refusing spawns. Standing orders reach only Workit workers of their fanout, never other subagents.
- Cursor: hooks no longer answer `allow` for commands Workit does not decide, so your own Cursor permissions apply (#635). A subagent that stops on a usage limit marks that provider exhausted at once.
- `pr status` no longer reads an older commit's CI as the PR head's; a cached update check older than the running CLI is refreshed; `verify-delivery` on a protected branch never suggests a PR from it (#651); `pr merge` prints a start line at once.
- `workit doctor` no longer reports a dev (local-dist) install as stale against npm latest, since main's manifest versions lag the release.
- `workit upgrade` describes a foreign file at the launcher path as "foreign file, left untouched; move it to let the launcher link there" instead of listing it for removal without a command (W2.33), and a wrapper script whose heredoc prints an `exec node …` line is no longer parsed as a wrapper.
- `workit finding resolve` finds the task that holds the finding, and a refused resolve names the evidence that would be accepted (#317). The retro skill files behavioural rules as Workit issues, not host memories.
- Heavy checks: a lease slot that frees too close to `--timeout` (under min(10 s, a quarter of it)) no longer starts the command with a sliver of budget; it exits as a wait timeout. The `stuck?` flag and auto-reap use 1.5x the check's last measured run (never below the configured limit), so long suites on two slots are not flagged. Wait estimates read only the ledger tail, and macOS frees a reused pid's lease through `ps`.
- `fanout worktree create` links node_modules when only other platforms' optional packages are absent (no per-worktree install); several fanout plans name `--fanout` and the candidates, defaulting to the lead's plan (#641); a nested worker glob inside a lead path glob is contained (#647).
- The Workit-Session trailer is removed by git's own trailer-block rule, so a final paragraph mixing prose, Signed-off-by and Workit-Session keeps the prose and Signed-off-by (amend in a trailers-off workspace, and `pr create --fill`). A merge or rebase merge with `--subject`/`--body` is refused naming squash instead of being ignored. The commit-msg hook bounds its check only with GNU `timeout`, never Windows' timeout.exe.
- The usage-limit fallback no longer fires on a report that merely quotes a limit message (a reset must name a time). A heavy check that gives up waiting after auto-reaping a stuck lease now prints the reclaimed notice and records the reap.
- `pr merge` re-reads a transient UNKNOWN mergeability a few times before stopping with wait-forge; PR lookup by branch pages through results on GitHub and GitLab so an existing PR is never missed and duplicated; forge rate limits (429, secondary 403) wait once and then fail as `rate_limited:` with the wait, never as a plain failure; GitLab reads "Pipelines must succeed" for required checks; `--body-file` with CRLF line endings posts LF (#269, #284).
- `workit upgrade` and `workit setup` no longer say zsh's $fpath lacks the completion directory when ~/.zshrc adds it; the hint is styled and says when zsh could not be asked.
- `workit pr merge --allow-failing` no longer records a `merge.waived` row when the merge is refused or fails; the waiver is written once the forge accepts the merge.

### Removed

- **Breaking:** Workit's built-in YouTrack token-file client. YouTrack now requires [ytrack](https://github.com/BrainerVirus/youtrack-cli) installed and logged in to the configured host (`ytrack auth login --host <host>`); every YouTrack call goes through it, whose token stays in the OS keyring. Setup no longer asks for or writes a token; it checks ytrack and names `ytrack auth login --host <host>` when needed. Doctor warns if a leftover `youtrack.token` exists (Workit never reads it; delete it). The `tokenFile` and `tokenDefaults` keys in youtrack.json are ignored.

## [0.6.0] - 2026-08-10

### Added

- Moved the default configuration directory to `~/.config/workit` with automatic legacy migration.
- Added matching configuration-directory behavior to installer and runtime scripts.

### Fixed

- Made partial configuration migrations retry safely and corrected related documentation and skill paths.

## [0.5.6] - 2026-08-10

### Fixed

- Derived package versions at runtime and synchronized versions during release to prevent stale package URLs and metadata.

## [0.5.5] - 2026-08-10

### Fixed

- Corrected CLI branding, Node.js engine requirements, and README prerequisites.

## [0.5.4] - 2026-08-10

### Fixed

- Published the CLI as a fully self-contained bundle.

## [0.5.3] - 2026-08-09

### Fixed

- Made the Cursor development MCP resolve Workit core from the live monorepo.

## [0.5.2] - 2026-08-09

### Fixed

- Made the CLI bundle runnable with Node.js without a Bun shebang.
- Corrected repository URLs and dynamic version badges across packages.

## [0.5.1] - 2026-08-09

### Fixed

- Granted semantic-release the issue and pull-request permissions required for release comments.

## [0.5.0] - 2026-08-09

### Added

- Split Workit into publishable core, OpenCode, Cursor, and CLI packages.
- Added semantic-release, package verification, and a no-Python architecture gate.

### Changed

- Ported changelog, YouTrack, VCS, initialization, presentation, and PR logic to TypeScript.
- Reorganized tests by package and updated package documentation for the Workit rebrand.

### Fixed

- Hardened npm authentication, release permissions, workspace dependency rewriting, package assets, and development plugin pins.
- Corrected work-date serialization and release-time package metadata.

## [0.4.0] - 2026-08-08

### Added

- Added deterministic validation, branch, PR, handoff, and post-plan workflow gates.
- Vendored Superpowers skills and introduced feature-scoped spec, plan, and SDD document layout.
- Added quality templates, structured spec/plan findings, self-review gates, and implementation coverage checks.
- Added docs-repository linking, listing, validation, and spec promotion.
- Added assisted locale and branch-policy configuration, editable templates, and canonical multi-platform rules.
- Added per-turn contract enforcement, bounded-choice detection, clickable documentation delivery, and SDD ignore enforcement.
- Added project hygiene generation and verification for changelog, README, editor, attributes, license, and contribution files.
- Added open-source package metadata, GitHub templates, Cursor marketplace metadata, and a multi-platform CI matrix.
- Added the interactive `workit` initialization wizard with project and workspace setup.
- Added configuration guards, document-rendering rails, GitHub/YouTrack issue linking, and workspace-aware VCS configuration.
- Added verification, TDD, brainstorming, debugging, review-reception, subagent, and issue enforcement rails.

### Fixed

- Hardened token handling, configuration path resolution, cross-platform paths, glob matching, issue parsing, and wizard focus behavior.

## [0.3.18] - 2026-07-30

### Added

- Added GitHub installation, modern CI/release automation, and Cursor deeplink documentation.
- Added monorepo bootstrap, presentation tools, Cursor support, and runtime auto-sync.

### Fixed

- Restored OpenCode workflow commands through a direct plugin pin and corrected Cursor MCP dependency resolution.

## [0.3.17] - 2026-07-15

### Fixed

- Ensured handoff always stops the originating session.

## [0.3.16] - 2026-07-15

### Fixed

- Created interactive continuation sessions during handoff.

## [0.3.15] - 2026-07-15

### Fixed

- Derived handoff stay mode from the invoked command.

## [0.3.14] - 2026-07-14

### Fixed

- Enforced the no-worktree policy through native permissions and closed guard bypasses.

## [0.3.13] - 2026-07-14

### Added

- Introduced the native OpenCode workflow package, safe runtime core, repository context tools, guarded mutations, SDD orchestration, seeded handoffs, and YouTrack integration.
- Added native workflow UX adapters and full integration coverage.

### Fixed

- Hardened workflow boundaries, repository mutations, changelog roots, branch contracts, handoff selection, runtime safety, and time-log validation.

[Unreleased]: https://github.com/BrainerVirus/workit/compare/workit-dev-v5.2.0...HEAD
[5.2.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v5.1.0...workit-dev-v5.2.0
[5.1.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v5.0.1...workit-dev-v5.1.0
[5.0.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v5.0.0...workit-dev-v5.0.1
[5.0.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v4.4.1...workit-dev-v5.0.0
[4.4.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v4.3.1...workit-dev-v4.4.0
[4.3.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v4.3.0...workit-dev-v4.3.1
[4.3.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v4.2.0...workit-dev-v4.3.0
[4.2.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v4.1.0...workit-dev-v4.2.0
[4.1.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v4.0.0...workit-dev-v4.1.0
[4.0.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v3.3.0...workit-dev-v4.0.0
[3.3.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v3.2.1...workit-dev-v3.3.0
[3.2.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v3.2.0...workit-dev-v3.2.1
[3.2.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v3.1.0...workit-dev-v3.2.0
[3.1.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v3.0.0...workit-dev-v3.1.0
[3.0.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.45.0...workit-dev-v3.0.0
[2.45.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.44.0...workit-dev-v2.45.0
[2.44.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.43.0...workit-dev-v2.44.0
[2.43.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.42.0...workit-dev-v2.43.0
[2.42.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.41.1...workit-dev-v2.42.0
[2.41.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.41.0...workit-dev-v2.41.1
[2.41.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.40.0...workit-dev-v2.41.0
[2.40.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.39.3...workit-dev-v2.40.0
[2.39.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.39.2...workit-dev-v2.39.3
[2.39.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.39.1...workit-dev-v2.39.2
[2.39.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.39.0...workit-dev-v2.39.1
[2.39.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.38.0...workit-dev-v2.39.0
[2.38.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.37.0...workit-dev-v2.38.0
[2.37.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.36.0...workit-dev-v2.37.0
[2.36.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.35.0...workit-dev-v2.36.0
[2.35.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.34.3...workit-dev-v2.35.0
[2.34.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.34.2...workit-dev-v2.34.3
[2.34.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.34.1...workit-dev-v2.34.2
[2.34.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.33.1...workit-dev-v2.34.0
[2.33.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.33.0...workit-dev-v2.33.1
[2.33.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.32.4...workit-dev-v2.33.0
[2.32.4]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.32.3...workit-dev-v2.32.4
[2.32.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.32.2...workit-dev-v2.32.3
[2.32.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.32.1...workit-dev-v2.32.2
[2.32.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.32.0...workit-dev-v2.32.1
[2.32.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.31.0...workit-dev-v2.32.0
[2.31.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.30.0...workit-dev-v2.31.0
[2.30.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.29.7...workit-dev-v2.30.0
[2.29.6]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.29.5...workit-dev-v2.29.6
[2.29.4]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.29.3...workit-dev-v2.29.4
[2.29.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.29.2...workit-dev-v2.29.3
[2.29.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.29.1...workit-dev-v2.29.2
[2.29.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.29.0...workit-dev-v2.29.1
[2.29.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.28.0...workit-dev-v2.29.0
[2.28.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.13...workit-dev-v2.28.0
[2.27.13]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.12...workit-dev-v2.27.13
[2.27.12]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.11...workit-dev-v2.27.12
[2.27.11]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.10...workit-dev-v2.27.11
[2.27.10]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.9...workit-dev-v2.27.10
[2.27.9]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.8...workit-dev-v2.27.9
[2.27.8]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.7...workit-dev-v2.27.8
[2.27.7]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.6...workit-dev-v2.27.7
[2.27.6]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.5...workit-dev-v2.27.6
[2.27.5]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.4...workit-dev-v2.27.5
[2.27.4]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.3...workit-dev-v2.27.4
[2.27.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.2...workit-dev-v2.27.3
[2.27.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.1...workit-dev-v2.27.2
[2.27.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.27.0...workit-dev-v2.27.1
[2.27.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.26.2...workit-dev-v2.27.0
[2.26.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.26.1...workit-dev-v2.26.2
[2.26.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.26.0...workit-dev-v2.26.1
[2.26.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.25.6...workit-dev-v2.26.0
[2.25.6]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.25.5...workit-dev-v2.25.6
[2.25.5]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.25.4...workit-dev-v2.25.5
[2.25.4]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.25.3...workit-dev-v2.25.4
[2.25.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.25.2...workit-dev-v2.25.3
[2.25.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.25.1...workit-dev-v2.25.2
[2.25.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.25.0...workit-dev-v2.25.1
[2.25.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.24.0...workit-dev-v2.25.0
[2.24.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.23.2...workit-dev-v2.24.0
[2.23.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.23.1...workit-dev-v2.23.2
[2.23.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.23.0...workit-dev-v2.23.1
[2.23.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.22.3...workit-dev-v2.23.0
[2.22.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.22.2...workit-dev-v2.22.3
[2.22.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.22.1...workit-dev-v2.22.2
[2.22.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.22.0...workit-dev-v2.22.1
[2.22.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.21.10...workit-dev-v2.22.0
[2.21.10]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.21.9...workit-dev-v2.21.10
[2.21.9]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.21.8...workit-dev-v2.21.9
[2.21.8]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.21.7...workit-dev-v2.21.8
[2.21.7]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.21.6...workit-dev-v2.21.7
[2.21.6]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.21.5...workit-dev-v2.21.6
[2.21.5]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.21.4...workit-dev-v2.21.5
[2.21.4]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.21.3...workit-dev-v2.21.4
[2.21.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.21.0...workit-dev-v2.21.1
[2.21.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.20.7...workit-dev-v2.21.0
[2.20.7]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.20.6...workit-dev-v2.20.7
[2.20.6]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.20.5...workit-dev-v2.20.6
[2.20.5]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.20.4...workit-dev-v2.20.5
[2.20.4]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.20.3...workit-dev-v2.20.4
[2.20.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.20.2...workit-dev-v2.20.3
[2.20.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.20.1...workit-dev-v2.20.2
[2.20.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.20.0...workit-dev-v2.20.1
[2.20.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.19.0...workit-dev-v2.20.0
[2.19.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.18.1...workit-dev-v2.19.0
[2.18.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.18.0...workit-dev-v2.18.1
[2.18.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.17.1...workit-dev-v2.18.0
[2.17.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.17.0...workit-dev-v2.17.1
[2.17.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.16.2...workit-dev-v2.17.0
[2.16.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.16.1...workit-dev-v2.16.2
[2.16.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.16.0...workit-dev-v2.16.1
[2.16.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.15.0...workit-dev-v2.16.0
[2.15.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.14.0...workit-dev-v2.15.0
[2.14.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.13.0...workit-dev-v2.14.0
[2.13.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.12.0...workit-dev-v2.13.0
[2.12.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.11.1...workit-dev-v2.12.0
[2.11.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.11.0...workit-dev-v2.11.1
[2.11.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.10.0...workit-dev-v2.11.0
[2.10.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.9.0...workit-dev-v2.10.0
[2.9.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.8.1...workit-dev-v2.9.0
[2.8.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.8.0...workit-dev-v2.8.1
[2.8.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.7.3...workit-dev-v2.8.0
[2.7.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.7.2...workit-dev-v2.7.3
[2.7.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.7.1...workit-dev-v2.7.2
[2.7.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.7.0...workit-dev-v2.7.1
[2.7.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.6.1...workit-dev-v2.7.0
[2.6.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.6.0...workit-dev-v2.6.1
[2.6.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.5.0...workit-dev-v2.6.0
[2.5.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.4.4...workit-dev-v2.5.0
[2.4.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.4.1...workit-dev-v2.4.2
[2.4.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.3.0...workit-dev-v2.4.0
[2.3.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.2.0...workit-dev-v2.3.0
[2.2.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.1.1...workit-dev-v2.2.0
[2.1.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.1.0...workit-dev-v2.1.1
[2.0.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.0.1...workit-dev-v2.0.2
[2.0.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v2.0.0...workit-dev-v2.0.1
[2.0.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.16.0...workit-dev-v2.0.0
[1.16.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.15.0...workit-dev-v1.16.0
[1.15.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.14.3...workit-dev-v1.15.0
[1.14.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.14.2...workit-dev-v1.14.3
[1.14.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.14.1...workit-dev-v1.14.2
[1.14.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.13.0...workit-dev-v1.14.0
[1.13.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.12.0...workit-dev-v1.13.0
[1.12.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.11.1...workit-dev-v1.12.0
[1.11.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.10.0...workit-dev-v1.11.0
[1.10.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.9.3...workit-dev-v1.10.0
[1.9.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.9.1...workit-dev-v1.9.2
[1.9.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.9.0...workit-dev-v1.9.1
[1.9.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.8.2...workit-dev-v1.9.0
[1.8.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.8.1...workit-dev-v1.8.2
[1.8.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.8.0...workit-dev-v1.8.1
[1.8.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.7.5...workit-dev-v1.8.0
[1.7.5]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.7.4...workit-dev-v1.7.5
[1.7.4]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.7.3...workit-dev-v1.7.4
[1.7.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.7.2...workit-dev-v1.7.3
[1.7.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.7.1...workit-dev-v1.7.2
[1.7.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.7.0...workit-dev-v1.7.1
[1.7.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.6.1...workit-dev-v1.7.0
[1.6.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.6.0...workit-dev-v1.6.1
[1.6.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.5.1...workit-dev-v1.6.0
[1.5.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.5.0...workit-dev-v1.5.1
[1.5.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.4.2...workit-dev-v1.5.0
[1.4.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.4.1...workit-dev-v1.4.2
[1.4.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.4.0...workit-dev-v1.4.1
[1.4.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.3.0...workit-dev-v1.4.0
[1.3.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.2.2...workit-dev-v1.3.0
[1.2.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.2.1...workit-dev-v1.2.2
[1.2.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.2.0...workit-dev-v1.2.1
[1.2.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.1.9...workit-dev-v1.2.0
[1.1.9]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.1.8...workit-dev-v1.1.9
[1.1.8]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.1.7...workit-dev-v1.1.8
[1.1.7]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.1.6...workit-dev-v1.1.7
[1.1.6]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.1.5...workit-dev-v1.1.6
[1.1.5]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.1.4...workit-dev-v1.1.5
[1.1.4]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.1.3...workit-dev-v1.1.4
[1.1.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.1.2...workit-dev-v1.1.3
[1.1.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.1.1...workit-dev-v1.1.2
[1.1.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.1.0...workit-dev-v1.1.1
[1.1.0]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.0.4...workit-dev-v1.1.0
[1.0.4]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.0.3...workit-dev-v1.0.4
[1.0.3]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.0.2...workit-dev-v1.0.3
[1.0.2]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.0.1...workit-dev-v1.0.2
[1.0.1]: https://github.com/BrainerVirus/workit/compare/workit-dev-v1.0.0...workit-dev-v1.0.1
[1.0.0]: https://github.com/BrainerVirus/workit/releases/tag/workit-dev-v1.0.0
[0.6.0]: https://github.com/BrainerVirus/workit/compare/v0.5.6...v0.6.0
[0.5.6]: https://github.com/BrainerVirus/workit/compare/v0.5.5...v0.5.6
[0.5.5]: https://github.com/BrainerVirus/workit/compare/v0.5.4...v0.5.5
[0.5.4]: https://github.com/BrainerVirus/workit/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/BrainerVirus/workit/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/BrainerVirus/workit/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/BrainerVirus/workit/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/BrainerVirus/workit/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/BrainerVirus/workit/compare/v0.3.18...v0.4.0
[0.3.18]: https://github.com/BrainerVirus/workit/compare/v0.3.17...v0.3.18
[0.3.17]: https://github.com/BrainerVirus/workit/compare/v0.3.16...v0.3.17
[0.3.16]: https://github.com/BrainerVirus/workit/compare/v0.3.15...v0.3.16
[0.3.15]: https://github.com/BrainerVirus/workit/compare/v0.3.14...v0.3.15
[0.3.14]: https://github.com/BrainerVirus/workit/compare/v0.3.13...v0.3.14
[0.3.13]: https://github.com/BrainerVirus/workit/releases/tag/v0.3.13
