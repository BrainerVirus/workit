// `workit check --clean <name>` (#1007): the configured check in a temporary
// clean checkout of HEAD, so uncommitted or untracked files in the caller's
// worktree (a probe dir, a local edit) neither sway the run nor leave it
// dirty. A dirty run is never evidence for a verdict on the head; this run
// is a clean run of it, recorded and stamped as usual, under the branch the
// caller has checked out.
//
// The checkout is a detached `git worktree` under `<state>/clean-checks/`,
// removed when the run ends. Nothing in it is shared with the caller's
// checkout: no file is linked or copied from there. When HEAD has a root
// lockfile, the checkout gets its own frozen install of it first; when that
// install cannot run (the package manager is missing, fails or times out),
// the check does not run and nothing is recorded. Other ignored files (build
// output, .env) are not copied. The run inherits the caller's environment.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import { INSTALL_TIMEOUT_MS } from "@workit-dev/core/src/fanout-worktree";
import { currentBranch, headSha, resolveRef } from "@workit-dev/core/src/git/rev";
import { frozenInstall, installWorktreeDependencies } from "@workit-dev/core/src/worktree-deps";

export type CleanCheckout = {
  dir: string;
  head: string;
  /** The caller's checked-out branch when its tip is `head`; null when detached. */
  branch: string | null;
  remove: () => void;
};

const git = (cwd: string, args: readonly string[]) =>
  spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
  });

const realOr = (at: string): string => {
  try {
    return fs.realpathSync(at);
  } catch {
    return at;
  }
};

const within = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * `<state>/clean-checks` by its real path, or why it cannot hold a clean
 * checkout: inside a checkout of `cwd`'s repository, module resolution from
 * the clean checkout would climb into that working tree.
 */
function checksRoot(cwd: string, env: NodeJS.ProcessEnv): string | Error {
  const wanted = path.join(stateDir(env), "clean-checks");
  let root: string;
  try {
    fs.mkdirSync(wanted, { recursive: true, mode: 0o700 });
    root = fs.realpathSync(wanted);
  } catch (error) {
    return new Error(`cannot make ${wanted}: ${(error as Error).message}`);
  }
  const listed = git(cwd, ["worktree", "list", "--porcelain"]);
  if (listed.status !== 0)
    return new Error(`git worktree list failed: ${(listed.stderr || "").trim()}`);
  for (const line of listed.stdout.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const checkout = realOr(line.slice("worktree ".length));
    if (within(root, checkout))
      return new Error(
        `${root} is inside a checkout of this repository (${checkout}): a clean checkout there would resolve modules from that working tree; point WORKIT_STATE_DIR outside the repository`,
      );
  }
  return root;
}

/** Removes the clean checkout `dir` of `cwd`'s repository and its worktree entry. */
function removeCheckout(cwd: string, dir: string): void {
  if (git(cwd, ["worktree", "remove", "--force", dir]).status !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    git(cwd, ["worktree", "prune"]);
  }
}

/** Why the frozen install of HEAD's lockfile in `dir` failed; null when it ran or there is none. */
function install(dir: string, env: NodeJS.ProcessEnv): Error | null {
  const frozen = frozenInstall(dir);
  if (!frozen) return null;
  const log = `${dir}.install.log`;
  const ran = installWorktreeDependencies(dir, frozen, {
    env,
    timeoutMs: INSTALL_TIMEOUT_MS,
    log,
  });
  if (ran.ok) {
    fs.rmSync(log, { force: true });
    return null;
  }
  // A package manager that never started wrote no log: the reason is the log.
  try {
    if (!fs.existsSync(log)) fs.writeFileSync(log, `${ran.reason}\n`);
  } catch {
    // The reason is in the error either way.
  }
  return new Error(
    `could not install dependencies in the clean checkout: ${ran.reason} (log: ${log}); the check did not run and nothing was recorded`,
  );
}

/** Why `dir` is not clean after the install, or null when git sees no change. */
function notClean(dir: string): Error | null {
  const status = git(dir, ["status", "--porcelain"]);
  if (status.status === 0 && status.stdout.trim() === "") return null;
  const paths =
    status.status === 0
      ? status.stdout
          .split("\n")
          .filter(Boolean)
          .slice(0, 3)
          .map((line) => line.slice(3))
          .join(", ")
      : `git status failed: ${(status.stderr || status.error?.message || "").trim()}`;
  return new Error(
    `the clean checkout is not clean after the install (${paths}): git must ignore what the install writes`,
  );
}

/** A clean detached checkout of `cwd`'s HEAD (see the header), or why none could be made. */
export function cleanCheckout(cwd: string, env: NodeJS.ProcessEnv): CleanCheckout | Error {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  const head = headSha(cwd);
  if (top.status !== 0 || !head) return new Error("no commit at HEAD to check out");
  const root = checksRoot(cwd, env);
  if (root instanceof Error) return root;
  const dir = fs.mkdtempSync(path.join(root, `${path.basename(top.stdout.trim())}-`));
  const added = git(cwd, ["worktree", "add", "--detach", "--quiet", dir, head]);
  if (added.status !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    return new Error(
      `git worktree add failed: ${(added.stderr || added.error?.message || "").trim()}`,
    );
  }
  const refused = install(dir, env) ?? notClean(dir);
  if (refused) {
    removeCheckout(cwd, dir);
    return refused;
  }
  const checkedOut = currentBranch(cwd);
  return {
    dir,
    head,
    branch: checkedOut && resolveRef(cwd, checkedOut) === head ? checkedOut : null,
    remove: () => removeCheckout(cwd, dir),
  };
}
