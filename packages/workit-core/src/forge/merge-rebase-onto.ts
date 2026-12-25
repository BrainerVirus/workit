// Replay a branch onto its freshly fetched base: the engine behind `workit git
// rebase` and `pr merge`'s changelog-only conflict path (#923). A conflict
// aborts the rebase, so the branch is left exactly where it was; a rewrite is
// recorded. A changelog both sides changed is merged by the driver's rules,
// whether git calls it a conflict (#791) or not (#1398), and the rebase goes on.
import { isProtectedTarget } from "../core/branch";
import { gitKeepingChangelog } from "../core/changelog-merge";
import { defaultBase } from "../git/default-base";
import { git, gitError, inProgressFailure, operationInProgress } from "../git/ops";
import {
  currentBranch,
  fetchRefs,
  GIT_TIMEOUTS,
  pushRemoteName,
  remoteNames,
  resolveRef,
} from "../git/rev";
import { actorFromEnv, appendObserved, type LedgerActor } from "../ledger";
import { failure, success, type ForgeResult } from "./types";

const short = (sha: string): string => sha.slice(0, 12);

export type RebaseOutcome = {
  branch: string;
  base: string;
  baseSha: string;
  previous: string;
  head: string;
  rebased: boolean;
  /** Commits on the branch after the base, once rebased. */
  commits: number;
  /** Changelog paths both sides changed, merged by the driver's rules on the way. */
  changelogMerged: string[];
  /** The command that publishes the result; null when nothing changed. */
  next: string | null;
  recorded: { id: string } | { error: string } | null;
};

/**
 * `origin/main` -> remote origin, branch main (the longest remote name that
 * prefixes it); a name under no remote -> null. A local branch literally named
 * `origin/main` never shadows the remote-tracking one (#928).
 */
function remoteBranchOf(cwd: string, base: string): { remote: string; branch: string } | null {
  const remote = remoteNames(cwd)
    .filter((name) => base.startsWith(`${name}/`) && base.length > name.length + 1)
    .toSorted((a, b) => b.length - a.length)[0];
  return remote ? { remote, branch: base.slice(remote.length + 1) } : null;
}

/**
 * The base to rebase onto, fetched when it is a remote-tracking branch and
 * then read from `refs/remotes/<remote>/<branch>`, never from a same-named
 * local branch.
 */
