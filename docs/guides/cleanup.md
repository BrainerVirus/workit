# Cleanup

A finished change should leave nothing on disk. Workit removes what a merged
branch left behind, `workit gc --worktrees` sweeps the worktrees older changes
left, `workit gc --branches` sweeps their local branches, and
`workit gc --procs` stops orphaned background processes
([background processes](processes.md)), and `workit gc --unstaged` puts back
the unstaged changes a killed `workit git commit` left set aside
([delivery](delivery.md)), and `workit gc --store` drops stored check logs no
ledger row names.
It never forces anything: work that is uncommitted or not merged stays where it
is, and the output names it. A merged worktree goes to a
[trash](#the-trash) first, and `workit gc --restore <name>` brings it back for
14 days.

## Where worktrees live

Workit makes worktrees under the managed root in its state dir, never next to
the project. A worktree holds uncommitted work, so it is state, not cache:

```text
<state>/worktrees/<repo>/<slice>   (default: ~/.local/state/workit/worktrees/<repo>/<slice>,
                                    %LOCALAPPDATA%\workit\worktrees\<repo>\<slice> on Windows)
```

`$XDG_STATE_HOME` or `WORKIT_STATE_DIR` moves it with the rest of the state
dir. When another repository with the same name already has worktrees in
`<repo>/`, `workit fanout plan` uses `<repo>-<hash>/` instead, so two checkouts
never share a directory.

Older Workit versions used `$XDG_CACHE_HOME/workit-wt/<repo>/<slice>`
(default `~/.cache/workit-wt/`). Workit never moves those worktrees, because a
session may still be using one. That root stays a managed root: merge cleanup
and `workit gc --worktrees` move its merged, clean worktrees to the trash inside
it, and the directory goes once that trash is purged and nothing else is left. Until then, `workit doctor` reports it
as `info` in the `legacy_dirs` row. Worktrees from even older versions, beside
the project in `<repo>-wt/` or `workit-wt/`, are still swept too (see below).

## After a merge

Cleanup is on by default when work finishes. When `workit pr merge` lands a PR
and deletes its remote branch, Workit also:

1. stops the processes registered in the branch's worktree (`workit run --bg`
   dev servers, compose stacks, automation browsers; see
   [Background processes](processes.md));
2. moves the branch's worktree to the [trash](#the-trash), if it is clean and
   Workit made it (under the managed root, or by `workit fanout worktree
   create`);
