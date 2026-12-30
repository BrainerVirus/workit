// Whether what the forge reports is still the run before (#1525). Right after
// a push it may show the old head; after a re-run the head and the run id stay
// and only the run's attempt rises, while the checks still list the old jobs.
import { resolveRef } from "../git/rev";
import { actionsRuns, type ActionsRun, type CiSource } from "./ci-presence";
import { apiJson } from "./exec";
import { PUSH_LAG_MS, pushLags } from "./report";
import { rerunRows } from "./reruns";
import type { ForgeCheck } from "./types";

export const PASSED_RUN: ReadonlySet<string | null> = new Set(["success", "skipped", "neutral"]);

/** The head this checkout pushed to `branch`, while the forge may still report the one before it. */
export function awaitedPush(
  cwd: string,
  target: { remote: string; branch: string; now: string | null; elapsedMs: number },
): string | null {
  const { remote, branch, now, elapsedMs } = target;
  if (now === null || elapsedMs >= PUSH_LAG_MS) return null;
  const pushed = resolveRef(cwd, `refs/remotes/${remote}/${branch}`);
  return pushed && pushed !== now && pushLags(cwd, { remote, branch, head: pushed, now })
    ? pushed
    : null;
}

const named = (run: ActionsRun): string =>
  `${run.name ?? "run"} (run ${run.id}, attempt ${run.attempt})`;

/** The attempt a job ran in; null when the forge does not say. */
function jobAttempt(source: CiSource, jobId: number): number | null {
  try {
    const read = apiJson<{ run_attempt?: number }>(
      source.runner,
      "gh",
      source.forge.apiHost,
      ["api", `repos/${source.forge.repo}/actions/jobs/${jobId}`],
      `job ${jobId}`,
    );
    return read.ok ? (read.data.run_attempt ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * A run of `sha` that `workit ci rerun` asked for a moment ago and that still
 * shows the start of the attempt before, in words. `runs` when already read.
 */
export function unseenRerun(
  cwd: string,
  source: CiSource,
  at: { sha: string; now: number; runs?: readonly ActionsRun[] },
): string | null {
  if (source.forge.kind !== "github") return null;
  const asked = rerunRows(cwd, { repo: source.forge.repo, head: at.sha }).filter(
    (row) => Math.abs(at.now - Date.parse(row.at)) < PUSH_LAG_MS,
  );
  if (!asked.length) return null;
  const unseen = (at.runs ?? actionsRuns(source, at.sha) ?? []).find((run) =>
    asked.some(
      (row) => row.runId === run.id && Date.parse(run.startedAt ?? "") < Date.parse(row.at),
    ),
  );
  return unseen ? `the re-run of ${named(unseen)} is not on the forge yet` : null;
}

/**
 * The run whose result is still to come on `sha`, in words, or null when the
 * reported checks are the answer: `failing` ones, or a pass when it is empty.
 * A failure counts at once unless its job is of an attempt before the run's
 * own; a pass counts once every run of the head ended. GitHub only: a GitLab
 * pipeline shows a retry in its own status. Runs that cannot be read change
 * nothing.
 */
export function runToCome(
  cwd: string,
  source: CiSource,
  at: { sha: string; failing: readonly ForgeCheck[]; now: number },
): string | null {
  if (source.forge.kind !== "github") return null;
  const runs = actionsRuns(source, at.sha);
  if (!runs) return null;
  const unseen = unseenRerun(cwd, source, { ...at, runs });
  if (unseen) return unseen;
  if (at.failing.length === 0) {
    const going = runs.find((run) => run.status !== null && run.status !== "completed");
    return going ? `${named(going)} is ${going.status}` : null;
  }
  // The newest failed job of each run tells for the older ones.
  const newest = new Map<number | null, number>();
  for (const { runId, jobId } of at.failing)
    newest.set(runId, Math.max(newest.get(runId) ?? 0, jobId ?? 0));
  let stale: ActionsRun | undefined;
  for (const [runId, jobId] of newest) {
    const run = runs.find((entry) => entry.id === runId);
    if (!run || run.attempt < 2 || !jobId) return null;
    // A re-run of some jobs may end red with a failure it did not run again.
    if (run.status === "completed" && !PASSED_RUN.has(run.conclusion)) return null;
    if ((jobAttempt(source, jobId) ?? run.attempt) >= run.attempt) return null;
    stale = run;
  }
  return stale ? `${named(stale)} is ${stale.status}` : null;
}
