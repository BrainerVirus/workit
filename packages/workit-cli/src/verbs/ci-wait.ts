// `workit ci wait --branch <b>` with no PR (#912): waits on the push runs of
// the branch's remote tip (a trunk right after a merge), through the forge's
// branch checks, the same read `release tag` gates on. `release tag --wait`
// polls with pollBranchChecks before it tags. `--tag <t>` waits on the runs
// the tag push started (#773), the read `release tag --wait` polls.
import { tipCi, type CiPresence } from "@workit-dev/core/src/forge/ci-presence";
import { awaitedPush, runToCome, unseenRerun } from "@workit-dev/core/src/forge/ci-new-run";
import {
  releaseWorkflowOn,
  tagWorkflowRuns,
  type WorkflowRun,
} from "@workit-dev/core/src/core/release-tag";
import { resolveRef } from "@workit-dev/core/src/git/rev";
import { NO_CHECKS_GRACE_MS, pollDelay } from "@workit-dev/core/src/forge/report";
import { readiness, type Readiness } from "@workit-dev/core/src/forge/readiness";
import type { ResolvedForge } from "@workit-dev/core/src/forge/resolve";
import type { ForgeCheck, ForgeResult, RefChecks } from "@workit-dev/core/src/forge/types";
import { emit, fail, ok, type Io } from "../output";
import { progressFor } from "../progress";
import { forgeDeps, forgeFail } from "./forge-common";

/** Consecutive failed polls tolerated before a branch wait gives up. */
const MAX_POLL_ERRORS = 3;

/** The failing checks: failed ones, and required ones the forge skipped. */
const failingChecks = (checks: RefChecks): ForgeCheck[] =>
  checks.checks.filter(
    (check) => check.state === "failing" || (check.required === true && check.state === "skipped"),
  );

export type BranchPoll = {
  checks: RefChecks;
  verdict: Readiness;
  polls: number;
  /** Past the grace with no check on the tip: whether CI runs there, and why. */
  ci?: CiPresence;
  /** The run still to come while the forge shows the one before it (#1525). */
  toCome?: string;
};

/**
 * Poll the checks on `branch` while the readiness reducer says wait and
 * `deadline` is ahead. A moved tip waits only when `waitMoved` (ci wait
 * --head: the push may not have landed yet), and so does the result of the run before.
 */
