// Bring a branch's freshly fetched base into it with a merge, through the
// repository's own hooks (#1200): the engine behind `workit git merge`, for a
// PR branch where a rebase is unwanted or conflicts. History is kept, so the
// next push needs no force. A clean merge is committed with `gitCommit` (the
// linted message, the session trailer, the commit.recorded row, every commit
// hook); a conflict stops with the merge in progress and lists the paths, and
// `--continue` commits the resolution the same way. `--abort` restores the
// branch.
import { readFileSync } from "node:fs";
import path from "node:path";
import { isProtectedTarget } from "../core/branch";
import { CONFLICT_MARKERS, gitKeepingChangelog } from "../core/changelog-merge";
import { mendCommand, sideFindingLine, stoppedChangelogs } from "../core/changelog-sides";
import type { LedgerActor } from "../ledger";
import { failure, success, type ForgeResult } from "../forge/types";
import { defaultBase } from "./default-base";
import {
  gitCommit,
  git,
  gitError,
  inProgressFailure,
  operationInProgress,
  type CommitOutcome,
} from "./ops";
import {
  currentBranch,
  fetchRefs,
  GIT_TIMEOUTS,
  pushRemoteName,
  remoteNames,
  resolveRef,
} from "./rev";

const short = (sha: string): string => sha.slice(0, 12);

export type MergeInOutcome = {
  branch: string;
  base: string;
  baseSha: string;
  previous: string;
  head: string;
  /** `merged` (a merge commit), `fast-forward`, or `up-to-date` (nothing to bring in). */
  result: "merged" | "fast-forward" | "up-to-date";
  /** The merge commit `gitCommit` made, with its trailer and ledger row. */
  commit: CommitOutcome | null;
  /** The command that publishes the result; null when nothing changed. */
  next: string | null;
};

/** A conflict: the merge is left in progress; `conflicts` names the paths. */
export type MergeInConflict = {
  ok: false;
  code: "failed";
  error: string;
  unblock: string;
  conflicts: string[];
};

export type MergeInOptions = {
  /** The merge commit's message; default `chore: merge <base> into <branch>`. */
  message?: string | null;
  trailers?: readonly string[];
  actor: LedgerActor;
  env?: NodeJS.ProcessEnv;
};

const CONTINUE = "workit git merge --continue";
const ABORT = "workit git merge --abort";

/** `origin/main` -> remote origin, branch main (the longest remote name that prefixes it). */
function remoteBranchOf(cwd: string, base: string): { remote: string; branch: string } | null {
  const remote = remoteNames(cwd)
    .filter((name) => base.startsWith(`${name}/`) && base.length > name.length + 1)
    .toSorted((a, b) => b.length - a.length)[0];
  return remote ? { remote, branch: base.slice(remote.length + 1) } : null;
}

/** The base, fetched when it is a remote-tracking branch and read from refs/remotes. */
function freshBase(cwd: string, named: string | null): ForgeResult<{ base: string; sha: string }> {
  const base = named ?? defaultBase(cwd);
  if (!base)
    return failure(
      "not_found",
      "no default base found (origin/HEAD, origin/main, main …)",
      "workit git merge <base>",
    );
  if (base.startsWith("-")) return failure("invalid_input", "the base must name a ref");
  const tracked = remoteBranchOf(cwd, base);
  if (tracked) {
    const fetched = fetchRefs(cwd, tracked.remote, [
      `+refs/heads/${tracked.branch}:refs/remotes/${tracked.remote}/${tracked.branch}`,
    ]);
    if (!fetched.ok)
      return failure(
        fetched.code,
        `${fetched.error}; nothing was merged from a stale ${base}`,
        `workit git merge ${base}  # retry once the remote answers`,
      );
  }
  const ref = tracked ? `refs/remotes/${tracked.remote}/${tracked.branch}` : base;
  const sha = resolveRef(cwd, `${ref}^{commit}`);
  if (!sha) return failure("not_found", `base ${base} does not resolve to a commit`);
  return success({ base, sha });
}

