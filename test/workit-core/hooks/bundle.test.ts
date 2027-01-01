import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../../..");
const HOOK_ENTRIES = [
  "packages/workit-codex/hooks/workit-hook.ts",
  "packages/workit-core/src/hooks/run.ts",
  "packages/workit-claude-code/src/hook.ts",
];
// Minified bytes. The design target is 300 KB; today's floor is the task
// engine plus zod that compact task context needs (~585 KB), so this pins the
// current size as a regression ceiling until that graph is split. S9b raised
// it by 10 KB: close gates now evaluate CLI-observed checks (worktree tree key
// from git/rev.ts, named-check config from check-config.ts). S15 raised it by
// 20 KB: the append-only task event store (store/: log, patch, reduce, paths)
// replaces whole-record snapshots and recovery copies. The raw-git steering
// and ledger hash chain left the Codex bundle at ~660 KB; skill nudges (the
// trigger table, skill.loaded rows) add ~5 KB; the core's change-only per-turn
// context (lifted out of the Claude plugin for Codex) adds ~1.5 KB; stop
// control (stop.ts plus the endpoint resolution in autonomy.ts) adds ~6 KB
// (Cursor ~678 KB), so the ceiling was 682 KB. Task attribution across
// branches (#264, #267: base resolution, inherited decisions, the core worker
// retry hint) adds ~5 KB; raw branch-policy checks on every shell form, git-flow
// routes, the raw-push new-name, tag and --mirror checks and per-preset
// guidance (#266) add ~10 KB; real session identity (#276) adds the issued-id
// registry. Measured Cursor ~692 KB, so the ceiling is 696 KB; lazy
// schemas (#273) should win it back. Closing the raw-git and forge-API deny
// bypasses (#281: aliases, eval/xargs/brace bodies, pwsh, forge API merges,
// remote and refspec resolution, tokenizing every command) adds ~18 KB
// (Cursor ~710 KB); bounded shell analysis and the review's bypass closures
// add ~6 KB (Cursor ~716 KB); the ledger's verdict-gate trust checks and
// issued-id tokens (#289) add ~6 KB (Cursor ~722.5 KB); the live-session
// guard (#274) with its review fixes adds ~8.5 KB (Cursor ~731 KB), so the
// ceiling was 732 KB. The heavy-command gate (#325: catalog, wrappers,
// patterns, host permission rules, see-through gates) adds ~21 KB (Cursor
// ~751.9 KB), so the ceiling was 753 KB. Standing-order deltas for running
// workers (#320: hooks/standing.ts, the revision signal) add ~4.2 KB to every
// hook entry. Every size above was measured with a local Bun older than the
// pinned one; the pinned Bun (package.json packageManager, which CI reads too)
// minifies the same graph to ~477-497 KB (Cursor 496,734 B after #320), so the
// ceiling was 500 KB, measured with that Bun (Cursor 499,796 B at v8.22.1).
// Dropping the eager z.compile() of the operation schemas (#273: parseOperation
// re-parsed with the canonical schema anyway) removes zod's compiler (~30 KB)
// and ~28 ms of codegen from every runtime hook start: Cursor 469,397 B, Codex
// 465,763 B, core run 465,299 B, Claude Code 449,479 B. The ceiling is that max
// plus ~40 KB of headroom for wave 1.5 (#388), rounded to 510 KB. Implementer
// worktree confinement (#310) adds ~10.5 KB: Cursor 479,926 B, Codex 476,292 B,
// core run 475,828 B, Claude Code 460,007 B. Wave 1.5 left Cursor at 509,968 B.
// Host bundles then took only their own adapter (hooks/process.ts) and hooks
// read task context through core/task-view.ts instead of the recording engine
// (task-engine.ts): Cursor 494,579 B, Codex 429,657 B, core run 442,143 B,
// Claude Code 430,370 B. The test prints each size and its headroom. Another
// Bun gives different sizes, so the size check runs only on the pinned version.
// Confinement following shell variables, loops and inline-script paths (#744) adds
// ~4.5 KB of its own code, no new module: core run 511,558 B, so the ceiling is 512 KB.
// temporary: #744+#748; the read-only TaskStore split for hooks (retro 2026-11-07
// follow-up) lowers it. Confinement of IFS, untrusted cd and curl's write options (#787) takes core run to 517,577 B.
// Judge scratch confinement (#790: stdin-fed scripts, eval, the judge verb table, wget/tar/
// unzip/mkfifo and git output writers, workit wrappers and entries) takes core run to ~526 KB, so the ceiling is 528 KB.
// Wave 7 (#792 items 23/26/27/28, approvals core per docs/workit-next/host-approval.md): each slice
// trims first; together they need ~8 KB more, so the ceiling is 540 KB. The read-only TaskStore
// split (#807, 2026-11-11): hooks read through TaskReader (core/task-read.ts) and never load the
// write side (core/task-store.ts: appends, binding, compaction, 2.x migration). Core run went
// from 537,270 B to 511,615 B (Claude Code 505,078 B, Cursor 499,833 B, Codex 499,445 B), so the
// ceiling is that baseline plus 12 KB for the rest of wave 7.5. 2026-11-12: the registry
// guard (#818), the account home (#826) and the raw-ytrack ask (#780, hooks/ytrack-guard.ts,
// +3,911 B on core run) added code after that split: core run 527,047 B, Claude Code 520,510 B,
// Cursor 516,096 B, Codex 515,708 B, so the ceiling was core run plus 2,000 B. Its fix round
// (verdict mwdbd0km: --help, aliases, nesting, faithful mapping, respellings) adds 2,996 B:
// core run 530,043 B, Claude Code 523,506 B, Cursor 519,092 B, Codex 518,704 B; the ceiling is
// core run plus 2,000 B. The one-approval `workit youtrack update` routing (chained writes on one
// issue joined into one call) adds 3,974 B: core run 536,017 B; the ceiling is core run plus 2,000 B.
// Wave 8 round 2 (2026-11-13), measured on Bun 1.4.4 at #834: core run 536,017 B, Claude Code
// 529,486 B, Cursor 525,072 B, Codex 524,684 B. One ceiling for the round, core run plus 6,000 B:
// hook-reach, grant-seal-core and grant-seal-cli may spend it, each printing its delta in its PR.
// Wave 9 (2026-11-13), measured on Bun 1.4.4 at #855: round 2's grant seal (#841, #851), hook reach (#845) and the
// write-gate gaps (#855) took core run to 541,650 B (Claude Code 535,119 B, Cursor 530,705 B, Codex 530,317 B).
// One ceiling for the rest of wave 9, core run plus 8,000 B: procs-route (dev-server routing, the RSS notice) and
// session-teardown (the session-end stop) may spend it, each printing its delta in its PR.
// #864 judge-scratch (2026-11-13): confining a judge's git (verifiers and reviewers) to an allowlist
// of verbs with per-verb option tables, wrappers and environment, plus git-dir and config checks
// for scratch repositories, took core run to 557,693 B. The ceiling is that plus ~2,000 B, since
// ap-core's one-click approvals land next on the same bundle.
// #864 ap-core (2026-11-13), rebased on judge-scratch: the inline ask on the action (youtrack
// request rendering, ticket binding, replay and write-content checks on every host) took core run
// to 564,108 B. The ceiling is that plus ~2,400 B. procs-route and session-teardown, which the
// wave 9 ceiling above left room for, print their own delta and raise it in their PRs.
// Wave 11 confine-reads (retro 2026-11-17 C1+C2): read-only inline scripts, a plain fetch, the
// session scratchpad and the read-only judge verbs, with review round 1's fail-closed rules (verdict
// mwla51qs), add +1,904 B. Rebased on #871 (release-notes one-click ask, 2026-11-17) the core run
// is 567,733 B, so the ceiling is that plus ~1,500 B; the precision follow-up must be byte-neutral.
// Wave 12 (2026-11-18), measured on Bun 1.4.4 at bc1d174b: core run 568,259 B (Claude Code 561,652 B,
// Cursor 551,053 B, Codex 550,665 B). One ceiling for the round, core run plus 10,000 B, so no hook
// slice edits it: procs-route and session-teardown 8,000 B together (wave 9's allowance, still
// unspent), ft-spawn-models + ft-spawn-gate + ft-confine 2,000 B together. Each prints its delta in its PR.
// Wave 12's spenders (2026-11-18, Bun 1.4.4, rebased on #899): ft-spawn-models (+694 B) and
// session-teardown (+4,460 B: the session-end stop and session-start reap, hooks/teardown.ts)
// took core run to 578,817 B. The ceiling is that plus 2,000 B.
// trunk-ci-wait (#912, the exit-pipe deny) took core run to 582,564 B (after its fix round); the ceiling is that plus 2 KiB.
// dep-bump-lane (#891: the workflow YAML reader and the manifest pin reader the lane loads)
// took core run to 595,869 B, its first fix round to 597,461 B, and the allow-list append
// grammar (on top of #915) to 600,499 B; the ceiling is that plus 2 KiB.
// YouTrack autoHosts (2026-11-21, Bun 1.4.4, measured at 5a97f1bf after #925 and #927): core run
// 602,293 B. One ceiling for the scoped youtrack auto writes change, core run plus 6 KiB: the
// raw-ytrack guard's --host allow-list and the seal's autoHosts key may spend it, printing the delta in their PR.
// state-outside-repo (#892, 2026-11-25, Bun 1.4.5): a non-git folder's store in the state dir and
// the one-time move of an older <folder>/.workit (store/folder-store.ts) took core run to 609,547 B,
// the ceiling is that plus 2 KiB; its test-run guard (testRunFolderRefusal) then took it to 610,282 B.
// Rebased on #950 (raw-git push URLs, 20 B under the old ceiling) with the move's hardening (an atomic
// copy fallback and the O_EXCL move lock), core run is 613,067 B: #892 adds 4,650 B over #950's 608,417 B.
// Nothing trims without dropping the move's safety (resolveStore runs in every hook, so the move ships
// in the hook bundle); one ceiling for both changes, that plus 2 KiB.
// hook-slim (2026-11-25, Bun 1.4.5, at 33b0d00b): the hook-loaded schemas (workspaces, task contract,
// store lock) moved from classic zod to zod/mini (core/zod-mini.ts), so classic's schema classes and the
// JSON Schema emitter they import leave every hook bundle, and the operation request schemas, built at
// load, moved from task-contract.ts to core/operations.ts, which no hook loads. Core run 613,480 B ->
// 553,461 B (Claude Code 606,835 -> 546,812, Codex 595,155 -> 535,135, Cursor 594,549 -> 534,529);
// the ceiling is core run plus 2 KiB. A hook bundle must not load classic zod again (FORBIDDEN below).
// set-verdict (#955, 2026-11-25, Bun 1.4.5, rebased on 55c42828): the ledger guard (the verdict store,
// repository and folder ledgers, the Windows unquoted check), the Stop hook's pr.gate read, the
// sealed additiveRiskPaths schema key and the effectful-append deny-list take core run from 553,461 B
// to 554,496 B (+1,035 B; Claude Code 547,847 B, Codex 536,170 B, Cursor 535,564 B). The ceiling is
// core run plus 2 KiB; whichever of #955 and #956 merges second reconciles it.
// guard residuals (#891 review, 2026-11-26, Bun 1.4.5, on a3dafa5a): the link and mount source check,
// ledgers under a git common dir not named .git, and the Stop hook's pr.gate retirement (gateStands)
// and the Windows link forms (`mklink`, `New-Item -ItemType SymbolicLink`, unquoted `C:\` sources),
// `install -l` and `rsync --link-dest` take core run from 554,496 B to 557,329 B (+2,833 B; Claude
// Code 550,682 B, Codex 539,005 B, Cursor 538,399 B). The ceiling is core run plus 2 KiB; whichever
// of this and #956 merges second reconciles it.
// compound cmd /c (#891, 2026-11-26, Bun 1.4.5): `cmd /c` and `pwsh -c` scripts read statement by
// statement, and `xargs`/`parallel` fed a guarded path on stdin, take core run from 557,329 B to
// 558,062 B (+733 B; Claude Code 551,414 B, Codex 539,737 B, Cursor 539,131 B). The ceiling is core
// run plus 2 KiB; whichever of this and #956 merges second reconciles it.
// #880 confine-reads (2026-11-25, Bun 1.4.5, rebased on hook-slim at 55c42828): reading inline code
// left to right (comments, strings, f-strings, template and regex literals as tokens) and the escapes
// it closes (`--eval=`, `-mpip`, NODE_OPTIONS, `NAME+=value`, a shell's heredoc, env's words and
// options, a call on a returned value, Reflect…) take core run from 553,461 B to 555,145 B (+1,684 B).
// #955 also spends on hook-slim's 2 KiB, so the ceiling is core run plus 2 KiB.
// #956 round 3 (2026-11-26, Bun 1.4.5): inline code imports only the modules Workit reads (tables of
// whole and members-only modules, bindings used as name.member, ambient globals and private members,
// Node's module globals), transparent and opaque wrappers, awk/sed/deno/tsx and the judge's refusal
// reason. Rebased on #961 (core run 558,062 B), #880 and #956 together take core run to 566,224 B
// (+8,162 B; SPAWNS lost the names the tables now cover). The ceiling is core run plus 2 KiB.
// #880 opaque scripts (2026-11-26, Bun 1.4.5, on 880adbda): a `pwsh -File` script, an encoded
// command, `iex`, a cmd `%VAR%` target and an xargs command named by stdin count as writers; core
// run 566,224 B -> 566,995 B (+771 B; Claude Code 560,345 B, Codex 548,658 B, Cursor 548,052 B).
// The ceiling is core run plus 2 KiB. Link paths (`mklink`, `New-Item -Path:x`, `ln -st`, a
// one-operand `ln`) as write targets then take core run to 567,412 B (+417 B; Claude Code 560,762 B,
// Codex 549,075 B, Cursor 548,469 B); the ceiling is that plus 2 KiB.
// #880 Windows read allowlists (2026-11-26, Bun 1.4.5, on 5f8e4826): a PowerShell or cmd statement
// passes only as a known read (windows-reads.ts: the alias table, the read verbs and cmdlets, the
// text checks), and glued encoded commands, stdin scripts, `xargs -J` and `find -exec {}` count as
// writers; with raw-git reading BSD `xargs -J`/`-R`, the pwsh parameter table, static members on
// any receiver, loader environments and cmd-variable command words, core run 567,412 B ->
// 576,814 B (+9,402 B; Claude Code 570,170 B, Codex 558,493 B, Cursor 557,887 B). The ceiling is
// core run plus 2 KiB; whichever of this and #966 merges second reconciles it.
// #967 residuals (2026-11-26, Bun 1.4.5): more loader names (askpass, cargo and rustc wrappers, the
// JVM's and .NET's startup options, Bun, npm config, search paths, PROMPT_COMMAND), `pwsh -wd` as a
// location change, a judge's git behind a non-loader assignment and names in any case take core run from 576,814 B to
// 577,529 B (+715 B; Claude Code 570,885 B, Codex 559,208 B, Cursor 558,602 B). The ceiling is core
// run plus 2 KiB; whichever of this and #966 merges second reconciles it.
// schema-desc (#962, 2026-11-26, Bun 1.4.5, rebased on ab39f69f): the workspaces.json editor
// descriptions moved from workspaces.ts to core/workspace-descriptions.ts, which only
// config-schemas.ts (CLI) loads, so they and zod's registry leave every hook bundle. Core run
// 577,529 B -> 568,160 B (-9,369 B; Claude Code 570,885 -> 561,516, Codex 559,208 -> 549,839,
// Cursor 558,602 -> 549,233); the ceiling is core run plus 2 KiB.
// agent-id-stamp (#883, 2026-11-26, Bun 1.4.5, rebased on #962 at 23a6ba6d): the pre-tool agent
// stamp for each `workit` call (src/agent-stamp.ts, the CLI claims it), its post-tool cleanup, the
// stamp registry guard and the identity-variable deny (hooks/identity-env.ts: env options by arity,
// past `--`, env.exe, the shared wrapper table, busybox, env behind unknown commands, su -c) take
// core run from 568,160 B to 573,651 B (+5,491 B; Claude Code 567,008 B, Codex 555,329 B, Cursor
// 554,723 B). The ceiling is core run plus 2 KiB.
// issued-token (#975, 2026-11-26, Bun 1.4.5, rebased on 10289bc7): the issued registry checked on
// every host and the Stop hook's gateStands re-checking the cited verdict's trust take core run
// from 573,651 B to 573,983 B (+332 B; Claude Code 567,340 B, Codex 555,661 B, Cursor 555,055 B).
// The ceiling is core run plus 2 KiB.
// host-var-guard (#981, 2026-11-26, Bun 1.4.5): the identity guard reads the hosts' own session
// variables (OPENCODE_SESSION_ID, PI_SESSION_ID, CODEX_THREAD_ID, CLAUDECODE, CLAUDE_CODE_ENTRYPOINT)
// beside a workit call, and the claim check refuses a foreign host's variable in a Claude Code shell:
// core run 573,983 B -> 574,246 B (+263 B; Claude Code 567,603 B, Codex 555,924 B, Cursor 555,318 B).
// The ceiling is core run plus 2 KiB.
// hook-entry-guard (#984, 2026-11-26, Bun 1.4.5, rebased on aa97cd74): the hook-entry guard
// (hooks/hook-entry.ts: entries by basename and by resolved path in a Workit package, wrappers,
// runners, stdin, nested scripts, cd, variables, globs and links), its launcher pre-check and the
// ledger guard's removal check take core run from 574,246 B to 581,358 B (+7,112 B; Claude Code
// 574,715 B, Codex 563,036 B, Cursor 562,430 B). Its second round (verdict mwxpl6dz: every
// simple command of a compound, unfollowed wrappers named beside an interpreter, NODE_OPTIONS and
// BUN_OPTIONS, fds and piped stdin, literal substitutions, removal globs, find tests and rsync
// --delete; hooks/path-glob.ts) takes core run to 585,776 B (+4,418 B; Claude Code 579,133 B,
// Codex 567,453 B, Cursor 566,847 B). Round 3 (verdict mwxrd3nu, rebased on #987 at c2ae788a:
// built command words, loop variables, raw `$(…)`, at/batch, find -i and negated tests, rsync --del)
// takes it to 587,104 B (+1,328 B; Claude Code 580,461 B, Codex 568,781 B, Cursor 568,175 B). The
// ceiling is core run plus 2 KiB.
// state-dir-redirect (#980, 2026-11-26, Bun 1.4.5, rebased on 79736358): the identity
// guard's state and config dir names, the CLI under its other names and renamed links, prefix
// assignments scoped to their command (identity and host names too), PowerShell assignments only,
// cmd `set`, the session-start pin, the pinned registry read and the 8.3-safe temp-dir check take
// core run from 587,104 B to 590,752 B (+3,648 B; Claude Code 584,109 B, Codex 572,433 B, Cursor
// 571,827 B). The ceiling
// is core run plus 2 KiB.
// codex-stamps (#994, 2026-11-26, Bun 1.4.5, on 840256ab): a Codex call's stamp filed under the
// calling thread (hooks/handle.ts stampKey) and the stamp layout shared with the Codex launcher
// (hooks/stamp-hint.ts) take core run from 590,752 B to 591,297 B (+545 B; Claude Code 584,653 B,
// Codex 572,977 B, Cursor 572,371 B). The ceiling is core run plus 2 KiB.
// workspace-origin-match (#1018, 2026-12-02, Bun 1.4.5, on f5daa0fb): a checkout no glob covers
// resolves by its origin's `remotes` claim (whole repository before owner/*, host-less owner/* on
// vcs.host or the provider's forge), and such a match caps every target its entry does not claim
// at the defaults, judging an untargeted call by the remote a push uses; core run 592,885 B ->
// 594,318 B (+1,433 B; Claude Code 587,731 B, Codex 574,427 B, Cursor 573,878 B). The ceiling is
// core run plus 2 KiB.
// steer-raw-gh (#1014, #1027, 2026-12-02, Bun 1.4.5, on 4c6f886c): raw `gh pr ready|merge|edit` and
// `glab mr merge|update` denied with the faithful `workit pr` call (the flag map, the -R/URL repository
// match), `gh api`/`glab api` ref writes denied like a push, and the first-push and root-commit hints
// take core run from 594,318 B to 600,611 B (+6,293 B; Claude Code 594,022 B, Codex 580,718 B, Cursor 580,169 B). The ceiling
// is core run plus 2 KiB. Its fix round (repositories/<id> and `graphql?…` endpoints, GitLab GraphQL ref
// mutations, branch-protection and default-branch writes, the certain-ref rule, retries that keep only a
// plain `$NAME` written expandable) takes core run to 603,585 B (+2,974 B; Claude Code 596,996 B, Codex 583,693 B, Cursor
// 583,144 B); the ceiling is core run plus 2 KiB. Its recheck round (deleteRef/updateRef by id never
// certain, `?default_branch=` parameters, JSON stdin bodies, unreadable GraphQL documents, more settings
// paths) takes core run to 605,945 B (+2,360 B; Claude Code 599,356 B, Codex 586,053 B, Cursor 585,504 B);
// the ceiling is core run plus 2 KiB.
// Rebased onto main after retry-as-faithful (#1020) landed (2026-12-02, Bun 1.4.5): both changes
// together take core run to 613,239 B. The ceiling is core run plus 2 KiB.
// Rebased onto main after the release-notes gate (#1030) landed (2026-12-02, Bun 1.4.5): core run
// 615,194 B. The ceiling is core run plus 2 KiB.
// auto-mode-cwd (#1013, 2026-12-02, Bun 1.4.5, on f66b93bc): a denied inline call's one plain
// unblock (InlineCall `first`, sub-verb before --cwd, no cd chain) takes core run from 615,194 B to
// 615,677 B (+483 B; Claude Code 609,085 B, Codex 593,651 B, Cursor 593,102 B). The ceiling is
// core run plus 2 KiB.
// confine-cut (#1048, 2026-12-08, Bun 1.4.4): confinement keeps only its incident-backed denies, so
// the judge git allowlist (#864), the Windows read allowlists (#880), the loader placeholders and the
// unknown-target retries leave the bundle. Core run 617,621 B -> 587,403 B (-30,218 B; Claude Code
// 580,809 B, Codex 565,253 B, Cursor 564,704 B). The ceiling ratchets down to core run plus 2 KiB.
// exit-status (#1048, 2026-12-08, Bun 1.4.4): the exit-pipe deny (#912) leaves every hook bundle; the
// exit-code verbs' last stderr line replaces it. Core run 587,403 B -> 583,456 B (-3,947 B; Claude
// Code 576,862 B, Codex 559,807 B, Cursor 559,258 B). The ceiling ratchets down to core run plus 2 KiB.
// Step 3 (#1050, 2026-12-08, Bun 1.4.5 in CI): the readiness reducer (#1082), the merge gate on it
// (#1085) and the never-reported-checks override with its inline ask (#1086) take core run to
// 585,767 B. The ceiling is core run plus 2 KiB.
// fs-safe-0.29 (2026-12-09, Bun 1.4.5): @openclaw/fs-safe 0.9.0 -> 0.29.0. Its
// `/file-lock` export (acquireFileLockSync in core/task-read.ts) now carries the root-backed sync
// lock (root-path, sidecar-lock-*, file-lock-sync-root-*: ~107 KB minified), and no narrower subpath
// exports the sync lock. The user decided to take 0.29 and raise the ceiling (2026-12-09). Core run
// 576,172 B -> 673,648 B (+97,476 B), Claude Code 575,001 B -> 672,477 B, Codex 556,000 B ->
// 653,491 B, both on 888b3c91; on 4a52992 (after #1160) 673,636 B, 672,465 B and 653,479 B. The
// ceiling is core run plus ~3%, rounded to 694,000 B.
// #1204 S2 (2026-12-16, Bun 1.4.5, on 8e170c2): the ledger guard reads effectsOf, the one shell-effects
// resolver (~19.6 KB minified), next to the parsers it replaces. Core run 680,006 B -> 700,137 B
// (+20,131 B). The user raised the ceiling to 720,000 B for S2 and S3 (decision 83114f17).
// S4 (one wrapper table, one effects module): core run 705,528 B -> 704,620 B. The guards' own walks
// still decide allow/deny, and the 107 KB fs-safe sync lock stays (a hook read can adopt an old local
// store under it), so the ceiling stays until S5 moves the guards onto effectsOf, deletes their walks,
// and must bring core run under 700,000 B with this back at 700_000 (decision 1825103e).
// Guards read literals (#1204, 2026-12-23, Bun 1.4.5): the git guard's own literal reader, and
// confinement on the paths a command writes, drop the inline-code, archive and Windows-script
// readers. Core run 664,398 B -> 646,888 B (-17,510 B; Claude Code 663,227 -> 645,717, Codex
// 643,359 -> 625,870).
// On 8cc8720, with what merged meanwhile (the review lane's risk reader, #1292, is the largest):
// core run 668,464 B, so the ceiling is 676,000 B.
// What waits for the person (#1323, 2026-12-23, Bun 1.4.5): the reader of lists and sentences, their
// rows, the note at the prompt and the masking of prose take core run from 674,827 B to 693,963 B
// (+19,136 B). The ceiling is core run plus 2 KiB.
// The catch-up shows by itself (2026-12-24, Bun 1.4.5): its builder, the words of three languages and
// the reader of the check leases take core run from 692,706 B to 723,265 B (+30,559 B). The process
// registry stays out: it is SQLite, and a busy one held a prompt for 5 s. The ceiling is core run
// plus 2 KiB.
// A compaction saves and gives back (2026-12-24, Bun 1.4.5): what it asks for, the reader of the
// answer, the kept notes and the agent's recap (catch-up-agent.ts, until now the CLI's alone) take core
// run from 723,565 B to 735,678 B (+12,113 B). The ceiling is core run plus 2 KiB.
// "I am away" (2026-12-24, Bun 1.4.5): its state, the line, the parked question, the next free piece and
// the stop that goes on (hooks/away.ts, catch-up-away.ts), and what the catch-up shows of them take core run
// from 737,511 B to 746,488 B (+8,977 B). The ceiling is core run plus 2 KiB.
// What the review of #1352 left (2026-12-24, Bun 1.4.5): the end that an agent called and the count of
// the stops, both for the machine, take core run from 748,288 B to 748,925 B (+637 B). The ceiling is
// core run plus 2 KiB.
// Only what asks the person is a guess (2026-12-24, Bun 1.4.5): the clauses, quotes and waits that the
// reader of sentences tells apart, in three languages, take core run from 749,833 B to 752,056 B
// (+2,223 B). The ceiling is core run plus 2 KiB.
// An answered question no longer waits (2026-12-24, Bun 1.4.5): what a list leaves out after the person
// wrote, the rule for older rows, the note that names it once and the Markdown marks taken off for the
// person take core run from 753,073 B to 756,614 B (+3,541 B). The ceiling is core run plus 2 KiB.
// An answer that was cut is one with its rest (2026-12-24, Bun 1.4.5): joining the two and leaving out
// the part of an item at the cut take core run from 758,508 B to 759,001 B (+493 B). The ceiling is
// core run plus 2 KiB.
// One question in new words is one item (2026-12-24, Bun 1.4.5): the likeness of two asks in three
// languages (hooks/needs-likeness.ts) and an item's place in the next list take core run from
// 760,014 B to 764,444 B (+4,430 B). The ceiling is that plus 2 KiB; a stricter likeness and the
// merge gate's rule for what ends a failed review stayed under it.
// What waits is said once (2026-12-24, Bun 1.4.5): the mark of a session, both texts of the rule, the
// `Settled:` line and the note that names an item once take core run to 776,419 B. The ceiling is core
// run plus 2 KiB.
// After a compaction (#1365, 2026-12-24, Bun 1.4.5): what is open whatever its age, what the host has at
// work, and a count of what does not fit (catch-up-agent.ts), and the free slices in a module of their
// own take core run from 764,444 B to 767,687 B (+3,243 B). The ceiling is that plus 2 KiB.
// #1369 and #1371 (2026-12-24, Bun 1.4.5) together take core run to 781,013 B. The ceiling is
// core run plus 2 KiB.
// A usage limit ends when it is over (2026-12-24, Bun 1.4.5): what a limit covers, read from its text,
// the answers that end a mark, read from the transcripts, and the spawn that tries a marked model take
// core run from 763,830 B to 768,104 B (+4,274 B). The ceiling is that plus 2 KiB.
// More plans' limits are read (2026-12-24, Bun 1.4.5): Claude Code past its plan, ChatGPT's plan, resets
// by day and by ISO time, the free or paid models of a provider and the next model of a failed try take
// core run to 770,687 B (+2,583 B). The ceiling is that plus 2 KiB.
// #1369, #1371 and #1373 (2026-12-24, Bun 1.4.5) together take core run to 788,480 B. The ceiling is
// core run plus 2 KiB.
// #1369, #1371, #1373 and #1372 (2026-12-24, Bun 1.4.5) together take core run to 789,838 B. The ceiling is
// core run plus 2 KiB.
// What the person asks for is taken down (2026-12-24, Bun 1.4.5): only Claude Code's bundle has it
// (hooks/requests.ts, for its mod), which takes that from 760,162 B to 781,504 B (+21,342 B). The ceiling is that
// plus 2 KiB.
// All five (#1369, #1371, #1373, #1372 and #1375, 2026-12-24, Bun 1.4.5) together take Claude Code's bundle,
// now the largest, to 807,376 B and core run to 793,802 B. The ceiling is the largest plus 2 KiB.
// What only the mod asks has files of its own (dist/catch-up.js, dist/requests.js; 2026-12-25, Bun 1.4.5):
// Claude Code's bundle goes from 808,026 B to 790,973 B, and core run, now the largest, is 794,256 B.
// The ceiling ratchets down to that plus 2 KiB.
// What waits in other sessions (2026-12-25, Bun 1.4.5): who typed where, the line in three languages, and a
// session's own questions after another window showed the catch-up take core run to 796,928 B (+2,672 B). The
// ceiling is that plus 2 KiB. With the last heads of the five and what tells each question in one window
// alone, core run is 797,970 B; the ceiling is that plus 2 KiB.
// The mask tells a value from a word that describes (2026-12-25, Bun 1.4.5): its rule and the describing
// words of three languages (forge/redact.ts) take core run to 806,849 B (+8,879 B). The ceiling is that plus 2 KiB.
// What Workit sends out is read for secrets (2026-12-25, Bun 1.4.5): the forge and YouTrack writes
// (forge/outgoing.ts) take core run from 806,849 B to 809,775 B (+2,926 B). The ceiling is that plus 2 KiB.
// The facts of the recap (2026-12-25, Bun 1.4.5): what was worked on last, here and in other repositories
// (catch-up-elsewhere.ts), take core run from 809,775 B to 813,407 B (+3,632 B). The ceiling is that plus 2 KiB.
// `off` advises no other model (#1390, 2026-12-25, Bun 1.4.5): a limit in our own words, and the role of a dead
// worker with the room its models have, take core run from 813,407 B to 816,206 B (+2,799 B). The ceiling is that plus 2 KiB.
// What the person does themselves (#1396, 2026-12-25, Bun 1.4.5): that state and its day, and the hint for a command or
// path that they answered (hooks/needs-code.ts), take core run from 816,206 B to 821,175 B (+4,969 B). The ceiling is
// that plus 2 KiB.
// A helper that died (#1387, 2026-12-25, Bun 1.4.5): its row, the start that takes it up and Claude Code's agents
// (hooks/helper-failed.ts, hooks/helper-agents.ts) take core run from 821,175 B to 827,903 B (+6,728 B). The ceiling
// is that plus 2 KiB.
// A stopped git call is no empty answer (#1412, 2026-12-25, Bun 1.4.5): the one runner with its budget (git/run.ts)
// and what a guard answers without git (hooks/git-stopped.ts) take core run from 828,782 B (with #1415) to
// 830,747 B (+1,965 B). The ceiling is that plus 2 KiB.
// A helper that was stopped (2026-12-25, Bun 1.4.5): its rows, who is at work on a branch by the host's stamps, and
// Claude Code's agents that end without a hook (hooks/helper-runs.ts, catch-up-helpers.ts) take core run from
// 831,544 B to 835,090 B (+3,546 B). The ceiling is that plus 2 KiB.
// A helper that has finished (#1429, 2026-12-26, Bun 1.4.5): what it has at work beside its own run, and where a new
// agent works (catch-up-helpers.ts, hooks/helper-agents.ts), take core run from 836,481 B to 838,309 B (+1,828 B).
// The ceiling is that plus 2 KiB.
// Native Antigravity & T3 Code adapter (#1436, 2026-12-26, Bun 1.4.5): hosts/antigravity.ts and
// hosts/antigravity-descriptor.ts take core run from 838,309 B to 850,332 B (+12,023 B; T3 SQLite
// stays out of core hooks). The ceiling is that plus 2 KiB.
// The catch-up as a card in T3 Code (#1563, 2026-12-31, Bun 1.5.0): hooks/catch-up-thread.ts with the words of
// the page takes core run from 851,079 B to 856,345 B (+5,266 B). The ceiling is that plus 2 KiB.
// The agent says it in an app that draws nothing (#1563, 2027-01-01, Bun 1.5.0): hooks/catch-up-say.ts and T3 Code's
// wrapping of a message take core run from 856,345 B to 859,991 B (+3,646 B). The ceiling is that plus 2 KiB.
// What the review of it asked for (#1580, 2027-01-01, Bun 1.5.0): all that T3 Code writes around a message, the line after
// three tries and `agy -p` take core run from 861,265 B to 862,352 B (+1,087 B). The ceiling is that plus 2 KiB.
// The notice of old notes, and the line on packed folders for a session that comes back (#1545, 2027-01-01, Bun 1.5.0):
// hooks/old-notes-told.ts and core/old-notes-back.ts take core run from 863,381 B to 867,460 B (+4,079 B). The ceiling
// is that plus 2 KiB.
// The write guard reads more commands, a long one in time (2027-01-01, Bun 1.5.0): hooks/write-gate.ts and its
// readers take core run from 862,352 B to 869,532 B (+7,180 B). The ceiling is that plus 2 KiB.
// An agent's write to the host's settings that steers its hooks (2027-01-01, Bun 1.5.0): hooks/settings-env.ts takes
// core run from 869,532 B to 871,238 B (+1,706 B). The ceiling is that plus 2 KiB.
// The values a command sets to plain text (2027-01-01, Bun 1.5.0): hooks/known-values.ts takes core run
// from 871,258 B to 875,159 B (+3,901 B), with what joins the compiled program. The ceiling is that plus 2 KiB.
// The guards together with the notice of old notes (2027-01-01, Bun 1.5.0): core run is 879,458 B. The ceiling is
// that plus 2 KiB.
const BUDGET = 881_500;
const PINNED_BUN = (
  JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { packageManager?: string }
).packageManager?.replace(/^bun@/, "");
const sizeCheckApplies = Bun.version === PINNED_BUN;
// The task store's write side: hooks only read (core/task-read.ts, #807). Classic zod and its
// JSON Schema emitter: hook-loaded schemas import zod from core/zod-mini.ts. tree-sitter: the
// shell-parser oracles are test-only (#1235; ~2 MB of wasm per dialect). ytrack-guard: lazy-loaded
// as its own chunk only on YouTrack-configured workspaces.
const FORBIDDEN =
  /\/(doctor|setup|setup-state|uninstall|host-install|init)\.ts$|\/src\/core\.ts$|\/core\/task-store\.ts$|\/hooks\/ytrack-guard\.ts$|\/zod\/v4\/(classic\/|core\/(to-json-schema|json-schema-processors|json-schema-generator)\.js$)|\/node_modules\/(web-tree-sitter|tree-sitter-[^/]+)\//;

