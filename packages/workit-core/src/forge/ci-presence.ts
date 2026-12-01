// Whether a repository runs CI at all (#1003). A PR head with no check yet
// is "no CI configured" only when neither the code nor the base branch says
// otherwise; anything else is checks still to register, never green.
import { spawnSync } from "node:child_process";
import { GIT_TIMEOUTS, hasCommit } from "../git/rev";
import type { Forge } from "./types";

const WORKFLOW = /\.ya?ml$/u;

/**
 * CI definition files in the tree of `rev`: GitHub Actions workflows, or
 * GitLab's `.gitlab-ci.yml`. Null when the tree cannot be read.
 */
export function ciFilesAt(cwd: string, kind: "github" | "gitlab", rev: string): boolean | null {
  if (!/^[0-9a-f]{7,64}$/u.test(rev) || !hasCommit(cwd, rev)) return null;
  const path = kind === "github" ? ".github/workflows/" : ".gitlab-ci.yml";
  const run = spawnSync("git", ["ls-tree", "--name-only", rev, "--", path], {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUTS.local,
    killSignal: "SIGKILL",
  });
  if (run.status !== 0) return null;
  const names = run.stdout.split(/\r?\n/u).filter(Boolean);
  return kind === "github" ? names.some((name) => WORKFLOW.test(name)) : names.length > 0;
}

/**
 * True when the repository runs CI: the head or base tree defines it, or the
 * base branch tip carries checks (an external CI posts statuses). False only
 * when a tree was read without CI files and the base branch reads with no
 * check. Null when unknown, which callers treat as configured (fail closed).
 */
export function ciConfigured(
  cwd: string,
  forge: Pick<Forge, "kind" | "branchChecks">,
  refs: { head: string; baseSha: string | null; base: string },
): boolean | null {
  let treeRead = false;
  for (const rev of [refs.head, refs.baseSha]) {
    if (!rev) continue;
    const found = ciFilesAt(cwd, forge.kind, rev);
    if (found) return true;
    if (found === false) treeRead = true;
  }
  let baseChecks: number | null = null;
  try {
    const read = forge.branchChecks(refs.base);
    if (read.ok) baseChecks = read.data.checks.length;
  } catch {
    // An unreadable base leaves the answer unknown.
  }
  if (baseChecks !== null && baseChecks > 0) return true;
  return treeRead && baseChecks === 0 ? false : null;
}