const conflictedPaths = (cwd: string): string[] =>
  git(cwd, ["diff", "--name-only", "--diff-filter=U"])
    .stdout.split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/**
 * What to do at a stop, the command first: Workit mends a changelog it can
 * mend, a person resolves the rest, and `--continue` checks both.
 */
function wayOn(
  cwd: string,
  conflicts: readonly string[],
  unsure: readonly string[],
  undo: string,
): string {
  const stopped = stoppedChangelogs(cwd);
  const mends = new Set(stopped.filter(({ mendable }) => mendable).map(({ file }) => file));
  const right = new Set(unsure.filter((file) => !stopped.some((one) => one.file === file)));
  const byHand = conflicts.filter((file) => !mends.has(file) && !right.has(file));
  const [first, ...then] = [...[...mends].map((file) => mendCommand(cwd, file)), CONTINUE];
  return byHand.length
    ? `resolve ${byHand.join(", ")} (no conflict markers left), then ${[first, ...then].join(", then ")}  # or ${undo}`
    : `${first}  # ${then.length ? `then: ${then.join(", then ")}; ` : ""}or ${undo}`;
}

/** The next push: plain once the branch is on its push remote, else with an upstream. */
const nextPush = (cwd: string, branch: string): string => {
  const remote = pushRemoteName(cwd, branch);
  return remote !== null && resolveRef(cwd, `refs/remotes/${remote}/${branch}`) !== null
    ? "workit git push"
    : "workit git push --set-upstream";
};

/** The branch a merge may run on: checked out, not protected, no tracked change. */
function mergeableBranch(cwd: string): ForgeResult<{ branch: string; previous: string }> {
  const branch = currentBranch(cwd);
  if (!branch) return failure("invalid_input", "HEAD is detached; merge into a branch");
  if (isProtectedTarget(cwd, branch))
    return failure(
      "blocked",
      `protected_branch: ${branch} is protected by the workspace branch policy; workit never merges into it`,
      "workit git branch <feature/name>  # merge the base into a feature branch",
    );
  const dirty = git(cwd, ["status", "--porcelain", "--untracked-files=no"]);
  if (!dirty.ok) return failure("failed", `git status failed: ${gitError(dirty)}`);
  if (dirty.stdout.trim())
    return failure(
      "blocked",
      `uncommitted changes to tracked files; workit merges into a clean ${branch} only`,
      "workit git commit -m '<msg>' -- <paths>  # or stash them, then rerun",
    );
  const previous = resolveRef(cwd, `refs/heads/${branch}`);
  if (!previous) return failure("not_found", `branch ${branch} has no commit to merge into`);
  return success({ branch, previous });
}

/** The merge commit through `gitCommit`; a refusal leaves the merge in progress. */
function commitMerge(
  cwd: string,
  message: string,
  options: MergeInOptions,
): ForgeResult<CommitOutcome> {
  const committed = gitCommit(cwd, {
    message,
    staged: true,
    allowEmpty: true,
    trailers: options.trailers ?? [],
    actor: options.actor,
    ...(options.env ? { env: options.env } : {}),
  });
  if (committed.ok) return committed;
  return failure(
    committed.code,
    `${committed.error}\nthe merge is still in progress: fix what was refused, then ${CONTINUE}`,
    committed.unblock ?? `${CONTINUE}  # or ${ABORT}`,
  );
}

