// `workit ci wait --branch <b>` with no PR (#912): waits on the push runs of
// the branch's remote tip (a trunk right after a merge), through the forge's
// branch checks, the same read `release tag` gates on. `release tag --wait`
// polls with pollBranchChecks before it tags.
import { tipCi, type CiPresence } from "@workit-dev/core/src/forge/ci-presence";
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
};

/**
 * Poll the checks on `branch` while the readiness reducer says wait and
 * `deadline` is ahead. A moved tip waits only when `waitMoved` (ci wait
 * --head: the push may not have landed yet).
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
      const verdict = readiness({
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
      last = { checks, verdict, polls, ...(ci ? { ci } : {}) };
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
    onPoll: ({ checks }) => {
      const pending = checks.checks.filter((check) => check.state === "pending");
      waiting.label(
        `Waiting for CI on ${branch}: ${pending.length} check${pending.length === 1 ? "" : "s"} pending`,
      );
    },
  });
  const elapsedMs = forgeDeps.now() - started;
  if (!polled.ok) {
    waiting.end("failed");
    return forgeFail(io, polled, { branch });
  }
  const { checks, verdict, polls } = polled.data;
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
