// What a PR/MR number means in this checkout when no pr row records it
// (#1184): the PR's head and the branches at it, read from the remote with git
// alone, so it needs no forge login. Nothing here moves a ref on its own: only
// `fileUnder`, which a verdict being recorded calls, points one at the commit
// that was judged.
import { isProtectedTarget } from "../core/branch";
import {
  ghDefaultRemote,
  gitNetwork,
  GIT_TIMEOUTS,
  hasCommit,
  pushRemoteName,
  remoteNames,
  resolveRef,
} from "../git/rev";
import { gitStep } from "../git/run";

export type PrHead = {
  remote: string;
  /** The PR's head ref on the remote (`refs/pull/7/head`). */
  ref: string;
  head: string;
  /** The remote's branches at that commit. */
  branches: string[];
};

export type PrHeadLookup =
  | { ok: true; pr: PrHead }
  | { ok: false; reason: "no_remote" | "unreachable" | "no_pr"; error: string; unblock: string };

/** The remote whose PR numbers these are: gh's default, else `upstream`, else the push remote. */
const prRemote = (cwd: string): string | null => {
  const names = remoteNames(cwd);
  const chosen = ghDefaultRemote(cwd);
  if (chosen && names.includes(chosen)) return chosen;
  return names.includes("upstream") ? "upstream" : pushRemoteName(cwd);
};

const local = (cwd: string, args: string[]) => gitStep(cwd, args);

/** The local branches whose tip is `sha`. */
export const localBranchesAt = (cwd: string, sha: string): string[] =>
  (
    local(cwd, ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"])
      .stdout ?? ""
  )
    .split(/\r?\n/u)
    .filter((line) => line.startsWith(`${sha} `))
    .map((line) => line.slice(sha.length + 1));

/** Asks the remote where PR `pr` is now. Reads only. */
export function readPrHead(cwd: string, pr: number): PrHeadLookup {
  const named = "name the branch instead of the PR: --branch <branch>";
  const remote = prRemote(cwd);
  if (!remote || remote.startsWith("-"))
    return {
      ok: false,
      reason: "no_remote",
      error: "this checkout has no remote to ask for its head",
      unblock: named,
    };
  const refs = [`refs/pull/${pr}/head`, `refs/merge-requests/${pr}/head`];
  const listed = gitNetwork(
    cwd,
    ["ls-remote", remote, ...refs, "refs/heads/*"],
    GIT_TIMEOUTS.network,
  );
  if (!listed.ok)
    return {
      ok: false,
      reason: "unreachable",
      error: `${remote} could not be asked for its head (git ls-remote ${listed.timedOut ? `timed out after ${GIT_TIMEOUTS.network} ms` : "failed: unreachable or not authorized"})`,
      unblock: `git ls-remote ${remote} ${refs.join(" ")}  # once that prints the head, retry; or ${named}`,
    };
  const tips = listed.stdout
    .split(/\r?\n/u)
    .map((line) => line.split("\t"))
    .flatMap(([sha, ref]) => (sha && ref ? [{ sha, ref }] : []));
  const found = tips.find(({ ref }) => refs.includes(ref));
  if (!found)
    return {
      ok: false,
      reason: "no_pr",
      error: `${remote} has no PR ${pr} (${refs.join(" or ")})`,
      unblock: named,
    };
  return {
    ok: true,
    pr: {
      remote,
      ref: found.ref,
      head: found.sha,
      branches: tips
        .filter(({ sha, ref }) => sha === found.sha && ref.startsWith("refs/heads/"))
        .map(({ ref }) => ref.slice("refs/heads/".length)),
    },
  };
}

/** The command that puts the PR's head in this checkout. */
export const checkoutPrHead = (pr: PrHead): string =>
  `git fetch ${pr.remote} ${pr.ref} && git switch --detach FETCH_HEAD`;

/**
 * How `commit` stands to the PR's head: an older commit of the PR, one that
 * holds commits the PR lacks, or none of the PR's. The head's objects are
 * fetched when missing, into no ref.
 */
export function standsTo(
  cwd: string,
  commit: string,
  pr: PrHead,
  base: string | null,
): "older" | "ahead" | "foreign" {
  if (!hasCommit(cwd, pr.head))
    gitNetwork(
      cwd,
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--quiet",
        "--refmap=",
        pr.remote,
        pr.ref,
      ],
      GIT_TIMEOUTS.network,
    );
  const within = (older: string, newer: string): boolean =>
    local(cwd, ["merge-base", "--is-ancestor", older, newer]).status === 0;
  // A commit the base has too is no commit of the PR.
  const onBase = base !== null && within(commit, base);
  if (within(commit, pr.head)) return onBase ? "foreign" : "older";
  return within(pr.head, commit) && !(base !== null && within(pr.head, base)) ? "ahead" : "foreign";
}

export type Filing =
  | { ok: true; /** Undoes what must not outlive the call. */ done: (recorded: boolean) => void }
  | { ok: false; error: string; unblock: string };

/**
 * Makes `branch` read as `judged`, the PR head a verdict is being recorded
 * for: the ledger keys a verdict to the commit its branch is at here. The
 * remote's own branch keeps its `origin` tracking ref there once the verdict is
 * recorded; a branch that is not on `origin` is lent one for the call only. A
 * local branch at another commit is never moved.
 */
export function fileUnder(cwd: string, branch: string, judged: string, pr: PrHead): Filing {
  const nothing: Filing = { ok: true, done: () => {} };
  const protectedBranch = isProtectedTarget(cwd, branch);
  const elsewhere = (name: string, at: string): Filing => ({
    ok: false,
    error: `${name} here is at ${at.slice(0, 12)}, not at the judged ${judged.slice(0, 12)}, so a verdict filed under ${branch} would bind another commit`,
    unblock: protectedBranch
      ? `do not merge a fork PR into local ${branch} (a protected branch); check it out detached (${checkoutPrHead(pr)}) or on a topic branch, or have the fork open the PR from a non-${branch} branch`
      : name.startsWith("origin/")
        ? `git branch ${branch} ${judged.slice(0, 12)}  # then record again`
        : `bring ${branch} to ${judged.slice(0, 12)} (git switch ${branch} && git merge --ff-only ${judged.slice(0, 12)}), then record again`,
  });
  const own = resolveRef(cwd, `refs/heads/${branch}`);
  if (own !== null) return own === judged ? nothing : elsewhere(branch, own);
  const tracking = `refs/remotes/origin/${branch}`;
  const old = resolveRef(cwd, tracking);
  if (old === judged) return nothing;
  const tracked = pr.remote === "origin" && pr.branches.includes(branch);
  if (old !== null && !tracked) return elsewhere(`origin/${branch}`, old);
  // The old value guards the ref: one that moved meanwhile is left alone.
  if (local(cwd, ["update-ref", tracking, judged, old ?? ""]).status !== 0)
    return {
      ok: false,
      error: `${tracking} could not be pointed at the judged ${judged.slice(0, 12)}`,
      unblock: `git branch ${branch} ${judged.slice(0, 12)}  # then record again`,
    };
  return {
    ok: true,
    done: (recorded) => {
      if (recorded && tracked) return;
      if (old === null) local(cwd, ["update-ref", "-d", tracking, judged]);
      else local(cwd, ["update-ref", tracking, old, judged]);
    },
  };
}
