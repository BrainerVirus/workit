// Whether CI runs for a PR or a branch tip (#1003). On GitHub the forge is
// asked, never the workflow files: the Actions runs for the head SHA, read
// only once the PR has been quiet for the settle window. GitLab reads
// .gitlab-ci.yml in the head and base trees. An answer that cannot be read
// is unknown, which callers treat as CI to wait for.
import { fetchRefs, hasCommit } from "../git/rev";
import { apiJson, type ForgeRunner } from "./exec";
import type { Forge, ForgeResult } from "./types";
import { askGit } from "../git/run";

/**
 * Checks never appeared: after this grace a PR with no missing required check
 * reads "none" (no CI configured). A forge is slow to register the runs of a
 * freshly pushed head, so the grace is generous (#510). GitHub's empty-set
 * read waits the same window from the PR's last update (#1003).
 */
export const NO_CHECKS_GRACE_MS = 120_000;

const SHA = /^[0-9a-f]{7,64}$/u;

/** Remotes a missing commit is fetched from by id: the PR's head, then its base. */
type CiRemotes = { head: string; base: string };

/** Where CI presence is read: the forge, its runner, and the remotes a missing commit is fetched from. */
export type CiSource = {
  forge: Pick<Forge, "kind" | "apiHost" | "repo" | "branchChecks">;
  runner: ForgeRunner;
  remote?: string;
  baseRemote?: string;
};

