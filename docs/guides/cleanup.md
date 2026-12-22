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
is, and the output names it.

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
and `workit gc --worktrees` remove its merged, clean worktrees, and `--apply`
deletes the directory once it is empty. Until then, `workit doctor` reports it
as `info` in the `legacy_dirs` row. Worktrees from even older versions, beside
the project in `<repo>-wt/` or `workit-wt/`, are still swept too (see below).

## After a merge

Cleanup is on by default when work finishes. When `workit pr merge` lands a PR
and deletes its remote branch, Workit also:

1. stops the processes registered in the branch's worktree (`workit run --bg`
   dev servers, compose stacks, automation browsers; see
   [Background processes](processes.md));
2. removes the branch's worktree, if it is clean and Workit made it (under the
   managed root, or by `workit fanout worktree create`);
3. moves the checkout you ran the command in off the merged branch, when it is
   on it and clean (see [Your own checkout](#your-own-checkout));
4. deletes the local branch, once nothing has it checked out;
5. removes the worktrees of earlier merges that were still in use back then
   (see [Merging from inside the worktree](#merging-from-inside-the-worktree));
6. writes `cleanup.removed` ledger rows that list the stopped processes, the
   removed worktrees, the switched checkout and the deleted branch.

`workit verify-delivery merge` does the same once it confirms the merge and
the remote no longer has the branch, so a PR merged on the forge's website is
cleaned up too.

Some things are always kept, and the merge output says why:

- A worktree with uncommitted changes. The output names the changed paths.
  Commit, move or discard them, then run `workit gc --worktrees --apply`.
- A worktree holding gitignored files that a tool cannot rebuild, such as a
  `.env` or a local config. The output names them. Ignored files under
  `node_modules`, `.workit-scratch`, `dist`, `build`, `bin`, `target`,
  `coverage`, `.turbo`, `.next` or `.cache` are rebuilt by tools, so they never
  keep a worktree, and neither does a `node_modules` symlink (the link goes, its
  target stays). Only ignored files count: a committed `bin/` of scripts is
  part of the branch and is never touched.
  An old `.workit/` directory that an earlier Workit left in the checkout does
  not keep a worktree either, as long as every file in it is one of Workit's
  exact markers: the workspace marker that points at the shared store, the
  moved-store marker, a 2.x task stub, or a generated `.gitignore` (`*`). Any
  other file in it, or a marker with a field Workit did not write, keeps the
  worktree.
  A repo adds its own generated directories in `.workit/checks.json`
  (see [Regenerable directories](#regenerable-directories)).
- A worktree in use: a heavy check holds the machine lease from inside it, or
  another session is working in it (see [In use](#in-use)).
- A worktree with a rebase, `git am`, bisect, merge, cherry-pick or revert in
  progress: removing it would lose that operation's state.
- A worktree holding work `git status` does not show, or that only its directory
  holds (see [Work git hides](#work-git-hides)).
  A fanout worker's scratch dir is not in the worktree at all: it lives in
  `<state>/scratch/<repo>/<slice>` and goes with its worktree (removed only
  when it is a real directory you own there, never through a symlink), so
  Workit never asks a repository to ignore anything.
- A worker's scratch dir that holds a file named `KEEP`, at any depth (inside
  `node_modules` and `.git` does not count). Its worktree goes, the whole
  scratch dir stays, and the output names it. Put a `KEEP` file there when a
  handoff needs those files, and delete the dir yourself afterwards. On Linux a
  scratch dir some process has as its working directory stays too. This holds
  for merges and `workit gc --worktrees`; `workit fanout worktree release`
  still removes the scratch dir.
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

### Work git hides

Workit reads every file itself for this check, without git's fsmonitor or
untracked cache. A worktree also stays, with the reason, when it holds:

- a file flagged `assume-unchanged` or `skip-worktree` whose content differs
  from the index;
- another registered worktree, at any depth, or a repository of its own (a
  clone, a bare repository, a submodule's checkout), ignored directories such as
  `dist/` included. Only repositories under `node_modules` are dependencies;
- commits that no branch, remote, tag or stash reaches: in the worktree's
  reflog, on its detached HEAD, or under `refs/worktree/` or `refs/bisect/`. The
  output names them. Commits that landed, and the old copies a rebase leaves of
  them, do not count. The old version of an amended commit does;
- git settings of its own (`git config --worktree`), except sparse checkout's;
- changes a killed `workit git commit` set aside, or a git lock file;
- a directory that cannot be read.

If you do not need what the output names, run `git worktree remove <path>`.

### Your own checkout

When the checkout you ran `pr merge` or `verify-delivery merge` in is on the
merged branch, Workit moves it to the trunk and deletes the branch, but only
when all of these hold:

- the local branch tip is the merged head, or behind it;
- the checkout is clean: no tracked or untracked change that git does not
  ignore, and no rebase, merge, cherry-pick or bisect in progress;
- no other live session and no heavy-check lease holder works in it;
- the change is on the fetched remote trunk, by patch id (a squash merge
  counts);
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
removed as soon as no process has its working directory in it:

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

## Sweeping leftovers: `workit gc --worktrees`

```bash
workit gc --worktrees           # dry run: list what would go, with sizes
workit gc --worktrees --apply   # remove it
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
- It has no uncommitted changes, no gitignored files that cannot be rebuilt
  (see above), no [work git hides](#work-git-hides), and is not locked.
- It is not in use (see [In use](#in-use)), and no rebase, bisect, merge,
  cherry-pick or revert is in progress in it (the output says which).
- No decision keeps it or its branch, and it runs no registered process this
  session may not stop.
- It holds finished work: its branch has commits of its own or its remote
  branch is gone, or it is a Workit worktree detached on a trunk commit (what
  is left once its branch merged). A worktree with none of these (a detached
  scratch checkout elsewhere, or a slice a worker has just created) is kept
  until it has gone unused for 24 hours.
- It is not the main checkout or the checkout the command runs in.

Registrations whose directory no longer exists are listed as `stale`, and
`--apply` prunes them.

With `--apply`, Workit checks each listed worktree again right before it
removes it: one that moved, got a change or came into use meanwhile is kept.
It removes the worktree with `git worktree remove`, deletes its local branch
(never a long-lived one), and deletes the legacy `-wt`
directory or managed `<repo>` directory if that leaves it empty (and the old
`~/.cache/workit-wt/` root once nothing is left in it). An already empty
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
  one server process.

The session running the command never holds a worktree against itself, and
neither does its family: its lead, and the lead's subagents and workers.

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
- it is checked out in any worktree, including a host's own isolated worktree
  (Claude Code's `.claude/worktrees/agent-*`, branch `worktree-agent-*`). Those
  directories belong to the host: Workit deletes their branch once nothing has
  it checked out, and never removes the directory;
- it has an open PR, more than 50 PRs, or the PR lookup failed;
- its PR was merged into another work branch (a stack parent), not into the
  trunk or a long-lived branch;
- it has a commit that is not on the trunk by patch id;
- it has no commits of its own and was created or moved in the last 24 hours
  (a worker's fresh branch).

With `--apply`, each branch is deleted only if its tip has not moved since it
was checked, and one `cleanup.removed` ledger row lists every deleted branch
with its tip. As with `--worktrees`, the trunk is the remote's default branch
as last fetched, so run `git fetch --prune` first.

Every `workit gc` form refuses an option it does not know (exit 2) and changes
nothing, so a script written for another Workit version never runs the wrong
cleanup.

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

Everything under a regenerable directory goes with the worktree, including a
file a tool would not rebuild: `dist/sub/.env` is discarded, and so is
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
- Files under a regenerable directory go with the worktree, whatever they are.
- An edit made in the milliseconds between the last check and `git worktree
  remove` is seen only by git's own check, which does not look at ignored or
  flagged files.
- On macOS and Windows Workit cannot see which processes have their working
  directory in a worktree, and on Linux not those of another user.
- A clean filter that drops part of a file hides edits to that part from git,
  and from Workit.