export async function pollBranchChecks(
  resolved: ResolvedForge,
  branch: string,
  options: {
    sha: string | null;
    started: number;
    deadline: number;
    intervalMs: number;
    waitMoved?: boolean;
    /** Wait, within the no-checks grace, for required checks the forge has not reported yet (ci wait --branch). */
    requireAll?: boolean;
    /** The checkout CI presence is read against when the tip has no check past the grace (#1003). */
    cwd: string;
    onPoll?: (poll: BranchPoll) => void;
  },
): Promise<ForgeResult<BranchPoll>> {
  let polls = 0;
  let errors = 0;
  let last: BranchPoll | null = null;
  const tipPresence = (checks: RefChecks): CiPresence => {
    const rev = checks.sha ?? options.sha;
    if (!rev)
      return {
        configured: null,
        why: `whether CI runs on ${branch} is unknown (the forge reported no tip)`,
      };
    return tipCi(options.cwd, resolved, rev, [resolved.remote, resolved.baseRemote]);
  };
  for (;;) {
    const read = resolved.forge.branchChecks(branch);
    polls += 1;
    if (read.ok) {
      errors = 0;
      const checks = read.data;
      const grace = forgeDeps.now() - options.started < NO_CHECKS_GRACE_MS;
      // A registered check, even a skipped one, means CI runs; an empty set past the grace asks the forge.
      const ci = checks.checks.length === 0 && !grace ? tipPresence(checks) : null;
      let verdict = readiness({
        reported: {
          failing: failingChecks(checks).length > 0,
          pending: checks.checks.some((check) => check.state === "pending"),
          passing: checks.checks.some((check) => check.state === "passing"),
        },
        // Awaited only within the grace: a PR-only required check never reports on a push.
        missingRequired:
          options.requireAll === true && grace && (checks.missingRequired?.length ?? 0) > 0,
        ci: checks.checks.length > 0 ? true : (ci?.configured ?? null),
        headPolled: options.sha,
        headNow: checks.sha,
        grace,
        policy: { unreported: "wait" },
      });
      let toCome: string | null = null;
      if (options.waitMoved === true && verdict.state !== "waiting") {
        const pushed = options.sha
          ? null
          : awaitedPush(options.cwd, {
              remote: resolved.remote,
              branch,
              now: checks.sha,
              elapsedMs: forgeDeps.now() - options.started,
            });
        if (pushed) toCome = `the forge does not show the pushed tip ${pushed.slice(0, 12)} yet`;
        else if (checks.sha)
          toCome = runToCome(options.cwd, resolved, {
            sha: checks.sha,
            failing: verdict.state === "failed" ? failingChecks(checks) : [],
            now: forgeDeps.now(),
          });
        if (toCome) verdict = { state: "waiting", reason: "checks_pending" };
      }
      last = { checks, verdict, polls, ...(ci ? { ci } : {}), ...(toCome ? { toCome } : {}) };
      options.onPoll?.(last);
      if (verdict.state !== "waiting") return { ok: true, data: last };
      if (verdict.reason === "head_mismatch" && options.waitMoved !== true)
        return { ok: true, data: last };
    } else {
      errors += 1;
      if (read.code !== "unavailable" && read.code !== "failed") return read;
      if (errors >= MAX_POLL_ERRORS) return read;
    }
    const remaining = options.deadline - forgeDeps.now();
    if (remaining <= 0)
      return last
        ? { ok: true, data: { ...last, polls } }
        : { ok: false, code: "unavailable", error: "no successful poll before the timeout" };
    await forgeDeps.sleep(Math.min(pollDelay(options.intervalMs, polls - 1), remaining));
  }
}

const seconds = (ms: number): string => `${Math.round(ms / 1000)}s`;

