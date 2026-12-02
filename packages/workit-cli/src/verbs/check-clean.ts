// `workit check --clean <name>` (#1007): the configured check in a temporary
// clean checkout of HEAD, so uncommitted or untracked files in the caller's
// worktree (a probe dir, a local edit) neither sway the run nor leave it
// dirty. A dirty run is never evidence for a verdict on the head; this run
// is a clean run of it, recorded and stamped as usual, under the branch the
// caller has checked out.
//
// The checkout is a detached `git worktree` under `<state>/clean-checks/`,
// removed when the run ends. The caller's root `node_modules`, when git
// ignores it there, is mirrored entry by entry: a third-party package links
// to the caller's install, and a workspace package (a link back into the
// repository) links to the clean checkout's own copy, never the caller's
// working files. An entry that resolves to the repository root itself (a
// self-link such as `node_modules/self -> ..`) links to the clean checkout's
// root; one that resolves to a directory above the root is not mirrored, so
// no link reaches back into the caller's working files. Other ignored build
// output is not copied.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import { currentBranch, headSha, resolveRef } from "@workit-dev/core/src/git/rev";

export type CleanCheckout = {
  dir: string;
  head: string;
  /** The caller's checked-out branch when its tip is `head`; null when detached. */
  branch: string | null;
  remove: () => void;
};

const DEPENDENCY_DIR = "node_modules";

const git = (cwd: string, args: readonly string[]) =>
  spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
  });

/** `from` (a dependency dir of `source`) as real dirs of links under `to`; see the header. */
function mirror(from: string, to: string, roots: { source: string; dir: string }, depth: number) {
  fs.mkdirSync(to);
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const at = path.join(from, entry.name);
    let real: string;
    try {
      real = fs.realpathSync(at);
    } catch {
      continue;
    }
    const rel = path.relative(roots.source, real);
    if (rel === "") {
      fs.symlinkSync(roots.dir, path.join(to, entry.name));
      continue;
    }
    if (rel.split(path.sep).every((part) => part === "..")) continue;
    const inRepo =
      !rel.startsWith("..") && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== DEPENDENCY_DIR;
    if (inRepo) fs.symlinkSync(path.join(roots.dir, rel), path.join(to, entry.name));
    else if (
      depth === 0 &&
      entry.isDirectory() &&
      (entry.name.startsWith("@") || entry.name === ".bin")
    )
      mirror(at, path.join(to, entry.name), roots, 1);
    else fs.symlinkSync(real, path.join(to, entry.name));
  }
}

function mirrorDependencies(source: string, dir: string): void {
  const from = path.join(source, DEPENDENCY_DIR);
  if (!fs.existsSync(from) || fs.existsSync(path.join(dir, DEPENDENCY_DIR))) return;
  // Only where git ignores it: a mirror git sees would read as dirt.
  if (git(dir, ["check-ignore", "-q", "--no-index", `${DEPENDENCY_DIR}/`]).status !== 0) return;
  try {
    mirror(from, path.join(dir, DEPENDENCY_DIR), { source, dir }, 0);
  } catch {
    fs.rmSync(path.join(dir, DEPENDENCY_DIR), { recursive: true, force: true });
  }
}

/** A clean detached checkout of `cwd`'s HEAD (see the header), or why none could be made. */
export function cleanCheckout(cwd: string, env: NodeJS.ProcessEnv): CleanCheckout | Error {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  const head = headSha(cwd);
  if (top.status !== 0 || !head) return new Error("no commit at HEAD to check out");
  const source = top.stdout.trim();
  const root = path.join(stateDir(env), "clean-checks");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(root, `${path.basename(source)}-`));
  const added = git(cwd, ["worktree", "add", "--detach", "--quiet", dir, head]);
  if (added.status !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    return new Error(
      `git worktree add failed: ${(added.stderr || added.error?.message || "").trim()}`,
    );
  }
  mirrorDependencies(source, dir);
  const checkedOut = currentBranch(cwd);
  return {
    dir,
    head,
    branch: checkedOut && resolveRef(cwd, checkedOut) === head ? checkedOut : null,
    remove: () => {
      // The mirror first: links are removed, never followed.
      fs.rmSync(path.join(dir, DEPENDENCY_DIR), { recursive: true, force: true });
      if (git(cwd, ["worktree", "remove", "--force", dir]).status !== 0) {
        fs.rmSync(dir, { recursive: true, force: true });
        git(cwd, ["worktree", "prune"]);
      }
    },
  };
}