export type CiPresence = {
  /** True: CI runs here; false: nothing runs; null: unknown (callers wait). */
  configured: boolean | null;
  /** Why, in a few words (`1 Actions run on this head (CI: queued)`). */
  why: string;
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

/** `.gitlab-ci.yml` in the tree of the local commit `rev`: present, absent, or null when unreadable. */
function gitlabCiFile(cwd: string, rev: string): boolean | null {
  const run = askGit(cwd, ["ls-tree", "--name-only", rev, "--", ".gitlab-ci.yml"]);
  return run.ok ? run.stdout.trim().length > 0 : null;
}

/** A GitHub Actions run; a re-run keeps its id and raises `attempt`. */
export type ActionsRun = {
  id: number;
  name: string | null;
  workflowId: number | null;
  status: string | null;
  conclusion: string | null;
  attempt: number;
  /** When the latest attempt started. */
  startedAt: string | null;
  url: string | null;
};

/**
 * The GitHub Actions runs for commit `sha`. A 404 (Actions off, or never
 * used) is no run; any other failure, an unexpected body, or a run the forge
 * keys to another commit is null (unknown).
 */
export function actionsRuns(source: CiSource, sha: string): ActionsRun[] | null {
  const { forge } = source;
  type Runs = {
    workflow_runs?: Array<{
      id: number;
      name?: string | null;
      workflow_id?: number;
      head_sha?: string | null;
      status?: string | null;
      conclusion?: string | null;
      run_attempt?: number;
      run_started_at?: string | null;
      html_url?: string | null;
    }>;
  };
  let read: ForgeResult<Runs>;
  try {
    read = apiJson<Runs>(
      source.runner,
      "gh",
      forge.apiHost,
      ["api", `repos/${forge.repo}/actions/runs?head_sha=${sha}&per_page=100`],
      `actions runs for ${sha.slice(0, 12)}`,
    );
  } catch {
    return null;
  }
  if (!read.ok) return read.code === "not_found" ? [] : null;
  const runs = read.data?.workflow_runs;
  if (!Array.isArray(runs)) return null;
  if (runs.some((run) => run.head_sha && run.head_sha !== sha)) return null;
  return runs.map((run) => ({
    id: run.id,
    name: run.name ?? null,
    workflowId: run.workflow_id ?? null,
    status: run.status ?? null,
    conclusion: run.conclusion ?? null,
    attempt: run.run_attempt ?? 1,
    startedAt: run.run_started_at ?? null,
    url: run.html_url ?? null,
  }));
}

const describeRuns = (runs: ActionsRun[], where: string): string => {
  const first = runs[0];
  const label = first ? `${first.name ?? `run ${first.id}`}: ${first.status ?? "unknown"}` : "";
  return `${runs.length} Actions run${runs.length === 1 ? "" : "s"} on ${where} (${label})`;
};

/** GitLab: the base branch tip's checks as the only CI evidence (an external CI posts statuses). */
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

/** The base tip's checks; null when they cannot be read. */
function baseChecks(forge: Pick<Forge, "branchChecks">, base: string) {
  try {
    const read = forge.branchChecks(base);
    return read.ok ? read.data.checks : null;
  } catch {
    return null;
  }
}

/**
 * GitHub: whether CI runs on a PR head with no check yet. Within the settle
 * window after the PR's last update the answer is unknown (no API call); then
 * an Actions run for the head means CI runs, and with none, the base tip
 * decides: only external statuses there mean an external CI still to report,
 * none at all means no CI, and Actions checks there mean the workflows'
 * triggers or filters skip this PR.
 */
function githubPresence(
  source: CiSource,
  refs: { head: string; base: string; updatedAt?: string | null; now: number },
): CiPresence {
  const updated = refs.updatedAt ? Date.parse(refs.updatedAt) : Number.NaN;
  if (!Number.isFinite(updated))
    return {
      configured: null,
      why: "CI presence unknown: the forge did not say when the PR was last updated",
    };
  const since = refs.now - updated;
  if (since < NO_CHECKS_GRACE_MS) {
    const left = Math.ceil((NO_CHECKS_GRACE_MS - since) / 1000);
    return {
      configured: null,
      why: `the PR was updated ${Math.max(0, Math.round(since / 1000))}s ago; an empty set settles in ${left}s`,
    };
  }
  const runs = actionsRuns(source, refs.head);
  if (runs === null)
    return {
      configured: null,
      why: `CI presence unknown: the Actions runs for head ${refs.head.slice(0, 12)} could not be read`,
    };
  if (runs.length > 0) return { configured: true, why: describeRuns(runs, "this head") };
  const checks = baseChecks(source.forge, refs.base);
  if (checks === null)
    return {
      configured: null,
      why: `CI presence unknown: the ${refs.base} checks could not be read`,
    };
  if (checks.length > 0 && checks.every((check) => check.runId === null)) {
    const names = [...new Set(checks.map((check) => check.context || check.name))];
    return {
      configured: true,
      why: `external CI reports on the ${refs.base} tip (${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""})`,
    };
  }
  if (checks.length === 0)
    return {
      configured: false,
      why: `no CI configured: GitHub Actions started no run on this head and the ${refs.base} tip carries no check`,
    };
  return {
    configured: false,
    why: "GitHub Actions started no run on this head (its workflows' triggers or filters do not include this PR)",
  };
}

/**
 * GitLab: `.gitlab-ci.yml` in the head or base tree (both count, so an MR that
 * deletes CI still waits); with neither, checks on the base tip mean an
 * external CI. False only when both trees were read; a commit missing here is
 * fetched by id from `remotes` first, and one still missing is unknown.
 */
function gitlabPresence(
  cwd: string,
  forge: Pick<Forge, "branchChecks">,
  refs: { head: string; baseSha: string | null; base: string; remotes: CiRemotes },
): CiPresence {
  const { head, baseSha, remotes } = refs;
  const headFile = readable(cwd, head, [remotes.head, remotes.base])
    ? gitlabCiFile(cwd, head)
    : null;
  const baseFile =
    baseSha !== null && readable(cwd, baseSha, [remotes.base]) ? gitlabCiFile(cwd, baseSha) : null;
  if (headFile === true || baseFile === true)
    return { configured: true, why: ".gitlab-ci.yml defines a pipeline" };
  if (headFile === null)
    return {
      configured: null,
      why: `CI presence unknown: head ${head.slice(0, 12)} is not readable here`,
    };
  if (baseFile === null)
    return {
      configured: null,
      why: baseSha
        ? `CI presence unknown: base tip ${baseSha.slice(0, 12)} is not readable here`
        : "CI presence unknown: the forge reported no base tip",
    };
  return externalCi(forge, refs.base);
}

/** Whether CI runs on a PR head that has no check yet (GitHub: the forge's runs; GitLab: the trees). */
export function ciPresence(
  cwd: string,
  source: CiSource,
  refs: {
    head: string;
    baseSha: string | null;
    base: string;
    updatedAt?: string | null;
    now: number;
  },
): CiPresence {
  if (source.forge.kind === "github") return githubPresence(source, refs);
  return gitlabPresence(cwd, source.forge, {
    ...refs,
    remotes: { head: source.remote ?? "", base: source.baseRemote ?? "" },
  });
}

/**
 * Whether CI runs on a push to a branch whose tip `rev` has no check yet.
 * GitHub: an Actions run for the tip (no git read); GitLab: `.gitlab-ci.yml`
 * in the tip's tree, fetched by id from `remotes` when missing here.
 */
export function tipCi(
  cwd: string,
  source: CiSource,
  rev: string,
  remotes: readonly string[] = [],
): CiPresence {
  const tip = rev.slice(0, 12);
  if (source.forge.kind === "github") {
    const runs = actionsRuns(source, rev);
    if (runs === null)
      return {
        configured: null,
        why: `whether CI runs on ${tip} is unknown (its Actions runs could not be read)`,
      };
    return runs.length > 0
      ? { configured: true, why: describeRuns(runs, tip) }
      : { configured: false, why: `GitHub Actions started no run on ${tip}` };
  }
  const file = readable(cwd, rev, remotes) ? gitlabCiFile(cwd, rev) : null;
  if (file === null)
    return {
      configured: null,
      why: `whether CI runs on ${tip} is unknown (the tip could not be read or fetched here)`,
    };
  return file
    ? { configured: true, why: `.gitlab-ci.yml defines a pipeline at ${tip}` }
    : { configured: false, why: `no .gitlab-ci.yml at ${tip}` };
}