/** `workit git merge [<base>]`: merge the fresh base into the checked-out branch. */
export function mergeIn(
  cwd: string,
  named: string | null,
  options: MergeInOptions,
): ForgeResult<MergeInOutcome> | MergeInConflict {
  const progress = operationInProgress(cwd);
  if (progress?.operation === "merge")
    return failure(
      "blocked",
      "merge_in_progress: a merge is already in progress",
      `resolve the conflicts, then ${CONTINUE}  # or ${ABORT}`,
    );
  if (progress) return inProgressFailure(progress.operation, "merge");
  const ready = mergeableBranch(cwd);
  if (!ready.ok) return ready;
  const { branch, previous } = ready.data;
  const fresh = freshBase(cwd, named);
  if (!fresh.ok) return fresh;
  const { base, sha: baseSha } = fresh.data;
  if (remoteBranchOf(cwd, base)?.branch === branch || base === branch)
    return failure("blocked", `${branch} is its own base (${base}); nothing to merge`);
  const done = (
    result: MergeInOutcome["result"],
    commit: CommitOutcome | null,
  ): ForgeResult<MergeInOutcome> => {
    const head = resolveRef(cwd, "HEAD") ?? previous;
    return success({
      branch,
      base,
      baseSha,
      previous,
      head,
      result,
      commit,
      next: result === "up-to-date" ? null : nextPush(cwd, branch),
    });
  };
  if (git(cwd, ["merge-base", "--is-ancestor", baseSha, previous]).ok)
    return done("up-to-date", null);
  const env = { ...(options.env ?? process.env), GIT_EDITOR: "true", GIT_MERGE_AUTOEDIT: "no" };
  // Nothing of the branch's own on top of the base: no merge commit to make.
  if (git(cwd, ["merge-base", "--is-ancestor", previous, baseSha]).ok) {
    const forwarded = git(cwd, ["merge", "--ff-only", "--quiet", baseSha], {
      env,
      timeoutMs: GIT_TIMEOUTS.worktree,
    });
    if (!forwarded.ok)
      return failure(
        "failed",
        `fast-forward of ${branch} to ${base} failed: ${gitError(forwarded)}`,
      );
    return done("fast-forward", null);
  }
  const message = options.message?.trim() || `chore: merge ${base} into ${branch}`;
  // --no-commit: the merge commit is gitCommit's, so it runs every commit hook
  // and carries the session trailer; -m seeds MERGE_MSG for --continue.
  const { run: started, unsure } = gitKeepingChangelog(cwd, (config) =>
    git(
      cwd,
      [
        ...config,
        "-c",
        "merge.autoStash=false",
        "merge",
        "--no-ff",
        "--no-commit",
        "-m",
        message,
        baseSha,
      ],
      { env, timeoutMs: GIT_TIMEOUTS.worktree },
    ),
  );
  const inProgress = operationInProgress(cwd)?.operation === "merge";
  const conflicts = started.ok ? [] : conflictedPaths(cwd);
  // Exit 1 with nothing left unmerged: only changelogs stopped it, and they are settled.
  if (!started.ok && !(started.status === 1 && inProgress && !conflicts.length)) {
    if (conflicts.length && inProgress)
      return {
        ok: false,
        code: "failed",
        error: `merge_conflict: merging ${base} (${short(baseSha)}) into ${branch} conflicts in ${conflicts.join(", ")}; the merge is in progress${unsure.map(({ why }) => `\n${why}`).join("")}`,
        unblock: wayOn(
          cwd,
          conflicts,
          unsure.map(({ file }) => file),
          `${ABORT} to return ${branch} to ${short(previous)}`,
        ),
        conflicts,
      };
    if (inProgress) git(cwd, ["merge", "--abort"]);
    return failure(
      "failed",
      `merge of ${base} into ${branch} failed: ${gitError(started)}; ${branch} is unchanged at ${short(previous)}`,
    );
  }
  if (!inProgress) return done("up-to-date", null);
  const committed = commitMerge(cwd, message, options);
  if (!committed.ok) return committed;
  return done("merged", committed.data);
}

/** MERGE_MSG without git's comment lines (the `# Conflicts:` list), or null. */
function mergeMessage(cwd: string): string | null {
  const file = git(cwd, ["rev-parse", "--git-path", "MERGE_MSG"]).stdout.trim();
  if (!file) return null;
  try {
    const text = readFileSync(path.resolve(cwd, file), "utf8")
      .split("\n")
      .filter((line) => !line.startsWith("#"))
      .join("\n")
      .trim();
    return text || null;
  } catch {
    return null;
  }
}

