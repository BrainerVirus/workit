# Verification: checks, verdicts, test audit

Workit separates what an agent *says* from what the CLI *observed*. Only
observed evidence satisfies a gate, and only a session other than the author's
can verify a change.

## `workit check`: observed evidence

```bash
workit check test                       # run the configured "test" check
workit check --name test -- bun test    # same, if argv is exactly the configured command
workit check -- bun test src/foo.test.ts   # ad-hoc: recorded, never satisfies a gate
workit check --list                     # configured checks and groups (also bare `workit check`)
```

The command runs without a shell (unless `--shell -- "<cmd>"`) and records exit
code, duration, HEAD, worktree tree key and patch-id as `observer: workit_cli`
evidence. The exit code is the command's, except that `--timeout <s>` kills
the whole process tree and exits 4 (`--json`: `"code": "failed"` with
`data.timedOut`) and a run you interrupt exits 128 plus the signal. It prints only the last 60 lines of the output (a failure's
tail, never its head). stdout and stderr arrive on separate pipes, so the
child's last 10 stderr lines are shown after the tail when the merged log
holds them earlier, and a failing run also lists up to 15 failing-test or
error lines (`(fail) name`, `FAIL`, `✗`, `error:`) from the omitted head. It
ends with one summary line with the check name, exit code,
duration, `warnings: N` when the output has tool warning lines (a green check can still carry findings; `data.warnings` in JSON) and `log: <path>` to the full redacted log; `--full` streams the whole
output as it runs instead.

An ad-hoc run under a configured name (`--name test -- <other cmd>`) says
before it runs that it will not satisfy that name's gate.

Configured checks come from `.workit/checks.json`. `.workit/` holds only
team config you commit (`checks.json`, `risk-paths`); Workit keeps its own
per-clone files in `.git/workit/` (`workit dir plans` and its other kinds print
where):

```json
{ "checks": { "test": "bun test", "lint": "bun run lint" }, "gates": { "testing": "test" } }
```

Without it, Workit detects defaults: package.json `test`/`lint`/`typecheck`/
`check` scripts as `<pm> run <script>`, `go test ./...`, `cargo test`,
`pytest`, `make test`. A check is stale once the worktree changes, or if the
check itself changed it.

A linked worktree (a `workit fanout worktree create` slice, an agent's
worktree) without its own `.workit/checks.json` (the file is not committed
yet) reads the main checkout's, and runs the commands from the worktree.

A root `workit.checks.json` from older versions is still read when
`.workit/checks.json` is absent, and `workit check` prints a one-line `note:`
that it moved. `.workit/checks.json` wins when both exist. `workit doctor` lists
the legacy file, and `workit doctor --fix` moves it into `.workit/`.

### Heavy commands and the lease