/** `workit ci wait --branch <b>` when the branch has no PR: its push runs. */
export async function waitOnBranch(
  io: Io,
  target: {
    resolved: ResolvedForge;
    branch: string;
    head: string | null;
    started: number;
    deadline: number;
    intervalMs: number;
    timeoutMs: number;
  },
): Promise<number> {
  const { resolved, branch, head, started, deadline, intervalMs, timeoutMs } = target;
  const waiting = progressFor(io).start(`Waiting for CI on ${branch}`);
  const polled = await pollBranchChecks(resolved, branch, {
    sha: head,
    started,
    deadline,
    intervalMs,
    waitMoved: true,
    requireAll: true,
    cwd: io.cwd,
    onPoll: ({ checks, toCome }) => {
      const pending = checks.checks.filter((check) => check.state === "pending");
      waiting.label(
        `Waiting for CI on ${branch}: ${toCome ?? `${pending.length} check${pending.length === 1 ? "" : "s"} pending`}`,
      );
    },
  });
  const elapsedMs = forgeDeps.now() - started;
  if (!polled.ok) {
    waiting.end("failed");
    return forgeFail(io, polled, { branch });
  }
  const { checks, verdict, polls, toCome } = polled.data;
  waiting.end(verdict.state === "ready" ? "done" : "failed");
  const sha = checks.sha;
  const at = sha ? ` at ${sha.slice(0, 12)}` : "";
  const missing = checks.missingRequired ?? [];
  const data = {
    state: verdict.state === "waiting" ? "in_progress" : verdict.state,
    reason: verdict.reason,
    target: "branch",
    branch,
    sha,
    checks: checks.checks.map(({ name, state: checkState, url }) => ({
      name,
      state: checkState,
      url,
    })),
    ...(missing.length ? { missingRequired: missing } : {}),
    ...(toCome ? { toCome } : {}),
    polls,
    elapsedMs,
    timeoutMs,
  };
  const never = missing.length
    ? `; required checks that never reported on ${branch}: ${missing.join(", ")}`
    : "";
  const polledFor = `after ${polls} poll${polls === 1 ? "" : "s"}, ${seconds(elapsedMs)}`;
  if (verdict.state === "ready")
    return emit(
      io,
      ok(data),
      () =>
        (verdict.reason === "no_ci"
          ? `CI none: no checks reported on ${branch}${at} and ${polled.data.ci?.why ?? "no CI runs there"} ${polledFor}`
          : `CI pass on ${branch}${at}: ${checks.checks.filter((check) => check.state === "passing").length} passing ${polledFor}`) +
        never,
    );
  if (verdict.state === "failed")
    return emit(
      io,
      fail(
        "failed",
        `CI fail on ${branch}${at}: ${failingChecks(checks)
          .map((check) => check.name)
          .join(", ")}`,
        {
          data,
          unblock: `workit ci rerun --ref ${branch} --failed --reason flake  # when it is a flake; else fix ${branch}`,
        },
      ),
    );
  const retry = `workit ci wait --branch ${branch}${head ? ` --head ${head}` : ""}`;
  const triggers = `check the CI triggers for ${branch} (a push that skipped CI needs a new push), then: ${retry}`;
  const after = seconds(elapsedMs);
  const pending = (error: string, unblock = `Retry as: ${retry}`) =>
    emit(io, fail("pending", error, { data, unblock }));
  if (toCome)
    return pending(
      `CI on ${branch}${at} still waits for the new run after ${after}: ${toCome}; the checks shown are of the run before`,
    );
  if (verdict.reason === "head_mismatch")
    return pending(
      `CI on ${branch} still reports ${sha?.slice(0, 12) ?? "another commit"}, not ${head}, after ${after}`,
    );
  if (verdict.reason === "checks_pending")
    return pending(
      checks.checks.some((check) => check.state === "pending")
        ? `CI on ${branch}${at} still pending after ${after}`
        : `CI on ${branch}${at}: required checks not reported yet (${missing.join(", ")}) after ${after}`,
    );
  if (verdict.reason === "no_checks_yet")
    return pending(
      `CI on ${branch}${at}: no check registered yet after ${after}, inside the ${seconds(NO_CHECKS_GRACE_MS)} grace an empty set needs to settle`,
    );
  if (checks.checks.length === 0)
    return pending(
      `CI never registered a check on ${branch}${at} after ${after}: the check set is empty (0 failing, 0 pending, 0 passing), and ${
        polled.data.ci?.why ?? `whether CI runs on ${branch} is unknown`
      }, so the empty set is not a pass`,
      triggers,
    );
  return pending(
    `CI on ${branch}${at}: every check on ${branch} was skipped (${checks.checks.length}), so the set is not a pass after ${after}`,
    triggers,
  );
}