function freshBase(cwd: string, onto: string | null): ForgeResult<{ base: string; sha: string }> {
  const base = onto ?? defaultBase(cwd);
  if (!base)
    return failure(
      "not_found",
      "no default base found (origin/HEAD, origin/main, main …)",
      "workit git rebase --onto <base>",
    );
  if (base.startsWith("-")) return failure("invalid_input", "--onto must name a ref");
  const tracked = remoteBranchOf(cwd, base);
  if (tracked) {
    const fetched = fetchRefs(cwd, tracked.remote, [
      `+refs/heads/${tracked.branch}:refs/remotes/${tracked.remote}/${tracked.branch}`,
    ]);
    if (!fetched.ok)
      return failure(
        fetched.code,
        `${fetched.error}; nothing was rebased onto a stale ${base}`,
        `workit git rebase --onto ${base}  # retry once the remote answers`,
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

/** A conflict: `conflicts` names the paths. The rebase was aborted, unless the caller asked for `stay`. */
export type RebaseConflict = {
  ok: false;
  code: "failed";
  error: string;
  unblock: string;
  conflicts: string[];
};

/** Rebase the checked-out branch of `cwd` onto `onto` (default: the repo's default base). */
export function rebaseOnto(
  cwd: string,
  env: NodeJS.ProcessEnv,
  onto: string | null,
  actor: LedgerActor = actorFromEnv(env),
  /** Leave the rebase in progress where the changelog needs a person: its text is there to be mended. */
  stay = false,
): ForgeResult<RebaseOutcome> | RebaseConflict {
  const progress = operationInProgress(cwd);
  if (progress) return inProgressFailure(progress.operation, "rebase");
  const branch = currentBranch(cwd);
  if (!branch) return failure("invalid_input", "HEAD is detached; rebase a branch");
  if (isProtectedTarget(cwd, branch))
    return failure(
      "blocked",
      `protected_branch: ${branch} is protected by the workspace branch policy; workit never rebases it`,
      "workit git branch <feature/name>  # rebase a feature branch",
    );
  const dirty = git(cwd, ["status", "--porcelain", "--untracked-files=no"]);
  if (!dirty.ok) return failure("failed", `git status failed: ${gitError(dirty)}`);
  if (dirty.stdout.trim())
    return failure(
      "blocked",
      `uncommitted changes to tracked files; workit rebases a clean ${branch} only`,
      "workit git commit -m '<msg>' -- <paths>  # or stash them, then rerun",
    );
  const previous = resolveRef(cwd, `refs/heads/${branch}`);
  if (!previous) return failure("not_found", `branch ${branch} has no commit to rebase`);
  const fresh = freshBase(cwd, onto);
  if (!fresh.ok) return fresh;
  const { base, sha: baseSha } = fresh.data;
  if (remoteBranchOf(cwd, base)?.branch === branch || base === branch)
    return failure(
      "blocked",
      `${branch} is its own base (${base}); rebase a feature branch onto it instead`,
    );

  const rebaseEnv = { ...env, GIT_EDITOR: "true" };
  const rebase = (args: string[]) =>
    git(cwd, args, { env: rebaseEnv, timeoutMs: GIT_TIMEOUTS.worktree });
  const {
    run,
    merged: changelogMerged,
    unsure,
  } = gitKeepingChangelog(
    cwd,
    (config) =>
      rebase([
        ...config,
        "-c",
        "rebase.autoStash=false",
        "-c",
        "rebase.updateRefs=false",
        "rebase",
        "--quiet",
        // The resolved commit, not the name: `origin/main` may also be a local branch.
        baseSha,
      ]),
    (config) => rebase([...config, "rebase", "--continue"]),
  );
  if (!run.ok) {
    const conflicts = conflictedPaths(cwd);
    const stopped = operationInProgress(cwd) !== null;
    if (stay && stopped && unsure.length && conflicts.length)
      return {
        ok: false,
        code: "failed",
        error: `rebase_conflict: ${branch} conflicts with ${base} (${short(baseSha)}) in ${conflicts.join(", ")}; the rebase is in progress\n${unsure.join("\n")}`,
        unblock: `mend ${conflicts.join(", ")}, git add ${conflicts.join(" ")}, then git rebase --continue  # or git rebase --abort`,
        conflicts,
      };
    const aborted = stopped ? git(cwd, ["rebase", "--abort"]).ok : true;
    const restored = resolveRef(cwd, "HEAD") === previous && currentBranch(cwd) === branch;
    if (!aborted || !restored)
      return failure(
        "failed",
        `rebase of ${branch} onto ${base} failed and could not be undone: ${gitError(run)}`,
        `git -C ${cwd} rebase --abort  # then check ${branch} is back at ${short(previous)}`,
      );
    if (conflicts.length)
      return {
        ok: false,
        code: "failed",
        error: `rebase_conflict: ${branch} conflicts with ${base} (${short(baseSha)}) in ${conflicts.join(", ")}; the rebase was aborted and ${branch} is unchanged at ${short(previous)}${unsure.map((why) => `\n${why}`).join("")}`,
        unblock: `merge ${base} into ${branch}, resolve ${conflicts.join(", ")} and push with workit git push; or rebase by hand and push with workit git push --force-with-lease`,
        conflicts,
      };
    return failure(
      "failed",
      `rebase of ${branch} onto ${base} failed: ${gitError(run)}; ${branch} is unchanged at ${short(previous)}`,
    );
  }

  const head = resolveRef(cwd, "HEAD") ?? previous;
  const rebased = head !== previous;
  const count = git(cwd, ["rev-list", "--count", `${baseSha}..${head}`]);
  const commits = count.ok ? Number(count.stdout.trim()) || 0 : 0;
  const remote = pushRemoteName(cwd, branch);
  const published = remote !== null && resolveRef(cwd, `refs/remotes/${remote}/${branch}`) !== null;
  const next = rebased
    ? published
      ? "workit git push --force-with-lease"
      : "workit git push --set-upstream"
    : null;
  let recorded: RebaseOutcome["recorded"] = null;
  if (rebased) {
    const row = appendObserved(cwd, {
      type: "branch.rebased",
      actor,
      branch,
      base,
      baseSha,
      previous,
      head,
    });
    recorded = row.ok ? { id: String(row.value.id) } : { error: row.error };
  }
  return success({
    branch,
    base,
    baseSha,
    previous,
    head,
    rebased,
    commits,
    changelogMerged,
    next,
    recorded,
  });
}
