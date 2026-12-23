// The branch a PR/MR number means when this checkout has not fetched its head
// (#1184). Read from the remote with git alone, so it needs no forge login:
// the PR's head ref names the commit, and the branch is the one at that commit.
import { spawnSync } from "node:child_process";
import {
  fetchRefs,
  ghDefaultRemote,
  gitNetwork,
  GIT_TIMEOUTS,
  pushRemoteName,
  remoteNames,
} from "../git/rev";
import { branchHead } from "../ledger";

export type PrBranchLookup =
  | { ok: true; branch: string }
  | { ok: false; error: string; unblock: string };

/** The remote whose PR numbers these are: gh's default, else `upstream`, else the push remote. */
const prRemote = (cwd: string): string | null => {
  const names = remoteNames(cwd);
  const chosen = ghDefaultRemote(cwd);
  if (chosen && names.includes(chosen)) return chosen;
  return names.includes("upstream") ? "upstream" : pushRemoteName(cwd);
};

/** The local branches whose tip is `sha`. */
const localBranchesAt = (cwd: string, sha: string): string[] => {
  const listed = spawnSync(
    "git",
    ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"],
    {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUTS.local,
      killSignal: "SIGKILL",
      windowsHide: true,
    },
  );
  return (listed.stdout ?? "")
    .split(/\r?\n/u)
    .filter((line) => line.startsWith(`${sha} `))
    .map((line) => line.slice(sha.length + 1));
};

/**
 * Asks the remote for PR `pr`'s head and names the branch at that commit: a
 * local one, else the remote's own, fetched into its `origin` tracking ref so
 * the ledger can read its commit. A local branch of that name at another
 * commit is refused: a verdict keyed to it would not cover the PR.
 */
export function fetchPrBranch(cwd: string, pr: number): PrBranchLookup {
  const refuse = (why: string, unblock: string): PrBranchLookup => ({
    ok: false,
    error: `no workit pr row records it, and ${why}`,
    unblock,
  });
  const named = "pass --branch <branch> instead";
  const remote = prRemote(cwd);
  if (!remote || remote.startsWith("-"))
    return refuse("this checkout has no remote to ask for its head", named);
  const refs = [`refs/pull/${pr}/head`, `refs/merge-requests/${pr}/head`];
  const listed = gitNetwork(
    cwd,
    ["ls-remote", remote, ...refs, "refs/heads/*"],
    GIT_TIMEOUTS.network,
  );
  if (!listed.ok)
    return refuse(
      `${remote} could not be asked for its head (git ls-remote ${listed.timedOut ? `timed out after ${GIT_TIMEOUTS.network} ms` : "failed: unreachable or not authorized"})`,
      `git ls-remote ${remote} ${refs.join(" ")}  # once that prints the head, retry; or ${named}`,
    );
  const tips = listed.stdout
    .split(/\r?\n/u)
    .map((line) => line.split("\t"))
    .flatMap(([sha, ref]) => (sha && ref ? [{ sha, ref }] : []));
  const head = tips.find(({ ref }) => refs.includes(ref))?.sha;
  if (!head) return refuse(`${remote} has no PR ${pr} (${refs.join(" or ")})`, named);
  const at = `${remote} has its head at ${head.slice(0, 12)}`;
  const local = localBranchesAt(cwd, head);
  const names = local.length
    ? local
    : tips
        .filter(({ sha, ref }) => sha === head && ref.startsWith("refs/heads/"))
        .map(({ ref }) => ref.slice("refs/heads/".length));
  if (names.length > 1)
    return refuse(
      `${at}, where several branches are (${names.join(", ")})`,
      "pass --branch <branch>",
    );
  const [branch] = names;
  if (branch === undefined)
    return refuse(
      `${at}, where no branch here or on ${remote} is`,
      `git fetch ${remote} ${tips.find(({ sha, ref }) => sha === head && refs.includes(ref))?.ref}:<branch>  # then retry with --branch <branch>`,
    );
  if (branchHead(cwd, branch) === head) return { ok: true, branch };
  const tracking = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
  if (remote === "origin") fetchRefs(cwd, remote, [tracking]);
  const here = branchHead(cwd, branch);
  if (here === head) return { ok: true, branch };
  return refuse(
    `${at} (branch ${branch}), but ${here ? `${branch} here is at ${here.slice(0, 12)}` : `${branch} could not be fetched`}`,
    here
      ? `bring ${branch} to that head (git switch ${branch} && git merge --ff-only ${remote}/${branch}), judge it, then retry`
      : `git fetch ${remote} ${branch}:${branch}  # then retry`,
  );
}