/** `workit git merge --continue`: stage the resolved paths and commit the merge. */
export function continueMerge(
  cwd: string,
  options: MergeInOptions,
): ForgeResult<MergeInOutcome> | MergeInConflict {
  if (operationInProgress(cwd)?.operation !== "merge")
    return failure(
      "invalid_input",
      "no merge is in progress",
      "workit git merge [<base>]  # start one",
    );
  const branch = currentBranch(cwd);
  if (!branch) return failure("invalid_input", "HEAD is detached; merge into a branch");
  const previous = resolveRef(cwd, "HEAD");
  const theirs = resolveRef(cwd, "MERGE_HEAD");
  if (!previous || !theirs)
    return failure("failed", "the merge's HEAD or MERGE_HEAD is unreadable");
  const top = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || cwd;
  const unmerged = conflictedPaths(cwd);
  const marked = unmerged.filter((file) => {
    try {
      return CONFLICT_MARKERS.test(readFileSync(path.join(top, file), "utf8"));
    } catch {
      return false;
    }
  });
  if (marked.length)
    return {
      ok: false,
      code: "failed",
      error: `merge_conflict: ${marked.join(", ")} still hold conflict markers; the merge is in progress`,
      unblock: `resolve ${marked.join(", ")}, then ${CONTINUE}  # or ${ABORT}`,
      conflicts: marked,
    };
  const wrong = stoppedChangelogs(cwd);
  if (wrong.length) {
    const files = wrong.map(({ file }) => file).join(", ");
    const [first, ...more] = wrong
      .filter(({ mendable }) => mendable)
      .map(({ file }) => mendCommand(cwd, file));
    return {
      ok: false,
      code: "failed",
      error: `merge_conflict: ${files} would not be right, so nothing was committed; the merge is in progress\n${wrong
        .flatMap(({ file, findings, marked: open }) =>
          open
            ? [`${file} still holds conflict markers`]
            : findings.map((one) => sideFindingLine(file, one)),
        )
        .join("\n")}`,
      unblock:
        more.length || !first || wrong.some(({ mendable }) => !mendable)
          ? `${[...(first ? [first, ...more] : []), ...wrong.filter(({ mendable }) => !mendable).map(({ file }) => `mend what is named in ${file}`)].join(", then ")}, then ${CONTINUE}  # or ${ABORT}`
          : `${first}  # then: ${CONTINUE}; or ${ABORT}`,
      conflicts: wrong.map(({ file }) => file),
    };
  }
  if (unmerged.length) {
    const added = git(top, ["add", "-A", "--", ...unmerged]);
    if (!added.ok) return failure("failed", `git add failed: ${gitError(added)}`);
  }
  const message =
    options.message?.trim() || mergeMessage(cwd) || `chore: merge ${short(theirs)} into ${branch}`;
  const committed = commitMerge(cwd, message, options);
  if (!committed.ok) return committed;
  const head = resolveRef(cwd, "HEAD") ?? previous;
  return success({
    branch,
    base: short(theirs),
    baseSha: theirs,
    previous,
    head,
    result: "merged",
    commit: committed.data,
    next: nextPush(cwd, branch),
  });
}

/** `workit git merge --abort`: drop the merge in progress and restore the branch. */
export function abortMerge(cwd: string): ForgeResult<{ branch: string | null; head: string }> {
  if (operationInProgress(cwd)?.operation !== "merge")
    return failure("invalid_input", "no merge is in progress");
  const before = resolveRef(cwd, "HEAD");
  const aborted = git(cwd, ["merge", "--abort"]);
  const head = resolveRef(cwd, "HEAD");
  if (!aborted.ok || !head || head !== before || operationInProgress(cwd) !== null)
    return failure(
      "failed",
      `git merge --abort failed: ${gitError(aborted)}`,
      `git -C ${cwd} merge --abort  # then check the branch is back at ${before ? short(before) : "its tip"}`,
    );
  return success({ branch: currentBranch(cwd), head });
}