Heavy work (tests, builds, installs, image builds) shares one
machine-wide lease (the named checks `lint`, `typecheck` and `format` are light
and skip it), so parallel agents cannot exhaust the machine's memory and
CPU ([checks guide](checks.md#the-heavy-check-lease)). Run heavy
commands through `workit check`, never with a hand-made `flock`:

```bash
workit check test                    # test, build and packaging take the lease
workit check --heavy -- npx jest     # an ad-hoc heavy command
workit lock run -- npx jest          # the same lease, without a check record
workit check --name fmt -- npx oxfmt src/a.ts   # light: a formatter, one linter or one test file takes no lease
workit lock status                   # who holds the lease, who waits, which holder looks stuck?
workit lock reap                     # free a stuck? holder's slot (or: workit lock reap <pid|session|dir>)
workit lock cancel                   # drop this session's queued checks (or: <pid|session|dir>)
workit lock wait                     # wait for a free slot without taking it (re-queues once at resources.wait)
workit lock wait --timeout 300       # the same, with one hard bound
workit check test --no-lease --reason "machine idle, bisecting a hang"
workit check test --wait 45m         # waits its turn (default 30 min, then once more); --no-wait exits 4 at once
```

The shell hook catches the raw form, after every other Workit gate (branch
policy, raw git, the before-write and live-session gates) passed on it. Those
gates also judge what `workit check … -- <cmd>` runs, so wrapping a command
never gets it past them.

A freed slot wakes the queue at once: a release ends every waiter's poll
sleep, and each waiter takes the lowest free slot its own workspace's
`resources.slots` allows, so a waiter limited to fewer slots never holds back
one that can use the free slot. A holder killed outright is reclaimed on the
next poll.

- **One heavy command** (`npx jest`, `npm run test:ci`, `cargo test`, `docker
  build`, also behind `flock`, `nice`, `env`, `timeout` or `bash -c '<one
  command>'`) runs as `workit check --heavy -- <cmd>` on Claude Code and OpenCode.
  Redirects and one trailing `| grep …` stay outside the wrapped
  command; a trailing `[2>&1] | tail|head …` is dropped, since piped the
  check's exit code would be the filter's, and a stdout file it wrote stays
  (`bun test | tail -50 > out.txt` runs as `workit check --heavy -- bun test
  > out.txt`). A busy lease queues the command, shortest measured run first
  ([checks guide](checks.md#the-heavy-check-lease)); run a long
  check in the background, since the shell tool's own timeout can end a
  foreground wait. The rewrite uses only flags every supported CLI accepts.
  Codex does not rewrite a command, and Claude Code in auto mode
  refuses a call a hook changed, so there the hook denies it and names that
  exact command (`Retry as: workit check --heavy -- <cmd>`).
- **A chain with heavy parts** (`git status && make test && touch x`, `cd web
  && npm test`, a pipe into anything but one trailing filter) is denied on
  every host. The reason names
  each heavy part's lease command (`workit check --heavy -- make test`); run
  the other parts as their own commands. The hook never wraps a chain in `bash
  -c`.
- **A host rule decides first.** If a host deny or ask rule names the heavy
  command, or the only allow that would cover the wrapper is one for `workit`,
  the command runs as typed, outside the lease, with no note. Wrapping
  must never change what the host would have done with it.
- **Dev servers** (`npm run dev`, `start`, `serve`, `vite`, `next dev`,
  storybook, `docker compose up` without `-d`) are routed the same way to
  `workit run --bg -- <cmd>` ([background processes](processes.md)), or
  denied naming that command where the host cannot rewrite.
- **A failure survives a pipe.** A Workit verb whose exit code is its answer
  (`check`, `ci wait`, `pr merge`, `release …`, `verify-delivery`) ends a
  non-zero exit with one stderr line naming the verb and the code
  (`workit: error: ci wait did not end green (failed, exit 1)`), `--json`
  included, so `| tail` or `| head` on stdout cannot hide a red or refused
  call. The pipe itself is not denied.
- **Not gated:** watch modes (`--watch`, `tsc -w`) and any command outside a
  git checkout.

The catalog is built in (`workit lock heavy list`). To add a command, use
`workit lock heavy add 'mvn verify'` (machine-wide, under the state dir), or
list it in the repo's checks config under `resources.heavyCommands`. A
pattern is words matched as a prefix of the command line, with `*` inside a
word matching anything (`task test:*`). `workit lock heavy test -- <cmd>` says
whether the hook gates a command. The hook leaves commands alone when no
`workit` is on PATH, and `WORKIT_HEAVY_GATE=0` in the host's environment turns
the gate off for that host. `--no-lease` needs `--reason`, recorded on the run
as `noLease`.

#### Stuck holders, cancelled waits, fairness

Queue order, `stuck?` holders, `workit lock reap` and `cancel`, and what a
check that gave up waiting reports are in
[the heavy-check lease](checks.md#the-heavy-check-lease).

## `workit ledger`: decisions, rulings, verdicts

The ledger is a repo-wide, append-only record shared by all worktrees.

```bash
workit ledger decision "Use SQLite for the cache" --why "single-process, no server"
workit ledger ruling "Skip Windows for now" --why "no users" --cost-if-wrong "port later"
workit ledger verdict verified --head 1a2b3c4d5e6f --how "workit check test; drove the CLI" --kind live --capture .workit-scratch/run.log
workit ledger verdict              # current and accepted verdicts for this branch
workit ledger check [--pr <n>]     # verified, self-reviewed or unreviewed?
workit ledger decision "Keep the flag off" --by decider --why "reversible" --view "A: on" --view "B: off"  # a tie-breaker agent's call: never the user's answer, never a verdict
workit ledger list --type decision
workit ledger verify-integrity     # rows the CLI did not write, or that changed since
```

Verdict results: `verified`, `tests-verified`, `type-check-only` (passing) and
`blocked`, `failed`. Kinds: `unit`, `live`, `perf`, `review`.
`type-check-only` never proves a behavior change and never satisfies a merge.

**A live verdict carries its proof.** An independent `verified --kind live`
names what was observed: `--capture <file>` (repeatable) stores a log,
screenshot or HTTP transcript with the verdict, under
`<store>/blobs/captures/<sha256><ext>` (a text capture is redacted like a check
log; at most 5 MB per file), and the row lists each as
`captures: [{digest, ref, name, bytes}]` keyed to its head. Or `--evidence
<evidence id>` cites a passing `workit check` run on that head: the evidence id
the check printed (`evidence <id> on task …`), recorded as the ledger check row
it observed, or that row's id. With neither,
the verdict is refused `capture_missing`. A relative `--capture` path is read
from the `--cwd` checkout. `tests-verified`, `--kind unit` and `review`, and
`failed` or `blocked`, need only the check evidence below. `workit gc` prunes
captures with the check logs (newest 200, 30 days, 256 MB); the row keeps each
digest. Every verified verdict also names, per configured check, the run it
relied on: `checkEvidence: [{name, status, via, rowId, logDigest}]` (`rowId`
and `logDigest` for a local run, none when green CI covered it).

**What a judged task needs** (`workit policy assess --judge risk=… behavior=…
product-choice=… plan=…`, or the flat `workit_policy` tool fields):

| Judgment | Needed |
| --- | --- |
| behavior change | an observed passing `workit check test` on the final tree |
| risk `normal`, under the default `verification: "proportional"` | the verdict the [review lane](#review-lanes) asks for, whatever the behavior-change judgment says: the diff decides (lane `none` needs none) |
| behavior change, risk `normal`, under `verification: "self"` or `"independent"` | under `self` the author's own (`workit ledger verdict tests-verified --self --how …`), labelled **self-reviewed** in `ledger check` and `pr status`, never verified (it warns when no passing `workit check test` was observed on the head); under `verification: "independent"` ([grants](grants.md)) a verdict from a non-author session |
| risk `high` | an independent `verified` verdict of kind `live`, and a plan before code is written |
| open product choice | the user's answer recorded (`workit ledger decision "<choice>" --why "<reason>"`) before code is written |
| plan needed | the plan written, then cited: `workit policy assess --ref <path>` (an approved limitation waives it) |

### Review lanes

Under `verification: "proportional"` (the default when a workspace sets none)
Workit computes a review lane from the diff of the branch against its base
(`packages/workit-core/src/core/policy/lane.ts`, thresholds in
`LANE_THRESHOLDS`). `workit pr status` (`verdict.lane` in `--json`) and
`workit policy assess` (`lane`) show it with the reason.

| Lane | When | Needs |
| --- | --- | --- |
| `none` | only docs (`.md`, `.mdx`, `.rst`, `.adoc` outside agent instructions, or a bare `LICENSE`/`CHANGELOG`; a `.txt` such as `requirements.txt` or `CMakeLists.txt` is behavior), comment, whitespace or formatting edits, or generated copies (`linguist-generated` in the base revision's `.gitattributes`) | no verdict |
| `self` | at most 100 changed lines in at most 5 behavior files, no risk path, no [risk signal](#risk-read-from-the-changed-code), no lockfile or binary; only text, layout or images; or a [dependency bump](#additive-workflow-edits-and-dependency-bumps) | the author's own `--self` verdict (or an independent one); a dependency bump also needs green CI on the head |
| `focused` | more than 100 lines, more than 5 behavior files, one kind of risk signal, or a lockfile or binary change (an image or font is not one) | an accepted non-author verdict |
| `full` | 500+ lines, any file on a risk path, a login or permission signal, two kinds of risk signal, or a high-risk judgment | an accepted non-author verdict (a high-risk judgment still asks a `live` one at task close) |

Lines count code, tests and agent instructions (`SKILL.md`, `AGENTS.md`,
`CLAUDE.md`, `GEMINI.md`, `skills/`, `agents/`, `commands/`, `rules/`, `prompts/`);
lockfiles count as a behavior change but never toward size. A diff Workit
cannot read reads as `focused`. The lane gates `workit pr merge`, `workit
stack land`, the Stop hook and the task's `verdict:lane` requirement alike.

The lane fails closed: when Workit is unsure a file is docs, a comment or
formatting, it counts as a behavior change.

- **Docs** are told by extension only: code under `docs/` or in a
  `generated/` folder is code.
- **Comments and formatting** are told by reading each whole file on both
  sides with its strings, template literals and block comments, for
  TypeScript and JavaScript (not JSX), Java, Kotlin, Scala, Swift, Dart,
  Groovy, Go, CSS, SCSS, LESS, Python, TOML and markup without scripts.
  Directive comments (`@ts-ignore`, `eslint-disable`, `noqa`, `//go:build`
  and the like), shebangs and whitespace inside strings are code. A file
  with a lone carriage return, U+2028 or U+2029 (CRLF is fine) is read like
  a binary: never cosmetic, so the lane is at least `focused`.
- **Documented limits.** The C family (C, C++, Objective-C, C#), Rust, SQL,
  shell, Ruby, YAML and every other type without a lexer keep their
  comments: only trailing whitespace is cosmetic there. Where a lexer
  exists, a few constructs are read as behavior rather than guessed at:
  Python f-strings with a nested string inside `{}`, an unquoted CSS
  `url(`, and a JavaScript `/` after `)` with another `/` later on the line.
- **Generated copies** come only from the `.gitattributes` files of the base
  revision (the fork point), never `.git/info/attributes`, a global
  attributes file or the change itself.
- **Risk paths** are decided first and override every other kind: a
  comment-only, generated, docs or lockfile change on a risk path is still
  `full` (one exception: a component whose change is proven
  [text-only](#risk-read-from-the-changed-code)). Built in: a path part such as `auth`, `security`, `secret`, `gate`,
  `policy`, `hooks`, `release`, `migrations` or `.github/workflows` (never a
  test or a doc), CI files, every `.gitattributes`, and `.workit/risk-paths`.

#### Risk read from the changed code

A file's name says little about its risk, so Workit also reads the added and
removed lines. The reason names the first line of each kind:
`the changed code touches authentication or permission: src/users.ts:2 (inside
login)`.

**One signal raises the lane.** A login or permission signal, or two different
kinds, makes it `full`; any other single kind makes it at least `focused`.

| Signal | Examples |
| --- | --- |
| authentication or permission | an identifier such as `isAdmin`, `checkPermission`, `jwt`, `@PreAuthorize`; a `/login` route; an `Authorization` or CORS header; SQL `GRANT`; a Kubernetes role; any changed line inside a function, class or route named for one |
| SQL | a query in a string, a raw query call, any statement in a `.sql` file |
| process or code execution | `spawn`, `exec`, `eval`, `shell: true`, `subprocess`, `exec.Command`, `innerHTML` |
| filesystem deletion or path | `rm`, `unlink`, `chmod`, `shutil.rmtree`, a path built from a request |
| crypto or secret | hashing and ciphers, `apiKey`, `rejectUnauthorized`, `verify=False`, a key literal |
| CI or release | a changed line of a pipeline, compose or `Dockerfile` |
| new dependency | a dependency added, or moved to another source, in `package.json`, `go.mod`, `Cargo.toml`, `pyproject.toml` or `requirements*.txt` |

Read by tokens, without a parser: TypeScript, JavaScript, Python, Java, Kotlin,
Go, SQL, YAML, Dockerfile, and the scripts of HTML, Vue and Svelte. Comments,
tests, docs and generated copies raise nothing. In any other language, or when
a rule misses, the lane is what the size and the path make it.

**Text-only lowers it.** A `.tsx`, `.jsx`, `.html` or `.vue` file changed only
in visible text, `class`, `title`, `alt`, `placeholder` and `aria-*` values, or
plain layout tags is lane `self` whatever its size, also under a folder such as
`hooks/` or `auth/`. So is a JSON file in a locale folder with the same keys and
placeholders. Workit compares both sides of the whole file with that text
removed: a changed handler, expression, link, input, script or comment beside
the label keeps the lane, and so does a file it cannot read with certainty. An
image or font, told by its bytes, is `self` too. A path in the repository's own
`.workit/risk-paths` never softens.

#### Additive workflow edits and dependency bumps

Two rules read a file's content on both sides and lower the lane. Each fails
closed: anything they cannot read, or any change outside what they allow,
keeps the lane above.

- **Additive workflow edit.** A `.github/workflows/*.yml` (or `.yaml`) change
  whose only differences append text to the end of a step's `run:` string,
  or of a command-named input (`lint_command`, `test-cmd`, `script`: a name
  ending in `command`, `commands`, `cmd` or `script`) of a job-level
  reusable workflow call (`jobs.<id>.uses` with `with:`), leaves the risk
  path. An action's inputs (`steps[].with`) and other inputs never grow:
  they are not known to be shell. Without a dependency bump the lane is then
  at least `focused` (never `self` or `none`); inside one it stays `self`.
  Both sides are parsed as YAML, never matched by line.

  The appended text must be one line of one or more `&& <command>`,
  `&& (<command>)` or `&& (<command> || echo "<text>")` (`|| true` too). A
  command is a name and its arguments, each a plain word (letters, digits,
  `_ . / : @ = + , -`) or a double-quoted text without `$`, a backtick or a
  backslash; the name is no shell word that changes what runs after it
  (`exit`, `set`, `trap`, `eval`, `exec`, `source`, `.`, `command`, `time`,
  `cd`, …, in any case). Every other character (`;`, `|`, `&`, `'`, `$`,
  `#`, `>`, `<`, `\`, `*`, `{`, a backtick) is refused wherever it stands,
  so `npm test || true`, `&& echo $'\'' || true #'`, `; curl … | sh` or
  `&& PATH=/tmp/x npm run x` stays `full`, as does a new line in a `run: |`
  block or text after a line ending in a backslash.

  A new `with:` input, a change to `permissions`, `secrets`, `on:`, a
  `uses:` ref, `environment:` or `if:`, a removed or added step or job, a
  comment-only edit, YAML this reader does not take (anchors, aliases, tags,
  several documents, a scalar across lines), a workflow named for a risk
  token (`release.yml`) or one listed in `.workit/risk-paths` stays `full`,
  and the full lane's reason names why:
  `touches a risk path: .github/workflows/ci.yml (changes permissions:
  (permissions.contents))`. GitLab CI (`.gitlab-ci.yml`) edits never soften.
  A softened edit's reason line reads
  `additive workflow edit: <file> (<what grew>)`.

  Documented limit: Workit reads the caller's file only. A called reusable
  workflow that pastes a command input into the middle of its own script
  (rather than running it as one step) may run later commands after the
  appended one fails; the `&&` grammar guarantees a failure of what ran
  before stops the appended command, not that the called workflow stops.
- **Dependency bump.** A diff limited to manifest version pins, lockfiles, a
  `CHANGELOG` and additive workflow edits is classified `dependency-bump`
  and lands on `self` (a 500+ line one stays `full`). Pins are read per
  manifest: `package.json` (an existing dependency's version range in
  `dependencies`, `devDependencies`, `peerDependencies` or
  `optionalDependencies`, plus new `scripts` entries that are not npm
  lifecycle, `pre`/`post` or `pnpm:` scripts and that no existing script
  runs by pattern: any `*` token in an existing script that matches the new
  name, whatever runs it (`run-s "lint:*"`, `concurrently npm:lint:*`;
  a leading `npm:`, `pnpm:`, `yarn:` or `bun:` is dropped), or a pnpm
  `/regex/` argument), `go.mod` (an existing `require`),
  `Cargo.toml` and `pyproject.toml` (a version in a dependency table or
  list, line for line). A new or removed dependency, a git, path, URL or
  `npm:` alias source, or any other field is no pin bump. Its evidence is
  green CI on the head: the author's `--self` verdict meets the gate only
  while the head's CI is passing (`pr status`, `pr merge` and `stack
  status`/`land` read it from the forge), and `pr status` prints
  `missing: green CI on the head (CI is pending)` until then. An accepted
  independent verdict meets it as always. `verdict.lane.classification` is
  `dependency-bump` in `--json`, and `reasons` names it. A pin bump with any
  other change (a source file, a README) is laned as before.
- **Workspace override (`additiveRiskPaths`).** When the user lists a risk
  path in the workspace's sealed
  [`additiveRiskPaths`](grants.md#additive-risk-paths), an edit to it that
  the additive workflow rule above reads as additive leaves the lane
  entirely: the PR lands on the lane of the rest of the diff, without the
  `focused` floor, so a small change with a guarded CI append takes the
  author's `--self` verdict, and an append alone needs none. The reasons end
  with `sealed additive edit: <file>`. An edit that is not purely additive
  stays `full` and says so; a file the repo's `.workit/risk-paths` lists
  never softens; a list the seal does not cover is ignored with the note
  `… is ignored: the seal is not valid`. `pr status`, `pr merge` and `stack
  land` read it; see the Stop hook note under set verdicts. Since "additive"
  is a shape rule, an append whose command or any argument is `curl`,
  `wget`, `npx`, `bunx`, `dlx`, `gh`, `push`, `publish` or `deploy` is never
  additive ([what you trust](grants.md#additive-risk-paths)).

#### Repo risk paths: `.workit/risk-paths`

A repository adds its own risk paths in `.workit/risk-paths`: one glob per
line (`**` spans directories, `*` and `?` stay within one, a bare directory
covers everything under it), `#` comments and blank lines skipped. Workit
reads it from the base revision only, so a change cannot remove an entry
to lower its own lane; entries only tighten. A change to the file is itself
a risk path, and it protects the next change, not the one that adds it.
Commit it with `git add .workit/risk-paths`. Older Workit made `.workit/`
self-ignoring (`.workit/.gitignore` of `*`, later `*` and `!risk-paths`); `workit
doctor --fix` and any command that writes config there remove that generated
file and keep a `.gitignore` you wrote. While the file is
untracked, `policy assess` and `pr status` warn that it does not apply until
it is committed on the base.

```text
# merge gates and what they read
src/billing/**
packages/core/src/gates/merge.ts
```
A current independent failed verdict or a tampered ledger still blocks every
lane. `verification: "self"` and `"independent"` keep their earlier rules,
including a non-author verdict to merge.

Strictness runs `independent` > `proportional` > `self`. `self` is the
loosest: under it the author's own `--self` verdict satisfies lanes that
`proportional` sends to a non-author verifier, so setting it needs the user's
terminal like any other raise, and a workspace name or worktree never ends up
looser than the folder's or main checkout's entry.

Spend verifiers by lane: none for `none` and `self`; one per PR after its
last push for `focused` (a cheaper model where the host lets the lead pick
one, e.g. Claude Code `model: sonnet` on the Agent call) and `full` (the
strong model).

### Carry-over and stack verdicts

A verdict is keyed to the head it judged. It still applies to a newer head
(`carried`) when:

- **Rebase:** the change against the base has the same patch-id and the same
  exact diff, or `workit stack sync` observed a patch-equal restack, and
  either every file the branch changes is byte-identical at both heads while
  the base left it alone, or the new head is exactly the judged head rebased
  cleanly onto the moved base: a 3-way merge of the judged head onto the new
  fork point, anchored at the old one, has no conflict and gives the new
  head's tree. The same replay also decides when the patch-id moved (a trunk
  edit within three lines of a branch hunk): if every branch file at the new
  head is the judged change replayed onto the new fork, only trunk's commits
  differ and the verdict carries. It reads `carried (rebase: patch
  unchanged)`. Only the verdict carries: the merge still needs green CI on the
  new head. A clean textual replay can still hide a semantic conflict, for
  example trunk renaming a function the branch calls: CI on the new head
  catches that, not the carry.
- **Lane-none follow-up:** the branch's own change since the judged head is
  lane `none`: docs (a `CHANGELOG.md` included), comment or formatting edits,
  generated copies, bookkeeping, or an empty commit (a CI retrigger). After a
  rebase, the branch's own change is what the head changes against the judged
  head replayed onto the new fork, so trunk's lines in a branch file are left
  out; a branch file that differs from that replay counts in full, never as
  a comment or formatting edit. Bookkeeping never invalidates a
  verdict: a JSON manifest whose only change is its top-level semver
  `version` (a release sync), and a non-code file that a root `package.json`
  `write:*` script names (read at the base revision, so a branch cannot mark
  its own file; here `docs/qualification/context-budget.json`, which
  `write:budget` regenerates).
- **Test-only follow-up, `unit` verdicts only:** every changed file is a test
  file proper (`*.test.<ext>` or `*.spec.<ext>` with a JS or TS extension
  such as `.ts`, `.tsx`, `.js` or `.mjs`, or `*_test.<ext>`), docs or
  bookkeeping, off risk paths, with no lockfile or binary. Any other file in a
  test folder (a helper, fixture, setup or runner config such as
  `test/helpers/runtime.ts`, `test/fixtures/x.json` or `test/bunfig.toml`) does
  not qualify: product scripts import helpers and runners preload setup. Its size does not matter, and
  neither does the PR's own lane: a 150-line test push on a `full`-lane PR
  keeps its `unit` verdict. A `live`, `review` or `perf` verdict does not
  carry over test changes.

Anything else makes the verdict stale. That includes any behavior change, a
risk path (even a comment there), a lockfile or binary, a lint or formatter
config change, or a diff Workit cannot read. A hand-appended or untrusted
verdict row never carries. When the branch was rebased between the two
heads, a file whose result differs from the judged change replayed onto the
new fork (a conflict resolved by hand in code, an edit moved within a file,
an amend after the rebase) counts, so its code needs a new verdict. A carried
`--self` verdict stays self: it never satisfies a lane that needs a
non-author verdict. A carried independent failure still blocks.

`workit ledger check` and `workit pr status` show the reason, for example
`carried (lane none since 1a2b3c4d5e6f)`. In `--json`, the verdict's `carry`
holds `rule` (`rebase`, `lane-none` or `tests-only`), `since` and `files`. When the
newest passing verdict is stale only because of a small change off risk
paths (that change's lane is `self`), `pr status` prints
`reverify: focused (<files>)` (`verdict.reverify` in JSON). The verifier then
re-checks only those files since the judged head and reuses green CI on the
head, with no fresh install and no full suite.

**Stack verdicts.** One verifier at the top of a stack, after its last push,
can cover the lower PRs. A lower branch with no accepted verdict of its own
is accepted by a verdict on a branch above it in the stack when all of these
hold:

- the upper verdict is accepted for that branch now;
- its session is not an author of the lower branch;
- every commit of the lower branch since the trunk has a verbatim patch-id
  (whitespace counts) among the commits of the judged head (not merge
  commits, and at least one commit);
- the judged head holds exactly the lower branch's files: no upper commit
  reverted or rewrote a file the lower branch changed;
- the lower branch's own lane is not `full` (no risk path, not a large diff).

If the lower branch gained a commit or was amended after the verdict, or
Workit cannot read any of this, it is not covered and needs its own. `workit pr merge`, `workit stack land`,
`workit stack status`, `workit pr status` and `workit ledger check` name the
covering verdict (`cover` in JSON). The Stop hook reads the `pr.gate` row
`pr status` records instead (see set verdicts below).

**Set verdicts.** The same change made in several repositories (a
dependency bump across a dozen services) is reviewed once. A non-author
verifier judges one of the PRs and records its verdict with `--set <name>`:

```bash
workit ledger verdict verified --head <commit judged> --how "<what was exercised>" --set deps-2026-11 \
  --session <lead>:<agent id> --token=<token>
```

The verdict is recorded on that branch as usual and also kept, per user, in
Workit's state dir (`verdicts/sets/`), keyed by the change's set hash: the
same diff hash verdicts carry (the pinned `base...head` diff, whitespace,
file names and context lines kept; `index` lines and hunk line numbers
dropped), taken over every file but lockfiles. The merge gate of a PR in
any repository on this machine that has no accepted verdict of its own (nor
a stack verdict) accepts the set verdict when all of these hold:

- the PR's own set hash is the same: a diff that differs by one byte, in
  any file but a lockfile, never matches;
- the verdict passed (`verified` or `tests-verified`), and no newer set
  verdict on that hash failed;
- its session is a host-issued `<lead>:<agent>` id the gates trust (issued
  by the SubagentStart hook with its token, or set by the host's own shell;
  never `cli`, `--as` or `--self`); an author's own session is refused when
  recording, so an author cannot share its own review;
- that session authored neither the judged branch nor the PR's branch;
- its verdict row is still in the recording checkout's ledger, unvoided
  (see below), and was recorded there less than 7 days ago;
- when the PR changed a lockfile (left out of the hash, since each
  repository regenerates its own), its head's CI is green: the evidence a
  dependency bump's lockfile takes.

The lane does not matter: a set verdict meets a `full` lane too, because
the PR's change is byte for byte the one reviewed. `workit pr status` names
it (`verdict: accepted (set verdict <id> (<name>) from <repo> <branch> @
<head>, diff <hash>, until <time>)`, `set` in `--json`), and says why a
matching one does not apply (`setNote`: expired, failed, an author's,
missing green CI). `pr merge`, `stack land` and `workit ledger verdict
[<branch>]` read it too. The Stop hook cannot carry these readers, so
`pr status` records a `pr.gate` row once it reads the gate as met for a head
(by the PR's own, a stack or a set verdict, or the sealed
`additiveRiskPaths`), and the Stop hook asks for no verdict on that head.

**Why a set row cannot be forged.** The store's hash chain has no secret, so
a set row is only a pointer: it names the recording checkout's ledger and
the chain hash of its verdict row there. The gate reads that ledger and
counts the set verdict only when it holds that verdict, chained and not
voided, with the same result and session, by a host-issued `<lead>:<agent>`
session (a real host, never `cli` or `--as`, and a `--session` one only with
its token) that authored neither branch, on a range whose set hash is the
row's. Its 7 days run from that ledger verdict. Both the store
(`<state>/verdicts/`) and every ledger (`<git common dir>/workit/ledger/`, a
bare repository's or a `--separate-git-dir` one's included, or
`<state>/folders/<slug>/ledger/` outside git) are guarded paths: an agent's Edit
or Write in them is denied (the ledger guard), and so is a redirect or one of
the file commands Workit reads (`cp`, `mv`, `rm`, `tee`, `sed -i` …) on a
literal path in them.
A literal path is one the command spells out: absolute, relative to the working
directory or from the home (`~`, `$HOME`), quoted or not, with `/` or `\` on
Windows.
`workit ledger verify-integrity` finds a changed row.

`workit ledger void <id>` of a verdict shared with `--set` also retires the
set verdict: a void row in the same store, after which it covers no PR in
any repository (`pr status` notes that it was voided). The Stop hook stops
trusting the `pr.gate` row `pr status` recorded for a head once the verdict it
cited is voided, is one the gate no longer trusts (an issued id recorded
without its token, a row outside the chain), or its set cover expires, and
asks for a verdict again.

Every `policy assess` is recorded in the ledger as a `policy.judged` row
(session, what was sent, the resulting requirements). A session that judged
an open product choice or a needed plan cannot lift it silently: its own
`product-choice=no` or `plan=no` needs `--why "<reason>"`, which the row keeps.

Trivial work judged `risk=trivial behavior=no` needs nothing at task close
(its PR still merges by its lane). Task close trusts the recorded judgment;
the merge gate reads the diff lane. A `risk=trivial` task that still changes
code needs what its lane asks before merge. A `behavior=no` judgment at normal risk
still owes what the lane asks, except outside git, where no branch can hold a
verdict. Before-write
requirements deny working-tree edits on hosts with a pre-write hook (Claude
Code, OpenCode; advisory on Codex); Markdown, top-level `docs/`,
any `plans/` directory, the cited plan and files outside the checkout stay
writable, and history moves (commit, merge, rebase, stash pop) are never gated.
Shell writes are recognized for redirects, `tee`, `sed -i`/`perl -i`,
`cp`/`mv`/`rm`/`touch`/`mkdir`, `dd` and working-tree git (`apply`, `restore`,
`checkout --`); interpreters and formatters are not detected.

**Author ≠ verifier.** The acting session is `WORKIT_SESSION_ID`, else the
host's own shell session id (Codex `CODEX_THREAD_ID`, OpenCode
`OPENCODE_SESSION_ID`; see [hosts](hosts.md)). Commits made
with `workit git commit` carry a `Workit-Session:` trailer, and the host hooks
record raw `git commit`s for the session that ran them, so the authoring
session's verdict is never accepted.

A verifier never names its own session. Each host gives it one:

| Host | Verifier session |
| --- | --- |
| Claude Code | `<lead>:<agent id>` and a token from the SubagentStart hook (`workit:verifier`, `workit:reviewer`), passed exactly as `--session` and `--token` |
| Codex | a subagent's shell carries its own thread id in `CODEX_THREAD_ID` (measured, codex-cli 0.171), so it acts as that session: its verdict line has no `--session` or `--token`, nothing is issued, and `<lead>:<agent id>` is refused (`forged_session`) |
| OpenCode | a child session's shell already has `WORKIT_SESSION_ID=<lead>:<child>` (plugin `shell.hook("create.before")`); its `OPENCODE_SESSION_ID` is the child's own id |
| CI, a plain terminal | declared: `WORKIT_SESSION_ID=<lead>:verifier-<random hex>` |

An independent verdict is refused (`forged_session`) unless its session is
one of these:

- the shell's own session: the host's variable when it sets one
  (`OPENCODE_SESSION_ID`, `CODEX_THREAD_ID`), else the
  `WORKIT_SESSION_ID` Claude Code's SessionStart exported with
  `WORKIT_HOST=claude_code`;
- `<lead>:<this session>`, a child naming its own host session (only where the
  host sets the variable);
- `<lead>:<agent id>` that this lead's SubagentStart hook issued (Claude Code;
  a Codex subagent acts as its own thread and is issued nothing). The hook records each id it issues per lead in the user's Workit
  state dir (`issued/`, the newest 64 per lead), so a verifier can record its
  verdict from any repository the lead delegated to, and a `<lead>:v1` the lead made up
  is refused. The same holds for a declared `WORKIT_SESSION_ID=<lead>:<x>`
  under any `WORKIT_HOST` other than `cli`.

An issued id is bound to its subagent: the hook mints a random token, hands it
only to that subagent in its SubagentStart context, and stores only the
token's sha256. The context carries the whole verdict command, filled in:
`workit ledger verdict <verified|failed|blocked> --kind <live|unit> --branch <b> --head <commit you read> --session <lead>:<agent id> --token=<token> --how "…"`
(`--kind review` for a reviewer; the branch is the checkout's, or `<branch>`
on a protected branch or a detached HEAD). A SubagentStart fired again for an
id already issued prints no command: spawn a fresh verifier instead. An OpenCode child gets the same line without `--session` and
`--token`, since its shell already acts as `<lead>:<child>`. `ledger verdict`
accepts the id only with `--token=<token>`
(or `WORKIT_SESSION_TOKEN`), so a lead or sibling that read the id in the
ledger cannot record under it (`unbound_session`), nor supersede that
reviewer's failure. This holds on every host and with none: a shell that
clears its host variables, or names `WORKIT_HOST=cli`, still needs the token
for an id the hook issued. The row then carries `sessionBound: true`. Each id is
issued once: a SubagentStart fired again for an id already issued mints no
new token. The token hash lives in its own tree (`<state>/issued-tokens/`)
of the state dir your host's hooks pinned for the checkout, so a `workit`
call run with another `WORKIT_STATE_DIR`, `XDG_STATE_HOME` or `HOME` reads
the same tokens (and the hooks deny such a call under a host),
which hooks older than tokens never write, and binding is sticky: once a lead
has any token-bound id, a token-less record under it (an old cached plugin
hook rewriting one, or issuing a new id) is refused as `unbound_session`. Only
a lead that never had a token keeps the old path, where an id an older hook
issued (`workit-issued-sessions/2`) is accepted without one; `workit doctor`
reports that plugin as out of date. The token needs a CLI at least as new as
the plugin: the SubagentStart text says to update an older CLI that rejects
`--token`.

On a host, `--session` takes only an issued id. Naming a declared shell
session (`--session <lead>` on Claude Code) is refused as `session_flag`:
drop `--session`, the shell's own session already acts. Naming a session the
shell derives itself (an OpenCode child's `<lead>:<child>`,
a Codex thread id) is accepted as a no-op. Every
recorded verdict prints the gates' reading of its branch (`gate: <branch>
accepted` or `not accepted (<reasons>)`; `data.gate` in JSON), so a verdict
that does not count is never silent.

An issued id never authors code: `workit git commit` refuses it
(`judge_session`) and runs the same claim check as a verdict.

A verdict without `--self` that has no session at all (no `--session`, no
`WORKIT_SESSION_ID`, no host variable) is refused (`no_session`) instead of
being stored as a self verdict no gate accepts. On Claude Code the unblock
names the `--session` and `--token` the SubagentStart hook gave the verifier;
when it gave none, check `workit doctor` (`hook_runs`, `hook_issued_sessions`,
`claude_session_plugin`: a session started before a plugin update runs the old
hooks) and spawn a fresh `workit:verifier`.

A made-up `<lead>-v1` is refused as `--session` on Claude Code, Codex
and OpenCode, and as `WORKIT_SESSION_ID` where the host sets its own
variable (Codex, OpenCode). A `--self` verdict is never accepted, so it
is not checked.

With no host session at all (CI, a plain terminal: no host variable and no `WORKIT_HOST`), the session is only
declared: `--session X` and `WORKIT_SESSION_ID=X` are the same declaration and
both are accepted. Nothing there can tell a verifier from the author but the
id itself.

Author matching also catches a derived form: a bare host session and its
`<lead>:<session>` form are the same author (an OpenCode child that committed
as `<lead>:<child>` and judges as `<child>`). Two derived ids never match on a
shared last segment.

`--as <role>` only keeps verifier ids distinct; it is checked by the session it
derives from and never makes the author independent. `--session <id>` equal
to an author session is refused. An accepted `--session` is recorded as
`sessionSource: flag`, and `ledger check` prints "named by --session".

A host that always sets its own variable (OpenCode, Codex) but is named
by `WORKIT_HOST` without it (`env -u OPENCODE_SESSION_ID`) cannot vouch for
any id: the verdict is refused.

If a well-formed `<lead>:<agent id>` is refused and no hook in the workspace
has ever recorded an issued id, the refusal names the likely cause. The CLI
and the host plugin update separately, and a plugin hook older than the CLI
records nothing. Update the plugin (`claude plugin update workit@workit`, or
reinstall the Codex plugin) and relaunch the verifier. `workit doctor`
reports the same skew as `hook_issued_sessions`.

Limits (the check stops casual forgery, not a determined one; see
[the host parity table](../agents/hosts.md#host-parity)):

- Claude Code: the lead's own session is the declared `WORKIT_SESSION_ID`.
  A caller can still export a colon-less id inline, including the old
  documented `<lead>-v<n>` form. `CLAUDE_CODE_SESSION_ID` could close this
  gap; it is not used yet.
- OpenCode, Codex: the host variable is checked, but a caller that removes
  both it and `WORKIT_HOST` from its environment looks like a plain terminal,
  and one that sets a host's variable itself (`OPENCODE_SESSION_ID=x`) is
  believed.
- Any host: unsetting `WORKIT_HOST` or overriding it to `cli`, with no host
  variable, makes a plain terminal, where any id is declared.
- CI and a plain terminal are declared by design.
- Claude Code: the issued-id record is plain files in the user's state
  dir. A caller that writes there deliberately can mark any id as issued or
  plant a token hash it chose. The token itself sits in the subagent's
  transcript, which a caller that reads the host's transcript files can find.
- Claude Code: anyone who can run the hook bundle can mint a new id
  and its token (a SubagentStart with an agent id never used), and record an
  independent verdict under it. Issue-once only stops re-minting an id that
  already exists.

Verdicts are SHA-keyed and carry over a rebase that only brings in trunk's
commits, and over a docs-only or bookkeeping (or, for a `unit` verdict,
test-only) follow-up ([carry-over](#carry-over-and-stack-verdicts)). A dirty tree is refused, also when the
branch is checked out in another worktree. Verdicts and author rows follow a
`git branch -m` rename (through the branch's reflog).

**A passing verdict names the commit it judged.** Note `git rev-parse HEAD`
when you begin and record with `--head <that commit>` (7 or more characters of
its id, never `HEAD` or a branch name). Without it a pass that is not `--self`
is refused (`head_required`), naming the tip and when it landed, so a commit
that lands while you read is never approved unseen. A verdict row is always
for the tip. When the tip moved since the commit you name:

- the same patch against the base (a rebase, amend, squash or empty commit) is
  recorded for the tip, and the output says so;
- any other pass is refused (`head_moved`), a docs-only change included,
  naming what changed: read that `git diff`, then record again with
  `--head <the tip>` and say so in `--how`, or record `failed`.

`failed`, `blocked` and `--self` need no `--head`; a failure that names an
older commit is recorded for the tip, and the output says which was read. With `--pr <n>` the commit must still be the PR's head.

**Verdicts from a throwaway clone.** A clone has its own `.git`, so its
ledger is deleted with it. Every verdict is therefore also appended to a
per-user mirror keyed by the clone's `origin` remote (host and path, any URL
form; a clone of a local checkout is keyed by that checkout's origin):
`<state dir>/verdicts/<key>/ledger.jsonl`, hash-chained like a ledger. Every
verdict gate (`pr merge`, `pr status`, `ledger check`, the stop hook, fanout
checks) of any checkout of the same remote imports the rows for the branch it
checks into its own ledger, under the same id. So a verifier may record in a
temp clone and delete it; the real checkout's `pr merge` finds the verdict once
it has the branch at that head. Only rows that verify in the mirror's chain
are imported, and the gate judges them like its own: session trust,
independence against this checkout's authors, and carry. A worktree needs
none of this: it shares the main checkout's ledger.

`--supersedes <id>` replaces only a row of the same type, session and branch
(and, for a verdict, the same kind). A same-session verdict that does not
replace that session's own standing failure on the same code prints why and
the `--supersedes` to use. An author's own `failed --self` never blocks an
independent pass, but `ledger check` shows it as a warning.

**A verdict is filed in the repo whose branch it judges.** `ledger verdict
--branch <b>` refuses with `branch_not_in_repo` when this repo has no branch
`<b>`, and names the sibling checkout that has it (`workit --cwd <that repo>
ledger verdict …`). A `--pr <n>` verdict is for the checkout's HEAD (or `--head
<sha>`), filed under the PR's branch; it is refused unless that commit is the
PR's head on the remote (`head_moved`, `pr_not_here`). Without a remote, a
checkout on another branch needs `--branch <the PR's branch>`
(`branch_mismatch`). Nothing is written on either refusal. Run from a folder
that is not a checkout (the parent of a workspace's repos), `--branch <b>`
records in the one checkout under it that has `b` and says so; two or more are
refused as `branch_ambiguous`, naming each.

**Voiding a stray verdict.** A verdict that is wrong on its face (filed for
another repo's PR, or on the wrong branch) is voided by the user, never an
agent: `workit ledger void <id|#n> --reason "<why>"` from their own terminal.
It is a user-only call, like `grant set` and `release notes approve`: the CLI
refuses a non-interactive shell or one with an agent marker set
(`void_refused`), Claude Code asks, and Codex denies it. On OpenCode the
agent runs it as its own plain call and OpenCode's permission prompt asks you
(TUI and desktop app); your Allow voids that one verdict
([approvals](approvals.md#voiding-a-verdict-on-opencode)). The gates
stop counting the voided verdict; `ledger list` still shows it, as
`(voided: <reason>)`. A `pr merge --unverified` or `stack land --unverified`
refused over a failed verdict names this command with the verdict's id, and so
does `ledger verdict <branch>`.

**Integrity.** Each row the CLI writes carries `prevHash`/`rowHash`, a sha256
chain over the file. `workit ledger verify-integrity` lists rows outside it
(`unsigned`: appended by hand; `hash_mismatch`: edited; `broken_link`: a row
before it was edited or removed; `duplicate_id`: a copy of an earlier row) as
`unverified_rows`, and `ledger check` warns about any on the branch. Rows
written before the chain existed read as legacy.

**The store.db copy.** `ledger check` and `ledger verify-integrity` also copy
the rows appended since their last run into the clone's `store.db` and
compare the copy with `ledger.jsonl` (row count, order and each row's hash).
`ledger.jsonl` stays the file every command and hook reads and writes; a copy
that differs is a warning naming the first differing row, and the next run
rebuilds it. `--json` reports it under `store` (`parity`: `match`,
`mismatch` or `unavailable`; `reads`: `jsonl`).

Appends are never refused, but every verdict gate (`pr merge`, `stack land`,
`pr status`, `ledger verdict`, the stop hook, fanout checks) reads the chain.

While any row anywhere in the ledger reads `hash_mismatch` or `broken_link`
(an edited row, or one removed or moved: honest appends never produce
either), no verdict is accepted at all: reason `ledger_tampered`. `workit
ledger verify-integrity` lists the broken rows. To repair, once the edit is
understood, move the ledger file aside (`mv <ledger> <ledger>.tampered-<date>`;
the unblock names the path) and record the verdicts again.

These verdicts are never accepted as independent:

- a verdict row outside the chain, legacy rows included: reason `unsigned`,
  `hash_mismatch`, `broken_link` or `duplicate_id`;
- a `--session` verdict recorded on a host (Claude Code, Codex, OpenCode)
  whose id no SubagentStart hook issued, or a `<lead>:<x>` environment id on
  a declared host (Claude Code or any `WORKIT_HOST` but `cli`) that
  none issued: reason `unissued_session`;
- an issued id recorded without its token (an older CLI, or another
  session reusing it, even from a shell with its host variables cleared or
  from CI): reason `unbound_session`.

A verifier resumed after its lead crashed (or one whose context was
compacted) may no longer have its token. Nothing rebinds the id, since a token
is issued once: the `unbound_session` refusal of `ledger verdict` and `pr
merge` says so and names the way back. If the SubagentStart context still
shows the token, rerun the same command with `--token=<that token>`;
otherwise the lead spawns a fresh verifier, whose SubagentStart context prints
the whole command with a new `--session` and `--token`.

`--session` from CI or a plain terminal, `--as`, and an OpenCode or Codex
shell's own session stay accepted. A row the gate cannot trust also cannot
retire another: its `--supersedes` is ignored. A failure counts as the
author's own only when chained rows written before it made its session an
author, so authorship gained afterwards (a forged row, a commit or empty amend
under the reviewer's id, a trailer) never discounts it. An unverified
`stack.restacked` row never carries a pass onto new code. The chain is a
keyless sha256: it stops a row appended, edited, removed or moved by hand,
not someone who recomputes the hashes, deletes the newest rows, or moves the
whole ledger aside. Moving the ledger aside (the documented repair) also
drops every independent failure in it: re-record those before merging.

The ledger file is created `0600`; an older, wider one is tightened on the
next append (POSIX). On OpenCode and the MCP server, which run Workit in
their own process, a held ledger lock (network filesystems only) is waited
on for at most 250 ms and returns `busy`; the CLI waits up to 5 s.

**Merges.** `workit pr merge` records `pr.merge.intent` before the forge
write (a merge that cannot record it never starts), `pr.merged`
(`verified: false`) as soon as the forge accepts the merge, then confirms it
with `pr.merge.verified`. If the merge call errors although the forge merged,
`pr status` reads the intent. If the forge cannot be read back, the merge
fails as `merge_unverified` naming the `pr.merged` row, and `pr status`, the
stop hook and `verify-delivery merged` still see the merge. A confirmation row
that cannot be written is printed (`confirmed.error` in JSON).

## Task context across branches

Each branch has its own implicit task (`workit task status`), and the host
hooks inject that task's compact context on session start and whenever it
changes. Some of that state reaches beyond the branch:

- **Inherited decisions.** A branch also shows the task decisions recorded on
  the branch it was cut from. Workit reads the base from git's reflogs: the
  first entry of the branch's own log, which must be its creation
  ("Created from <base>"). `origin/develop` counts as `develop` when
  `origin` is a remote; a local branch such as `feature/base` keeps its full
  name. For a branch created from HEAD, the base is the branch HEAD moved
  from in the checkout that created it (same commit, same moment), also
  after a rename. The base stays the one the branch was created from:
  rebasing it onto another branch later does not change it. Inherited
  decisions come after the branch's own, each labelled with its
  origin (`"origin": "branch develop"`). Revoked decisions are left out. They
  show before the branch has a task of its own
  (`"objective": "no task on this branch yet"`). They come from the base task
  in any worktree of the repository, so they stay in view when you switch
  between `develop` and a feature branch. Only one level is inherited: a
  branch cut from `feature/a`, which was cut from `develop`, sees
  `feature/a`'s decisions, not `develop`'s. Workit never injects a base task
  that is bound to another host conversation. A branch inherits nothing once
  its creation entry is gone from its reflog (`git reflog expire`, by default
  after 90 days, or `gc`), or when it was fetched rather than created
  locally. For a branch created from HEAD, the same applies once the HEAD log
  no longer holds that checkout.
- **Stale evidence.** Evidence goes stale when the worktree changes after it
  was observed (see [`workit check`](#workit-check-observed-evidence)). The
  context shows the count and the command that lists the stale rows, not the
  evidence ids: `stale evidence: 3; workit task inspect --task <id> --view full`.
- **Workers.** A worker belongs to the task it was assigned on.
  `workit worker cancel <workerId>` and `workit worker report <workerId>` find
  that task from the worker id whatever branch is checked out, so `--task` is
  optional. The rest of the request still goes in `--payload`
  (`{"reason": "…"}` or `{"report": …}`). If the command fails, the error
  names the exact `--task <id>` command to retry with. An independent
  verifier needs no worker report: the merge gate reads its verdict, and a
  worker report is only possible while its task is open.
- **Findings.** `workit finding list [--branch <b>] [--status open|resolved]`
  lists the task's findings with their ids. They are task records, not ledger
  rows, so `workit ledger list --type finding` prints a note pointing there,
  and `workit ledger finding [record|list|resolve]` runs `workit finding` for
  you. `workit ledger list --limit <n>` (or `--last <n>`) shows the newest
  rows only.
- **Delivered tasks close.** A task whose branch the ledger shows merged and
  delivery-verified closes by itself ([delivery](delivery.md#pull-requests-and-ci)).
- **Short ids.** `workit finding resolve` (`findingId`), `workit worker
  cancel|report` (`workerId`) and the finding ids inside a worker report accept
  a full UUID or an unambiguous prefix of 8 or more characters, the short id
  the ledger and verdict reports print. An ambiguous prefix fails with
  `invalid_input` and lists the candidate ids; an unknown one is `not_found`.
- **Bounded summary.** `workit task inspect --view summary` (the default view)
  prints a task brief that stays under 4 KB however long the history is: the
  objective, status, progress, closure, and the requirements still owed, with
  long text truncated and `truncated: true` when anything was cut. Use
  `--view full` for the whole record (it can reach megabytes). An OpenCode
  child session without a worker can call `workit_task` `inspect` and always
  gets this brief; every other task action from it is still refused. On the
  MCP host (Codex) an unattested caller gets the
  same brief from `workit_task` `inspect` with `view: "summary"` or no view;
  attested leads keep the full engine summary.

## `workit test-audit`

```bash
workit test-audit --diff main           # audit tests touched since main
workit test-audit test/ --fail-on high
workit test-audit --diff --mutate --test-cmd "bun test {files}"
```

Flags tautological and low-value tests (always-true or missing assertions,
mock echoes, snapshots of constants, duplicated bodies, over-mocking, …) with a
suggested independent oracle; `--rule` and `--min-severity` narrow the
report. `--mutate` runs diff-scoped mutation testing on changed lines.

## `workit knowledge lint`

```bash
workit knowledge lint          # exit 1 when anything is found
workit knowledge lint --json
```

Deterministic checks over the agent knowledge files at the repository top:

| Rule | Fails when |
| --- | --- |
| `agents-budget` | `AGENTS.md` (or a `CLAUDE.md` that is not the same file) is over 8 KB |
| `broken-link` | a markdown link, or a backticked path whose first segment exists, points at a missing local file |
| `scaffold-file` | `CODING_STANDARDS.md` or `GLOSSARY.md` holds only headings, comments or placeholders |
| `duplicate-rule` | the same sentence appears in `AGENTS.md` and `CODING_STANDARDS.md` |

It is not a gate by default. Register it as a configured check so
`workit check knowledge` records it:

```json
{ "checks": { "knowledge": "workit knowledge lint" } }
```

`workit doctor` prints a one-line summary (AGENTS.md size and finding count)
that never changes its exit code. The user-invoked `retro` skill uses this
lint as its bloat guard: it proposes fixes ranked by enforcer strength and
applies nothing without your approval.

## Proving it on the real app

The `verify-app` skill generates a project-specific `verify-<app>` skill that
launches, drives and observes your real CLI, web app or API, so verifiers
check behavior rather than reading code.

## Which checks a verdict needs

A `test:packaging` script is the named check `packaging` (`workit check packaging`, under the lease). For a focused or full lane, `workit pr status` lists every configured check as `evidence`: fresh when a local `workit check` ran on that exact head (a run reused from a passing run of the same clean tree counts, see [checks.md](checks.md#reusing-a-passing-run)), or, in a focused lane, when CI is green for a check of that name. A full lane needs the local run there. A missing or red check is not `verified`: `workit ledger verdict verified` (or `tests-verified`) refuses while a configured check has a red local run on the head, or has no fresh passing local run and the head's PR CI is not green (no PR or unreadable CI counts as not green). The refusal names the `workit check <name>` to run, or `workit ci wait --pr <n>` to wait for CI. A check red on the head and also red in the last local run of its configured command on the merge base (`workit check <name>`; an ad-hoc `workit check --name <name> -- <cmd>` there does not count) is a pre-existing red: it does not refuse the verdict, the verdict row records `pre-existing red: <name> (base <sha>; failures not compared)`, and `pr status` shows it as `~ <name>: pre-existing red`. Red on the head with no run on the merge base still refuses, and the refusal names the commands that record one (`git worktree add --detach <new dir> <sha>`, then `workit check --cwd <new dir> <name>`). A check that the committed checks config of the head has and that of the merge base does not is new: its red is the change's own, and no run on the merge base is asked for. A run records pass or fail only, so a new failure inside a check already red on the merge base is not told apart from the old ones: review that check's log on the head when the change touches what it covers. A verifier's or reviewer's SubagentStart text (Claude Code, Codex) lists the configured checks it runs.