// #1235: tree-sitter and its grammars are dev-only test oracles (shell-oracle.ts). No package
// source imports them and no package depends on them, so no hook, plugin or CLI ships them.
const ORACLE_PACKAGES = /^(?:web-tree-sitter|tree-sitter-[\w-]+)$/;
const ORACLE_IMPORT =
  /\b(?:from|import|require)\s*\(?\s*["'](?:web-tree-sitter|tree-sitter-[\w-]+)["'/]/;

test("no package source imports tree-sitter and no package depends on it", () => {
  const sources = [...new Bun.Glob("packages/*/src/**/*.{ts,tsx,mts,js}").scanSync({ cwd: ROOT })];
  expect(sources.length).toBeGreaterThan(100);
  expect(
    sources.filter((file) => ORACLE_IMPORT.test(readFileSync(path.join(ROOT, file), "utf8"))),
  ).toEqual([]);
  const manifests = [...new Bun.Glob("packages/*/package.json").scanSync({ cwd: ROOT })];
  expect(manifests.length).toBeGreaterThan(3);
  const depending = manifests.flatMap((file) => {
    const manifest = JSON.parse(readFileSync(path.join(ROOT, file), "utf8")) as Record<
      string,
      unknown
    >;
    return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap(
      (field) =>
        Object.keys((manifest[field] as Record<string, string> | undefined) ?? {})
          .filter((name) => ORACLE_PACKAGES.test(name))
          .map((name) => `${file}: ${field}.${name}`),
    );
  });
  expect(depending).toEqual([]);
});

test("a hook bundle loads no doctor/setup modules, the core barrel, the task store's write side or classic zod, within its size budget", () => {
  const out = mkdtempSync(path.join(tmpdir(), "workit-hook-bundle-"));
  try {
    for (const [index, entry] of HOOK_ENTRIES.entries()) {
      const metafile = path.join(out, `meta-${index}.json`);
      const outfile = path.join(out, `bundle-${index}.js`);
      const built = spawnSync(
        process.execPath,
        [
          "build",
          path.join(ROOT, entry),
          "--target",
          "node",
          "--minify",
          "--outfile",
          outfile,
          `--metafile=${metafile}`,
        ],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(built.status, built.stderr).toBe(0);
      const inputs = Object.keys(JSON.parse(readFileSync(metafile, "utf8")).inputs).map((input) =>
        input.replaceAll("\\", "/"),
      );
      expect(
        inputs.some((input) => input.includes("workit-core/src/hooks/handle.ts")),
        entry,
      ).toBe(true);
      expect(
        inputs.filter((input) => FORBIDDEN.test(input)),
        entry,
      ).toEqual([]);
      const size = statSync(outfile).size;
      // Printed so a PR sees how much room its hook change leaves.
      console.log(
        `hook bundle ${entry}: ${size} B, ${BUDGET - size} B under ${BUDGET} (Bun ${Bun.version}${sizeCheckApplies ? "" : `, unpinned; the budget applies on ${PINNED_BUN}`})`,
      );
      if (sizeCheckApplies) expect(size, entry).toBeLessThanOrEqual(BUDGET);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// S18: setup/doctor/upgrade/uninstall/host-install live in the CLI package
// (src/admin), so no host plugin or MCP server may bundle them either.
const PLUGIN_ENTRIES = [
  "packages/workit-opencode/src/index.ts",
  "packages/workit-mcp/src/index.ts",
];
const ADMIN =
  /\/workit-cli\/src\/admin\/|\/(doctor|setup|setup-state|uninstall|host-install|registration|detect-hosts)\.ts$/;

test("a host plugin or MCP bundle loads no setup/doctor/admin modules", () => {
  const out = mkdtempSync(path.join(tmpdir(), "workit-plugin-bundle-"));
  try {
    for (const [index, entry] of PLUGIN_ENTRIES.entries()) {
      const metafile = path.join(out, `meta-${index}.json`);
      const built = spawnSync(
        process.execPath,
        [
          "build",
          path.join(ROOT, entry),
          "--target",
          "node",
          "--outfile",
          path.join(out, `bundle-${index}.js`),
          `--metafile=${metafile}`,
        ],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(built.status, built.stderr).toBe(0);
      const inputs = Object.keys(JSON.parse(readFileSync(metafile, "utf8")).inputs).map((input) =>
        input.replaceAll("\\", "/"),
      );
      expect(
        inputs.filter((input) => ADMIN.test(input)),
        entry,
      ).toEqual([]);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// Codex runs its hook on every tool call plus PostToolUse after every shell
// call. The entry answers the calls that cannot matter (shell commands with
// no git/gh/glab, no `workit` call and no heavy word (core/heavy-words.ts),
// PostToolUse without a commit) before the runtime chunk loads, so
// it must stay a few hundred bytes; the runtime still answers the rest.
test("the Codex hook entry stays tiny and loads the runtime only for git/gh/glab and maybe-heavy commands", () => {
  const out = mkdtempSync(path.join(tmpdir(), "workit-codex-entry-"));
  try {
    const built = spawnSync(
      process.execPath,
      [path.join(ROOT, "packages/workit-codex/scripts/build.ts"), out],
      { cwd: ROOT, encoding: "utf8" },
    );
    expect(built.status, built.stderr).toBe(0);
    const entry = path.join(out, "dist", "workit-hook.js");
    // A Workit ceiling, not a Codex limit: 2026-11-12 (#818) the entry sends the
    // registry guard writes that name the approvals or state dir, a glob, an env var,
    // a hard link or a symlink, a quoted marker, and script runs (after a wrapper
    // too); 5,186 B measured, plus 256 B. 2026-11-12 (#780): it also sends a ytrack command
    // word, past wrappers and runners, and keeps a mere mention quiet; 5,508 B, plus 256 B.
    // 2026-11-19 (#777): `feedback` joins the user-only words; 5,770 B, plus 256 B.
    // 2026-11-26 (#994, Bun 1.4.5): every plain `workit` call and an identity or state
    // variable change go to the runtime, and PostToolUse drops a finished call's stamps,
    // through core hooks/stamp-hint.ts; 5,864 B -> 6,098 B, plus 256 B.
    // 2026-12-27 (#1254): opt-in `WORKIT_NATIVE_HOOK=1` lazy dynamic import of
    // core/native-bin.ts (native-bin itself stays in a separate lazy chunk); 6,681 B, plus 256 B.
    expect(statSync(entry).size).toBeLessThanOrEqual(6_937);
    const repo = path.join(out, "repo");
    spawnSync("git", ["init", "-q", "-b", "feature/x", repo]);
    mkdirSync(path.join(repo, ".git", "workit"));
    const run = (payload: Record<string, unknown>) =>
      JSON.parse(
        spawnSync("node", [entry], {
          input: JSON.stringify({ session_id: "t-1", cwd: repo, tool_name: "Bash", ...payload }),
          encoding: "utf8",
        }).stdout,
      );
    expect(
      run({ hook_event_name: "PostToolUse", tool_input: { command: "ls" }, tool_response: "" }),
    ).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse" } });
    expect(run({ hook_event_name: "PreToolUse", tool_input: { command: "ls -la" } })).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse" },
    });
    expect(
      run({ hook_event_name: "PreToolUse", tool_input: { command: "gh pr merge 3" } }),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