/** `workit ci wait --tag <t>`: the workflow runs (GitLab: pipelines) its push started. */
export async function waitOnTag(
  io: Io,
  target: {
    resolved: ResolvedForge;
    tag: string;
    started: number;
    deadline: number;
    intervalMs: number;
    timeoutMs: number;
  },
): Promise<number> {
  const { resolved, tag, started, deadline, intervalMs, timeoutMs } = target;
  const sha = resolveRef(io.cwd, `refs/tags/${tag}`);
  // Whether a workflow at the tag runs on its push, read as `release tag --wait` does.
  const presence = sha
    ? releaseWorkflowOn(io.cwd, resolved.forge.kind, sha, tag)
    : { present: null, why: `${tag} is not a local tag, so its workflows were not read` };
  const waiting = progressFor(io).start(`Waiting for CI on tag ${tag}`);
  let polls = 0;
  let errors = 0;
  let runs: WorkflowRun[] = [];
  let state: "ready" | "failed" | "in_progress" = "in_progress";
  let reason = "runs_pending";
  for (;;) {
    const read = tagWorkflowRuns(resolved, tag);
    polls += 1;
    if (read.ok) {
      errors = 0;
      runs = read.data;
      // `ci rerun --run` a moment ago: the runs may still show the attempt before.
      const unseen = sha ? unseenRerun(io.cwd, resolved, { sha, now: forgeDeps.now() }) : null;
      if (unseen) reason = "new_run_pending";
      else if (runs.some((entry) => entry.state === "failing"))
        [state, reason] = ["failed", "run_failed"];
      else if (runs.length && runs.every((entry) => entry.state === "passing"))
        [state, reason] = ["ready", "runs_passed"];
      // No run, and no workflow at the tag runs on a tag push: nothing will come.
      else if (!runs.length && presence.present === false) [state, reason] = ["ready", "no_ci"];
      else reason = runs.length ? "runs_pending" : "no_runs_yet";
      if (state !== "in_progress") break;
      waiting.label(
        unseen
          ? `Waiting for CI on tag ${tag}: ${unseen}`
          : runs.length
            ? `Waiting for CI on tag ${tag}: ${runs.map((entry) => `${entry.name} (run ${entry.id}) ${entry.state}`).join(", ")}`
            : `Waiting for CI on tag ${tag}: no run yet`,
      );
    } else {
      errors += 1;
      if ((read.code !== "unavailable" && read.code !== "failed") || errors >= MAX_POLL_ERRORS) {
        waiting.end("failed");
        return forgeFail(io, read, { tag });
      }
    }
    const remaining = deadline - forgeDeps.now();
    if (remaining <= 0) break;
    await forgeDeps.sleep(Math.min(pollDelay(intervalMs, polls - 1), remaining));
  }
  waiting.end(state === "ready" ? "done" : "failed");
  const elapsedMs = forgeDeps.now() - started;
  const at = sha ? ` at ${sha.slice(0, 12)}` : "";
  const data = {
    state,
    reason,
    target: "tag",
    tag,
    sha,
    runs,
    workflow: presence,
    polls,
    elapsedMs,
    timeoutMs,
  };
  const polledFor = `after ${polls} poll${polls === 1 ? "" : "s"}, ${seconds(elapsedMs)}`;
  const named = (entry: WorkflowRun) =>
    `${entry.name} (run ${entry.id}${entry.url ? ` ${entry.url}` : ""})`;
  if (state === "ready")
    return emit(io, ok(data), () =>
      reason === "no_ci"
        ? `CI none on tag ${tag}${at}: no run, and ${presence.why}`
        : `CI pass on tag ${tag}${at}: ${runs.map(named).join(", ")} ${polledFor}`,
    );
  if (state === "failed") {
    const failing = runs.filter((entry) => entry.state === "failing");
    return emit(
      io,
      fail("failed", `CI fail on tag ${tag}${at}: ${failing.map(named).join(", ")}`, {
        data,
        unblock: `workit ci rerun --run ${failing[0].id} --reason flake  # when it is a flake; else fix it and tag again`,
      }),
    );
  }
  return emit(
    io,
    fail(
      "pending",
      reason === "new_run_pending"
        ? `CI on tag ${tag}${at} still waits for the re-run ${polledFor}; the runs shown are of the attempt before`
        : runs.length
          ? `CI on tag ${tag}${at} still running ${polledFor}: ${runs
              .filter((entry) => entry.state === "pending")
              .map(named)
              .join(", ")}`
          : `CI on tag ${tag}${at}: no run registered ${polledFor} (${presence.why})`,
      { data, unblock: `Retry as: workit ci wait --tag ${tag}` },
    ),
  );
}
