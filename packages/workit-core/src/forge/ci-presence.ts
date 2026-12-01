// Whether CI runs for a PR or a branch push (#1003). A PR head with no check
// yet is "no CI" only when every workflow was read and none can run on this
// PR, or the repository defines no CI and the base branch shows none; an
// answer that cannot be read is unknown, which callers treat as CI to wait for.
import { spawnSync } from "node:child_process";
import { GIT_TIMEOUTS, fetchRefs, fileAt, hasCommit } from "../git/rev";
import { workflowRuns, type RunTarget } from "./ci-triggers";
import type { Forge } from "./types";

const SHA = /^[0-9a-f]{7,64}$/u;
// GitHub runs the .yml/.yaml files directly in .github/workflows; any case
// counts here (counting one GitHub skips only makes the answer wait).
const WORKFLOW = /\.ya?ml$/iu;

/** Remotes a missing commit is fetched from by id: the PR's head, then its base. */
type CiRemotes = { head: string; base: string };

const git = (cwd: string, args: string[]): string | null => {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUTS.local,
    killSignal: "SIGKILL",
  });
  return run.status === 0 ? run.stdout : null;
};

/**
 * True when `sha` is a local commit, fetching it by id from `remotes` first
 * when it is missing (a pure read: no ref moves, no FETCH_HEAD).
 */
function readable(cwd: string, sha: string, remotes: readonly string[]): boolean {
  if (!SHA.test(sha)) return false;
  if (hasCommit(cwd, sha)) return true;
  for (const remote of new Set(remotes.filter(Boolean))) {
    fetchRefs(cwd, remote, [sha]);
    if (hasCommit(cwd, sha)) return true;
  }
  return false;
}

/** Paths of the CI definition files in the tree of the local commit `rev`; null when unreadable. */
function ciFiles(cwd: string, kind: "github" | "gitlab", rev: string): string[] | null {
  const path = kind === "github" ? ".github/workflows/" : ".gitlab-ci.yml";
  const out = git(cwd, ["ls-tree", "--name-only", rev, "--", path]);
  if (out === null) return null;
  const names = out.split(/\r?\n/u).filter(Boolean);
  return kind === "github" ? names.filter((name) => WORKFLOW.test(name)) : names;
}

/** Files changed over `range` (`base...head` for a PR); null when git cannot say. */
function changedFiles(cwd: string, range: string): string[] | null {
  const out = git(cwd, ["diff", "--name-only", "-z", "--no-renames", range, "--"]);
  return out === null ? null : out.split("\0").filter(Boolean);
}

/** The first workflow in `files` at `rev` that runs for `target`, or the reasons none does. */
function runsAt(
  cwd: string,
  rev: string,
  files: string[],
  target: RunTarget,
): { runs: string | null; whys: string[] } {
  const whys: string[] = [];
  for (const file of files) {
    const text = fileAt(cwd, rev, file);
    // A workflow listed but not readable counts as running (fail closed).
    const answer = text === null ? ({ runs: true } as const) : workflowRuns(text, target);
    if (answer.runs) return { runs: file, whys };
    whys.push(answer.why);
  }
  return { runs: null, whys };
}

export type CiPresence = {
  /** True: CI runs here; false: nothing runs; null: unknown (callers wait). */
  configured: boolean | null;
  /** Why, in a few words (`no workflow runs on this PR: paths filter`). */
  why: string;
};

/** The base branch tip's checks as the only CI evidence (an external CI posts statuses). */
function externalCi(forge: Pick<Forge, "branchChecks">, base: string): CiPresence {
  try {
    const read = forge.branchChecks(base);
    if (read.ok)
      return read.data.checks.length > 0
        ? { configured: true, why: `the ${base} tip carries checks (external CI)` }
        : { configured: false, why: "no CI configured" };
  } catch {
    // An unreadable base leaves the answer unknown.
  }
  return { configured: null, why: `CI presence unknown: the ${base} checks could not be read` };
}

/**
 * Whether CI runs on a PR. GitHub: a workflow in the head or base tree (both
 * count, so a PR that deletes CI still waits) whose pull_request or
 * pull_request_target trigger (types, branches into `base`, paths of the PR's
 * diff) or push trigger (the head branch) admits it. GitLab: `.gitlab-ci.yml`
 * in either tree. With no CI file in either tree, checks on the base tip mean
 * an external CI. False only when both trees were read; a commit missing here
 * is fetched by id from `remotes` first, and one still missing is unknown.
 */
export function ciPresence(
  cwd: string,
  forge: Pick<Forge, "kind" | "branchChecks">,
  refs: {
    head: string;
    headBranch: string;
    baseSha: string | null;
    base: string;
    remotes?: CiRemotes;
  },
): CiPresence {
  const { head, baseSha, remotes } = refs;
  const headFiles = readable(cwd, head, remotes ? [remotes.head, remotes.base] : [])
    ? ciFiles(cwd, forge.kind, head)
    : null;
  const baseFiles =
    baseSha !== null && readable(cwd, baseSha, remotes ? [remotes.base] : [])
      ? ciFiles(cwd, forge.kind, baseSha)
      : null;
  const whys = new Set<string>();
  if (forge.kind === "gitlab") {
    if ((headFiles?.length ?? 0) > 0 || (baseFiles?.length ?? 0) > 0)
      return { configured: true, why: ".gitlab-ci.yml defines a pipeline" };
  } else {
    const changed =
      headFiles && baseFiles && baseSha ? changedFiles(cwd, `${baseSha}...${head}`) : null;
    const target: RunTarget = {
      event: "pull_request",
      base: refs.base,
      head: refs.headBranch,
      changed,
    };
    for (const [rev, files] of [
      [head, headFiles],
      [baseSha ?? "", baseFiles],
    ] as const) {
      if (!files) continue;
      const answer = runsAt(cwd, rev, files, target);
      if (answer.runs) return { configured: true, why: `${answer.runs} runs on this PR` };
      for (const why of answer.whys) whys.add(why);
    }
  }
  if (headFiles === null)
    return {
      configured: null,
      why: `CI presence unknown: head ${head.slice(0, 12)} is not readable here`,
    };
  if (baseFiles === null)
    return {
      configured: null,
      why: baseSha
        ? `CI presence unknown: base tip ${baseSha.slice(0, 12)} is not readable here`
        : "CI presence unknown: the forge reported no base tip",
    };
  // Workflows exist but none runs on this PR: checks on the base tip come from
  // those workflows' other triggers, not an external CI, so they do not count.
  if (whys.size > 0)
    return { configured: false, why: `no workflow runs on this PR: ${[...whys].join(", ")}` };
  return externalCi(forge, refs.base);
}

/**
 * CI that runs on a push to `branch` at `rev`: a GitHub workflow whose push
 * trigger admits the branch and the tip's first-parent diff (a
 * pull_request-only workflow never reports on a branch tip), or a GitLab
 * pipeline file. A tip missing here is fetched by id from `remotes` first;
 * null when it still cannot be read. An unreadable workflow runs.
 */
export function pushCiAt(
  cwd: string,
  kind: "github" | "gitlab",
  rev: string,
  branch: string,
  remotes: readonly string[] = [],
): boolean | null {
  if (!readable(cwd, rev, remotes)) return null;
  const files = ciFiles(cwd, kind, rev);
  if (files === null) return null;
  if (kind === "gitlab") return files.length > 0;
  const changed = changedFiles(cwd, `${rev}^1..${rev}`);
  return runsAt(cwd, rev, files, { event: "push", branch, changed }).runs !== null;
}
