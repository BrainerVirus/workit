// `workit git sync [<remote>]` (#1428): fast-forward the current branch
// (including a protected branch such as `main`) to its freshly fetched remote
// (`--ff-only`). Requires a clean working tree and refuses once the local
// branch has commits of its own, keeping `workit git merge`'s ban on writing
// a protected branch intact and simple.
import { failure, success, type ForgeResult } from "../forge/types";
import { git, gitError, inProgressFailure, operationInProgress } from "./ops";
import {
  currentBranch,
  fetchRefs,
  GIT_TIMEOUTS,
  pushRemoteName,
  remoteNames,
  resolveRef,
} from "./rev";

const short = (sha: string): string => sha.slice(0, 12);

export type SyncOutcome = {
  branch: string;
  remote: string;
  /** `<remote>/<remoteBranch>`, e.g. `origin/main`. */
  target: string;
  previous: string;
  head: string;
  targetSha: string;
  result: "fast-forward" | "up-to-date";
};

/** Parse `<remote>/<branch>` using the longest configured remote name that prefixes it. */
function splitUpstream(cwd: string, upstream: string): { remote: string; branch: string } | null {
  const remote = remoteNames(cwd)
    .filter((name) => upstream.startsWith(`${name}/`) && upstream.length > name.length + 1)
    .toSorted((a, b) => b.length - a.length)[0];
  return remote ? { remote, branch: upstream.slice(remote.length + 1) } : null;
}

/** Remote and remote branch to fast-forward `branch` against. */
function resolveSyncRemote(
  cwd: string,
  branch: string,
  remoteArg: string | null,
): ForgeResult<{ remote: string; remoteBranch: string }> {
  const remotes = remoteNames(cwd);
  if (remoteArg !== null) {
    if (!remoteArg || remoteArg.startsWith("-"))
      return failure("invalid_input", "remote must name a configured git remote");
    if (!remotes.includes(remoteArg))
      return failure(
        "not_found",
        `remote ${remoteArg} is not configured${remotes.length ? ` (available: ${remotes.join(", ")})` : ""}`,
      );
    return success({ remote: remoteArg, remoteBranch: branch });
  }
  const upstream = git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  if (upstream.ok && upstream.stdout.trim()) {
    const parsed = splitUpstream(cwd, upstream.stdout.trim());
    if (parsed) return success({ remote: parsed.remote, remoteBranch: parsed.branch });
  }
  const remote = remotes.includes("origin") ? "origin" : pushRemoteName(cwd, branch);
  if (!remote)
    return failure(
      "not_found",
      `no remote is configured for ${branch}`,
      "git remote add origin <url>",
    );
  return success({ remote, remoteBranch: branch });
}

/**
 * `workit git sync [<remote>]`: fetch the current branch's remote tip and
 * fast-forward to it (`--ff-only`). Clean working tree only; refuses if the
 * local branch has commits not on the remote.
 */
export function gitSync(cwd: string, remoteArg: string | null = null): ForgeResult<SyncOutcome> {
  const progress = operationInProgress(cwd);
  if (progress) return inProgressFailure(progress.operation, "sync");
  const branch = currentBranch(cwd);
  if (!branch)
    return failure(
      "invalid_input",
      "HEAD is detached; switch to the branch to sync",
      "git switch main  # then workit git sync",
    );
  const status = git(cwd, ["status", "--porcelain"]);
  if (!status.ok) return failure("failed", `git status failed: ${gitError(status)}`);
  if (status.stdout.trim())
    return failure(
      "blocked",
      `dirty_worktree: uncommitted changes in ${branch}; workit git sync requires a clean working tree`,
      "commit, stash or discard your changes, then rerun workit git sync",
    );
  const previous = resolveRef(cwd, `refs/heads/${branch}`);
  if (!previous) return failure("not_found", `branch ${branch} has no commit yet`);
  const target = resolveSyncRemote(cwd, branch, remoteArg);
  if (!target.ok) return target;
  const { remote, remoteBranch } = target.data;
  const targetName = `${remote}/${remoteBranch}`;
  const tracking = `refs/remotes/${remote}/${remoteBranch}`;
  const fetched = fetchRefs(cwd, remote, [`+refs/heads/${remoteBranch}:${tracking}`]);
  if (!fetched.ok)
    return failure(
      fetched.code,
      `${fetched.error}; nothing was synced from a stale ${targetName}`,
      `workit git sync${remoteArg ? ` ${remoteArg}` : ""}  # retry once the remote answers`,
    );
  const targetSha = resolveRef(cwd, `${tracking}^{commit}`);
  if (!targetSha) return failure("not_found", `${targetName} does not exist on ${remote}`);
  if (previous === targetSha)
    return success({
      branch,
      remote,
      target: targetName,
      previous,
      head: previous,
      targetSha,
      result: "up-to-date",
    });
  if (!git(cwd, ["merge-base", "--is-ancestor", previous, targetSha]).ok)
    return failure(
      "blocked",
      `local_commits: ${branch} (${short(previous)}) has commits not on ${targetName} (${short(targetSha)}); workit git sync only fast-forwards`,
      `move local commits onto a feature branch (workit git branch <feature/name>), or inspect with git log ${targetName}..${branch}`,
    );
  const forwarded = git(cwd, ["merge", "--ff-only", "--quiet", targetSha], {
    timeoutMs: GIT_TIMEOUTS.worktree,
  });
  if (!forwarded.ok)
    return failure(
      "failed",
      `fast-forward of ${branch} to ${targetName} failed: ${gitError(forwarded)}`,
    );
  const head = resolveRef(cwd, "HEAD") ?? previous;
  return success({
    branch,
    remote,
    target: targetName,
    previous,
    head,
    targetSha,
    result: "fast-forward",
  });
}