3. moves the checkout you ran the command in off the merged branch, when it is
   on it and clean (see [Your own checkout](#your-own-checkout));
4. deletes the local branch, once nothing has it checked out;
5. moves the worktrees of earlier merges that were still in use back then to the
   trash (see [Merging from inside the worktree](#merging-from-inside-the-worktree));
6. deletes what has been in the trash for 14 days, and the oldest worktrees of a
   trash [over its size limit](#size-limit-and-emptying-it);
7. writes `cleanup.removed` ledger rows that list the stopped processes, the
   removed worktrees and their place in the trash, the switched checkout, the
   deleted branch and what was purged.

`workit verify-delivery merge` does the same once it confirms the merge and
the remote no longer has the branch, so a PR merged on the forge's website is
cleaned up too.

Some things are always kept, and the merge output says why:

- A worktree with uncommitted changes. The output names the changed paths.
  Commit, move or discard them, then run `workit gc --worktrees --apply`.
- A worktree holding gitignored files that a tool cannot rebuild, such as a
  `.env` or a local config. The output names them. Ignored files under
  `node_modules`, `.workit-scratch`, `dist`, `build`, `bin`, `target`,
  `coverage`, `.turbo`, `.next`, `.nuxt`, `.output`, `.svelte-kit`, `.astro`,
  `.vite`, `.parcel-cache`, `.cache`, `.wrangler`, `test-results`,
  `playwright-report`, `supabase/.temp` or `supabase/.branches` are rebuilt by
  tools, so they never keep a worktree, and neither does a `node_modules`
  symlink (the link goes, its target stays). Only ignored files count: a
  committed `bin/` of scripts is part of the branch and is never touched.
  An old `.workit/` directory that an earlier Workit left in the checkout does
  not keep a worktree either, as long as every file in it is one of Workit's
  exact markers: the workspace marker that points at the shared store, the
  moved-store marker, a 2.x task stub, or a generated `.gitignore` (`*`). Any
  other file in it, or a marker with a field Workit did not write, keeps the
  worktree.
  Nor do the type files Claude Code writes into `.claude-plugin/types/` when a
  session runs in a plugin's checkout: `.gitignore`, `tsconfig.json` and the
  `index.d.ts` of `claude-code`, `claude-code-mcp` and `claude-code-tools`. They
  go to the trash with the worktree, also when you edited one: cleanup cannot
  tell that, and a restore within 14 days has it. Any other file there keeps the
  worktree.
  A repo adds its own generated directories in `.workit/checks.json`
  (see [Regenerable directories](#regenerable-directories)).
- A worktree in use: a heavy check holds the machine lease from inside it, or
  another session is working in it (see [In use](#in-use)).
- A worktree with a rebase, `git am`, bisect, merge, cherry-pick or revert in
  progress: removing it would lose that operation's state.
- A worktree with another registered worktree inside it, at any depth.
- A worktree git cannot move: one with submodules, or whose files another
  program holds open on Windows. The output says `kept <name>:` and git's
  reason.
- A worktree with a file or directory that cannot be read, or with a `KEEP` file
  in its `.workit-scratch`.
- A worktree restored from the trash in the last 24 hours, until it gets a new
  commit.
- A worker's scratch dir that holds a file named `KEEP`, at any depth (inside
  `node_modules` and `.git` does not count). That dir is not in the worktree: it
  is `<state>/scratch/<repo>/<slice>`, and it goes to the
  [trash](#the-trash) with its worktree (only a real directory you own there,
  never through a symlink).
  With a `KEEP` file the worktree goes, the whole
  scratch dir stays, and the output names it. Put a `KEEP` file there when a
  handoff needs those files, and delete the dir yourself afterwards. On Linux a
  scratch dir some process has as its working directory stays too. This holds
  for merges and `workit gc --worktrees`. What a scratch dir held is not deleted
  with the worktree, nor by `workit fanout worktree release`: it is
  [packed and kept](#old-notes).
- A worktree that runs a registered process this session may not stop:
  another session's, one started from a plain terminal, or one kept by a
  decision or by workspace `cleanup: keep`. The output names the process and
  why; nothing in that worktree is stopped. `workit stop <id>` stops it by
  hand.
- A local branch with commits that were not part of the merge.
- A branch an open PR targets.
- The main checkout when you ran the command elsewhere, a checkout that is
  dirty or not yet on the remote trunk (see below), and any worktree that
  Workit did not make.
- A branch the merge kept on the remote: a stack parent, a fork's branch, or a
  merge run with `--keep-branch` or workspace `deleteBranch: false`.
- Anything the workspace or a decision keeps (see
  [Keeping things](#keeping-things)). When the ledger cannot be read, or has a
  damaged row, a keep may be in it: nothing is removed until it is repaired.
- Everything, when the command runs with `GIT_DIR`, `GIT_INDEX_FILE` or a
  similar variable set, as inside a git hook.

### The trash

A merged worktree is moved, not deleted: to `.trash/<name>` beside it, so
`<state>/worktrees/<repo>/.trash/<name>` for a slice. A second one of the same
name gets a random ending, as `<name>-3f9a2c1b`. The output says how to undo it:

```text
moved login-form to the trash (kept until 2027-01-05); undo: workit gc --restore login-form
```

```bash
workit gc --trash            # list it: name, date, size, last day
workit gc --trash --purge-now # delete all of it now, for good
workit gc --restore <name>   # put a worktree back in its place, on its branch
workit gc --restore <branch> # or bring back only a deleted branch
```

Git can hide work from every check (a file flagged `skip-worktree`, a commit
only the reflog has, a repository inside a tracked directory). All of it is
still there after a restore: the files, the index, `HEAD`, the reflog and the
worktree's own refs, also when `git gc --prune=now` ran meanwhile.

- The branch is made again at its old commit when it is missing. When it has
  moved, or is checked out elsewhere, the worktree comes back detached and the
  output says so. The branch's upstream setting is not restored.
- [Regenerable files](#regenerable-directories) (`node_modules`, `dist`, ...)
  are deleted at once, since they are nearly all of the size. A restore does not
  bring them back, nor anything else kept in such a directory.
- When something else took the old place, the restore changes nothing and names
  it.
- The slice's worker scratch dirs wait in `<state>/scratch/<repo>/.trash/<name>`
  and count for the size limit. A restore puts them back; when a later slice has
  that place, the old one stays in the trash and the output says where. While it
  is there, a `.workit-trashed` file in it says which entry it belongs to: without
  that file nothing deletes or moves it, and the output names it. A `KEEP`
  file in one, or a process, keeps the entry from being purged. A worktree whose
  directory you deleted by hand has no entry, so its scratch dir stays where it
  is when the stale registration goes, and the output names it: see
  [Scratch folders](#sweeping-scratch-folders-workit-gc---scratch).
- The worktree's own `.workit-scratch`, where reviewers and verifiers write, stays
  in it and comes back with it. When the entry is deleted for good, what it holds
  is [packed and kept](#old-notes), as `<repo>/<name>-tree`; when it cannot be
  handed over, the entry stays.
- Every branch cleanup deletes keeps its commit under `refs/workit/trash/`, so
  its name works with `--restore` too. Workit never pushes or fetches these
  refs.
- The entry is a locked worktree in `git worktree list`. Do not unlock it: that
  takes it out of the trash.
- A cleanup that was killed halfway loses nothing. The next one finishes a move
  it finds done; when only the lock was made, the branch stays and the output
  names the `workit gc --restore <name>` that frees the worktree.
- A cleanup, a purge and a restore never work on one worktree or one branch at the same time.
  The later one leaves it alone and says so: `another cleanup, purge or restore
  is working on it (pid <n>); try again`. A command that died holds nothing up.
- A purge that was killed while it deleted a worktree is finished by the next
  one. Until then a restore of it is refused with its commit, since files are
  missing.
- A restore looks for tracked files that are not there, whichever version of
  Workit made or purged the entry: 3.2.1 and older leave no trace of a purge that
  was killed. It still puts the worktree back, and says how many are missing, the
  first three names and the command that brings them back without changing any
  other file (`missing` in `--json`). That command exits 1 when it left an edited
  file alone, and stops with 128 when a file stands where a tracked directory
  was. Files git does not track may be gone too.
  Files left out by a sparse checkout or flagged `skip-worktree` do not count.
- A worktree whose `.git` file is gone cannot be restored: the output names its
  commit.

After 14 days the next merge cleanup or `workit gc --worktrees --apply` deletes
it for good, together with the branch's backup: `purged <name> from the trash`.
Its scratch dirs are not deleted: they are [packed and kept](#old-notes).
It first looks again, and keeps an entry that got a change or a commit, that is
in use, or that a decision keeps (`kept <name>:` and the reason). A keep counts
until the deletion of that very entry begins, also when the purge is already at
work on others. An edit that
git hides is not seen then, and goes.

When the state dir was moved or is not mounted, nothing is purged: the entry is
kept as one that `cannot be reached`. Put the directory back, or run `git worktree repair <new path>` for a
moved entry. When it is gone for good, the output has the command that drops the
entry. An entry you deleted by hand from a trash that is still there is purged
as usual, unless Workit 3.2.1 or older made it: that one needs the command too.

The backup of a deleted branch stays as long as its worktree is in the trash.

#### Size limit and emptying it

The trash of a repository may hold 5 GB. Over that, the same cleanups delete its
oldest worktrees before their 14 days are over, until it fits:

```text
purged login-form from the trash (trashed 2026-12-22): the oldest one, and the trash was over its size limit
```

The checks above hold here too, so an entry that was changed, is in use or is
kept by a decision stays. So does whatever was trashed in the last 24 hours: when
only that is left, the trash stays over its limit and the output says so. The commits of a branch deleted with such a
worktree stay restorable by the branch's name for the 14 days.

`workit gc --trash --purge-now` deletes every worktree and branch backup in the
trash at once, whatever its age, with the same checks. Nothing brings them back.

### Your own checkout

When the checkout you ran `pr merge` or `verify-delivery merge` in is on the
merged branch, Workit moves it to the trunk and deletes the branch, but only
when all of these hold:

- the local branch tip is the merged head, or behind it;
- the checkout is clean: no tracked or untracked change that git does not
  ignore, and no rebase, merge, cherry-pick or bisect in progress;
- no other live session and no heavy-check lease holder works in it;
- the change is on the fetched remote trunk, by patch id (a squash merge
  counts). A worktree Workit made does not need this: the merge is proof enough;
- your local trunk has no commits the remote trunk lacks.

Workit then stops the registered processes in the checkout, runs `git switch
<trunk>` and fast-forwards it to the remote trunk. It never resets, forces a
checkout, stashes or overwrites an ignored file that the trunk now tracks. When the trunk is checked out in another worktree, a
linked worktree is detached at the remote trunk instead, and the output names
`workit gc --worktrees --apply` to remove it once you are done. Otherwise the
checkout stays on the branch and the output says why, for example `it has 1
uncommitted change (wip.txt)`. The directory stays, unless it is a worktree
Workit made.

### Merging from inside the worktree

A worktree Workit made is detached at the remote trunk, marked as landed, and
moved to the trash as soon as no process has its working directory in it:

- at the end of the same command, when nothing is in it;
- otherwise (usually your own shell is still there) by the next `workit pr
  merge` or `workit verify-delivery merge` in the repository, or by `workit gc
  --worktrees --apply`. The output names the process that holds it.

Workit reads working directories from `/proc`, so on macOS and Windows the
worktree always waits for that next command, which then cannot see other
processes in it.

A merged worktree that was kept for another reason (uncommitted changes, an
active session) is marked too, so a later merge removes it once the reason is
gone. If you commit or switch branch in a marked worktree, it is yours again:
the mark is dropped, the output says `it moved since its merge`, and no later
merge removes it. `workit gc --worktrees --apply` does once the new work landed.

### Keeping things

Two opt-outs leave finished work in place:

- **Workspace `cleanup: "keep"`** (default `"auto"`, inherited from an
  enclosing workspace like `trailers`). Nothing is removed or stopped after a
  merge, and the output says `kept: workspace cleanup keep`. Registered
  processes in that workspace are also left running by session-end stops and
  the orphan reap; `workit stop <id>` still stops one by hand. See
  [Configuration](configuration.md#cleanup-when-work-finishes).
- **A keep decision**, recorded in the user's words:

  ```bash
  workit ledger decision "keep the demo" --why "<the user's words>" --keep proc:<id>
  workit ledger decision "keep the spike" --why "<the user's words>" --keep branch:feature/spike
  workit ledger decision "keep the review copy" --why "<the user's words>" --keep worktree:../review
  ```

  `branch:` keeps that local branch, its worktrees and their processes;
  `worktree:` keeps that worktree and its branch; `proc:` keeps that registered
  process running, and with it the worktree it runs in. Cleanup names the
  decision id when it skips an item. A later decision that supersedes it
  (`--supersedes <id>`) lifts the keep, including the registry's keep mark on
  a `proc:` process, unless the new decision keeps the same item again.
  `--keep` is refused with `--by decider`: only the user keeps their work.
  Each cleanup reads the keeps again right before it removes an item, so one
  recorded while a cleanup runs still counts. A keep of something whose
  deletion has begun came too late: the command says so, names the commit,
  records nothing and exits with an error. While another command works on the
  same item the keep waits, 3 seconds at most, and then says who is busy. A keep
  of a name that is not here is recorded, and the output says so.

## Sweeping leftovers: `workit gc --worktrees`

```bash
workit gc --worktrees           # dry run: list what would go, with sizes
workit gc --worktrees --apply   # move it to the trash, and purge what expired
```

The command looks at every worktree in `git worktree list` and lists one for
removal only when all of these hold:

- It is in a Workit location: the managed root, the old
  `~/.cache/workit-wt/` root, a legacy `<repo>-wt/` or `workit-wt/` directory
  beside a project, or the temp directory (scratch worktrees). A worktree elsewhere qualifies only if
  `workit fanout worktree create` made it.
- Its commit is on the trunk. That means either merged normally, or
  squash-merged with the whole branch diff equal to one trunk commit,
  whitespace included (this needs git 2.39; an older git keeps the worktree).
  A worktree that `workit pr merge` or `workit verify-delivery merge` cleaned up
  after, but had to leave, counts as merged while its branch is still at the
  commit that merged. Without that record, a squash merge within three lines of
  another trunk change is not recognised, and the worktree stays.
- It has no uncommitted changes, no gitignored files that cannot be rebuilt
  (see above), no other worktree inside it, and is not locked. A lock without a
  reason is never removed, since git writes the same empty file for yours; the
  output names the `git worktree unlock` for one you did not make.
- It is not in use (see [In use](#in-use)), and no rebase, bisect, merge,
  cherry-pick or revert is in progress in it (the output says which).
- No decision keeps it or its branch, and it runs no registered process this
  session may not stop.
- It holds finished work: a commit was made on its branch, or the branch's own
  remote branch (the same full name) is gone, or a merge detached the worktree on
  the trunk and marked it. A branch without a commit of its own is
  new, not merged, also after it took in the trunk by a merge or a fast-forward.
  Its worktree is kept until it has gone unused for 24 hours, and so is any other
  detached worktree, such as a reviewer's.
- It is not where an open slice of a fan-out plan works. A slice is open until
  its work landed or `workit fanout worktree release <slice> --name <plan>` ends
  it; until then its worktree, branch and scratch dir stay, however old, also
  when the branch was renamed. The output names that command, which works when the
  worktree or the plan file is gone too. A plan file or a ledger that cannot be
  read keeps what may be a slice's.
- It is not the main checkout or the checkout the command runs in.

Registrations whose directory no longer exists are listed as `stale`, and
`--apply` prunes them. Git prunes all of them or none, so when a decision keeps
one, or the keep decisions cannot be read, they all stay.

With `--apply`, Workit checks each listed worktree again right before it
removes it: one that moved, got a change or came into use meanwhile is kept.
It moves the worktree to the [trash](#the-trash) and deletes its local branch
(never a long-lived one). It also deletes what has been in the trash for 14
days, and then the legacy `-wt` directory or managed `<repo>` directory if that
leaves it empty (and the old `~/.cache/workit-wt/` root once nothing is left in
it). An already empty
`<repo>-wt/` directory beside the project is removed too (the dry run lists
it); a non-empty one is never touched. It also
deletes local branches whose remote branch is gone (`git fetch --prune`
reports them as `[gone]`) and whose commits are on the trunk. A gone branch
that is not merged, or that is long-lived (see
[Sweeping branches](#sweeping-branches-workit-gc---branches)), is kept and
listed. Everything removed goes into one
`cleanup.removed` ledger row.

Everything not listed for removal is reported as `kept` with the reason. For
merge checks, the trunk is the remote's default branch as last fetched, so run
`git fetch --prune` first to see recent merges.

## In use

Neither merge cleanup nor `workit gc --worktrees` removes a worktree that is in
use, however merged it is. It is kept, with the reason, when:

- a check holding the heavy machine lease (`workit lock status`) runs with its
  working directory inside it;
- a process has its working directory in it (Linux only);
- another session was active in it in the last 15 minutes: its live-session
  marker, written on edits and commands that change files, has a heartbeat that
  recent. A session whose recorded process has ended does not count. A process
  that still runs proves nothing by itself, because all OpenCode sessions share
  one server process;
- a helper is at work in it or on its branch: its host recorded the start in the ledger,
  says that the helper is busy, and still runs. This holds for a helper in a
  detached worktree and for one that has only read so far, and ends with its run, 12 hours after its last sign at the
  latest.

The session running the command never holds a worktree against itself, and
neither does its family: its lead, and the lead's subagents and workers. Two
exceptions: a helper at work holds its worktree against its lead too, and for
`workit gc --auto`, which nobody asked for, the family counts like anyone else.

## Sweeping branches: `workit gc --branches`

```bash
workit gc --branches           # dry run: list which local branches would go, and why
workit gc --branches --apply   # delete them
```

The command looks at every local branch except the trunk and deletes one only
when its work is provably on the trunk:

- **Merged PR.** Its tip is exactly the head of a PR that was merged into the
  trunk or a long-lived branch. This covers squash merges. The check needs the
  forge; without it (no push remote, no credentials, offline), the output says
  `merged-PR check skipped` and only the git proofs below apply. One call reads
  the PRs of every branch.
- **Every commit on the trunk.** No commit is missing from the trunk by patch
  id, whitespace included, and no merge commit holds an edit of its own. A
  branch with no commits off the trunk at all counts too.
- **Squash proof.** The whole branch diff equals one trunk commit's patch.

A branch is kept, with the reason, when:

- it is the trunk or a long-lived branch: the policy's default target,
  git-flow `develop` and production, every release track's branches, any
  protected name, and, whatever the policy, `main`, `master`, `develop`,
  `production`, `staging`, `release/*` and `hotfix/*`. Delete one of those by
  hand when you are done with it;
- a decision keeps it. A ledger that cannot be read keeps every branch;
- `workit gc --restore` brought it back in the last 7 days and it got no new
  commit since (`restored <day>, kept until <day>`): no other cleanup takes it either;
- it is checked out in any worktree, including a host's own isolated worktree
  (Claude Code's `.claude/worktrees/agent-*`, branch `worktree-agent-*`). Those
  directories belong to the host: Workit deletes their branch once nothing has
  it checked out, and never removes the directory. The same goes for the worktree
  of a thread in T3 Code, in its own folder or in the one you chose there;
- it has an open PR, more than 50 PRs, or the PR lookup failed;
- its PR was merged into another work branch (a stack parent), not into the
  trunk or a long-lived branch;
- it has a commit that is not on the trunk by patch id;
- it has no commits of its own (a merge of the trunk is none) and was created or
  moved in the last 24 hours, or is the branch of an open slice.

With `--apply`, each branch is deleted only if its tip has not moved since it
was checked, and one `cleanup.removed` ledger row lists every deleted branch
with its tip. `workit gc --restore <branch>` brings it back for 14 days. As with `--worktrees`, the trunk is the remote's default branch
as last fetched, so run `git fetch --prune` first.

On repositories with many local branches, `workit gc --branches` checks merged
ancestors in one `git for-each-ref --merged` call and queries the forge in
batches (40 branches per GraphQL call, each with its own timeout) before running
git patch-id checks only on branches not settled by a merged or open PR. If a
huge repository still hits the time budget (45 seconds), Workit saves a resume
cursor (`<store>/gc-branches-cursor.json`, valid for 24 hours), prints how many
branches remain, and resumes from where it stopped on the next `workit gc
--branches` (or explicitly via `workit gc --branches --continue`).

Every `workit gc` form refuses an option it does not know (exit 2) and changes
nothing, so a script written for another Workit version never runs the wrong
cleanup.

## Automatic background sweep: `workit gc --auto`

```bash
workit gc --auto           # run safe automatic cleanup (at most once per 10 minutes)
workit gc --auto --force   # bypass the 10-minute rate limit
```

Workit triggers `workit gc --auto` detached (`stdio: "ignore"`, zero hook
latency) at session start, session end, stop, after `workit pr merge`, and after
`workit handoff`, rate-limited to at most once every 10 minutes via atomic lock
and stamp files under `<state>/gc/`.

It runs only strictly safe automatic cleanups and respects workspace
`cleanup: "keep"`, keep decisions, uncommitted/unpushed work, active sessions,
and `KEEP` files:

- moves merged, clean, Workit-owned worktrees to the 14-day trash, deletes
  merged gone-remote branches (with 14-day backup refs), and purges expired
  trash entries;
- prunes expired hook and state markers;
- prunes merged ledger `check` rows older than 30 days;
- removes empty owned scratch folders whose session has ended (never touching
  active, in-use, or `KEEP` folders), and [packs](#old-notes) those with content
  that nobody used for 7 days: at the lowest priority, the biggest first, and no
  new folder after two minutes. The next sweep goes on.

When nothing was cleaned up and nothing needs your attention, `--auto` is
completely silent and writes no notice. When it cleaned something up or found
items needing review (such as notes it had to leave), it writes a
single summary line to `<state>/gc/pending-notice.json` that the next hook
surfaces once and clears. For each worktree it moved to the
trash, up to three, the line has the `workit gc --restore <name>` that brings
back its files, branch and scratch dir.

## Sweeping scratch folders: `workit gc --scratch`

```bash
workit gc --scratch              # dry run: list scratch folders, the biggest first, with age, owner and use
workit gc --scratch --apply      # pack what is over, and remove empty folders
workit gc --scratch --end <name> # you say that this work is over: pack it now
```

`workit gc --scratch` inspects subfolders under `<state>/scratch/` (worker
scratch dirs and `<state>/scratch/sessions/<session>`) and, inside a checkout,
`<checkout>/.workit-scratch/`. For each folder it lists recursive size, age
since last modification, owner session (from `.workit-owner.json`, the
`sessions/<id>` directory name, or a live-session marker for a gone worktree),
and whether a running process uses it.

- A folder is [packed](#old-notes), not deleted, once nobody wrote or read a
  file in it for 7 days (reading puts it off for at most 30 days after the last
  write, since one search over the disk reads every folder), no `KEEP` file, process or heavy-check lease holds it,
  its session has ended and its worktree is gone. `workit gc --auto` does the
  same by itself, except in a checkout's own `.workit-scratch`.
- One whose owner is **unknown** is packed after 7 days too. It is **never**
  deleted, unless you end it with `--end`. An agent cannot do that: it gets the
  command to hand to you.
- A session whose process still runs keeps its folder however idle it is. Where
  one process runs many sessions (OpenCode's server, a shared Codex process) that
  proves nothing: there a session counts as over 14 days after it was last at
  work, by the host's own record and Workit's. When neither says, it stays.
- Folders owned by an active session (including the caller's session family),
  holding a `KEEP` file, or backed by a worktree that still exists on disk are
  always kept. So is the folder of an open slice whose worktree is gone.
- On Linux, Workit probes `/proc/<pid>/cwd` to see whether any process has its
  working directory inside a scratch folder. On macOS and Windows `/proc` is
  not available, so Workit can only see its own working directory and relies on
  live-session markers, heavy leases, `KEEP` files, and the idle age window
  (reporting `use unknown` in dry-run output).

## Old notes

Finished work leaves notes, pictures, scripts and logs in its scratch folder.
Workit packs such a folder into one small file and keeps it, so you can still
look something up months later:

```bash
workit gc --packed                     # list the packed folders, with their first notes
workit gc --packed --find <word>       # which one says something about it?
workit gc --packed --find <word> --all # search every file, not only names and first lines
workit gc --restore <name>             # put a folder back in its place
```

- Each is an ordinary `<state>/old-notes/<repo>/<slice>.tar.zst`, or `.tar.gz`
  where the runtime has no zstd. `tar -xf` opens it without Workit. The
  `<slice>.json` beside it says when it was packed, from which branch and pull
  request, and how its notes begin.
- Nothing is removed that was not compared with the packed file byte for byte. So
  all of a folder is packed, also `node_modules`, a Python environment or a cache:
  the packed file is written, read back and compared, then each file goes by
  itself, and a directory only when it is empty. A kill or a full disk in the
  middle loses nothing, and the next sweep finishes. A file that changed
  meanwhile stays.
- The list counts a `node_modules`, `.venv`, `venv`, `__pycache__` or `.cache` in
  one line with its files and size, without the first lines of what is in it. A
  search of the files (`--all`) looks there too and shows those hits last.
- `came free` can be less than the size of the files. Bun and pnpm give a package
  in `node_modules` a second name in their cache, and then it frees nothing.
- A folder with 150,000 files (1.9 GB) took half a minute and 200 MB of memory,
  on Node somewhat more. A run that is stopped in the middle (a shutdown, a kill)
  begins that folder anew a day later, after the others. After three such stops the
  cleanup says so once and leaves the folder as it is; `workit gc --scratch --apply` still packs it.
- Links are kept as links and never followed.
- Files come back with their content, mode and time. Folders get the time of the
  restore, and two names of one file (hard links) come back as two files.
- First lines and what a search finds are shown with secrets masked. The packed
  file has them as they were, readable only by you.
- A folder stays, with the reason, when it holds a git worktree of a repository
  outside it (or a repository with a worktree outside), a file of another user, a
  socket or a pipe, or a name or link target that is not UTF-8. When the other
  side of a worktree is gone, the folder is packed if that lay in your home or a
  temp folder, and the index says so. Elsewhere it stays: the disk may only not be
  connected.
- When a session goes on whose folder was packed meanwhile, its agent gets one
  line with the folder and the `workit gc --restore` command: when the session
  starts or is resumed, after a compaction, and with your first message after a
  week. `workit fanout worktree create` names the earlier folder of a slice the
  same way. Nothing is unpacked unasked, since that can take gigabytes. The
  command also works when an empty folder was made in that place since; it never
  writes over one that holds anything.
- `--find` looks at names and first lines, and opens the packed files only when
  these say nothing or with `--all`.
- A restore keeps the packed file. It changes nothing when something else has
  the place.
- A folder of a released slice, or of a worktree that left the trash, waits
  there until nobody used it for 7 days. `--packed` lists it with its path, and
  `--restore` brings it back as well.
- Packed notes and pictures are kept for 400 days after their last use, or after
  they were packed when that was later, and no size limit takes them earlier.
  Scripts and logs have the same 400 days; when all of them together are over 5 GB
  packed, the oldest go first.
- Anything is deleted only when its work is on the trunk or you ended it with
  `--end`, no question about it waits for you, nothing [keeps](#keeping-things)
  it, and a week has gone since you saw a notice. `--packed` says until when each
  one is kept. Work nobody has a record of stays.
- The notice comes with a message that you type. Where the app draws no line of a
  hook (Antigravity's terminal, an OpenCode or Antigravity thread of T3 Code) the
  agent is asked to say it, and it counts only once its answer has it. A Claude
  Code or Codex thread of T3 Code does not show it, and the desktop apps and
  editors of Claude Code and Codex were not tried: there it waits until you write
  in another window, and nothing is deleted before.
- Listing with `--packed`, a search that finds a folder, and a restore count as
  use: the 400 days begin again.
- A folder that cannot be packed stays as it is, is named with the reason, and
  is tried again a day later.

## Sweeping remote branches: `workit gc --remote`

```bash
workit gc --remote                             # dry run: list merged, unmoved remote branches
workit gc --remote --apply                     # back up locally (14 days) and delete them
workit gc --remote --include-others            # include merged branches authored by others
workit gc --remote --remote-name upstream      # target a specific remote
```

`workit gc --remote` cleans up remote branches whose PR/MR was already merged
(for example merged on the web or before merge cleanup ran), using the normal
`push` grant rather than the `release` grant.

Without `--apply` (or with `--dry-run`), it only lists eligible branches and
deletes nothing. A remote branch is eligible only when **all** of the following
hold:

- it is a branch under `refs/heads/*` (tags are never listed or deleted);
- it is not the default branch, a long-lived or policy-protected branch
  (`main`, `master`, `develop`, `production`, `staging`, `release/*`,
  `hotfix/*`, release track branches, or configured protected branches), or
  marked protected by the forge;
- no open PR/MR uses it as its base (`baseRefName`) or head branch, and no
  ledger `--keep` decision holds it;
- its merged PR/MR belongs to this repository (never a fork / cross-repository
  PR);
- its PR/MR author matches your authenticated forge login (pass
  `--include-others` to include other authors);
- its live remote tip SHA still equals the merged PR's head SHA (a branch with
  new commits pushed after merge is never listed or deleted).

Unmoved branches whose PR/MR was closed without merging are listed separately
under `closed (not merged) — never deleted:` and are never deleted, even with
`--apply`.

With `--apply`, Workit first fetches any missing commit objects and writes a
14-day local backup ref under `refs/workit/trash/` (`workit gc --restore <name>`
recovers it), then atomically deletes each remote branch with
`--force-with-lease=refs/heads/<branch>:<sha>` so a concurrent push aborts the
delete safely. One `cleanup.removed` ledger row records everything deleted.

## Sweeping stored logs: `workit gc --store`

`workit check` keeps each log in the clone's `store.db`
(`<git-common-dir>/workit/store.db`) while a ledger row names it.

```bash
workit gc --store           # dry run: count the logs that would go, with sizes
workit gc --store --apply   # drop them
```

It drops a stored log only when no ledger row names its digest and it was
last stored more than 30 days ago. A ledger it cannot read drops nothing. The
log file whose path `workit check` prints is a separate copy, which plain
`workit gc` prunes (newest 200, 30 days).

## Config backups of upgrade and uninstall

`workit upgrade` and `workit uninstall` copy each config file they change to
`<state>/upgrades/<time>/` (`<time>-uninstall/` for an uninstall) first. The
copies can hold secrets, so plain `workit gc` removes old ones.
`workit gc --dry-run` lists each folder it would remove and why.

A folder goes only when every file in it has three newer copies made by the
same command, and the third newest was made at least 90 days later. A copy is
newer only when both its file time and its folder's name are later, so the
copies of the last run always stay, also with a wrong clock or after a restore
that changed the file times. When in doubt Workit keeps the folder. These always stay, and the output names them:

- a folder that also holds an old CLI or a wrapper of yours (`cli-copies/`),
  since that may be the only copy;
- a folder that holds anything else that is not a config copy;
- a folder whose run was stopped before it finished its copies;
- `manual`, and any folder with another name.

An upgrade that succeeds keeps no copy of a file it left unchanged. Delete a
folder by hand when you want its copies gone sooner.

## Regenerable directories

A build that copies or generates files into gitignored directories leaves them
in every worktree it ran in. List those directories in the repo's committed
`.workit/checks.json`, and cleanup treats their ignored files like
`node_modules`:

```json
{
  "checks": { "test": ["bun", "run", "test"] },
  "cleanup": { "regenerable": ["packages/*/skills", "packages/*/assets"] }
}
```

Each entry is a glob relative to the repository top. `*` matches within one
path segment and `**` across segments; other glob syntax, absolute paths and
`..` are refused. An ignored path is regenerable when it, or any directory
above it, matches an entry. The list adds to the built-in one; it never
removes a built-in name. Cleanup reads it from the checkout it runs in (a
linked worktree without its own `.workit/` reads the main checkout's).

Everything ignored under a regenerable directory is deleted when the worktree is
trashed and no restore brings it back, including a file a tool would not
rebuild and a clone of another repository: `dist/sub/.env` is discarded, and so is
`packages/x/skills/notes.md` with the entry above. Keep files you want
outside those directories.

A `cleanup` value with the wrong shape (an entry that is not a string, a
`cleanup.regenerable` that is not a list, an unknown key) makes the whole
checks config invalid, as a bad `gates` entry does: `workit check` names
`cleanup.regenerable` and the problem, and cleanup uses only the built-in list
until it is fixed.

## Limits

- Merge cleanup reads the branch tip, stops processes, and checks every
  worktree's admin dir for a rebase, merge, cherry-pick, revert or bisect
  before it deletes the branch. The delete is compare-and-delete
  (`git update-ref -d <ref> <old head>`), so a commit that lands at any point
  keeps the branch. An operation that starts in the milliseconds between that
  check and the delete is not seen; its worktree still holds the commits it
  started from, and `git reflog` in it finds them.
- An admin dir Workit cannot read keeps the branch, with a note.
- Ignored files under a regenerable directory go for good, whatever they are.
- An edit made in the milliseconds between the last check and the move goes to
  the trash with the worktree.
- The 5 GB limit of the trash is per repository and cannot be configured.
  Without build output an entry is about the size of a checkout.
- On macOS and Windows Workit cannot see which processes have their working
  directory in a worktree or scratch folder (only Linux `/proc/<pid>/cwd`
  exposes this, and not for another user), so a worktree merged from inside
  waits for the next cleanup command and `workit gc --scratch` relies on
  live-session markers, heavy leases, `KEEP` files and idle age.
- A clean filter that drops part of a file hides edits to that part from git,
  and from Workit: a restore within 14 days has them. The exception is
  `workit pr merge` run inside the worktree when the trunk changed that file
  too: git overwrites it when it leaves the branch, before the move.
- `workit fanout worktree release` and `git worktree remove` do not use the
  trash.
