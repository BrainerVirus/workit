// `workit ci wait` and `workit ci rerun` (design §2.1, S10).
//
// wait: polls the PR's checks with a deterministic backoff until they pass
// (exit 0), fail (exit 1), the PR is blocked or its head is not the `--head`
// waited for (exit 3, #1384), or the timeout passes with checks still pending
// (exit 4). The final payload carries the full `pr status` document. On Claude, run it with `run_in_background: true`
// instead of a sleep loop. A second wait on the same PR and head while one
// is live (often moved to the background) reports that one and exits busy
// instead of polling again (ci-waiter.ts). Passed CI on a PR the forge still
// settles (`babysit: wait-forge`: merge queue, mergeability computing) keeps
// the wait polling until it settles or the timeout passes (#1053). `--branch <b>` (or `--ref <b>`)
// with no PR waits on the branch's push runs instead (ci-wait.ts, #912);
// `--tag <t>` waits on the runs a pushed tag started (#773).
//
// rerun: reruns failed jobs (or named checks) once per (head, check), on the
// PR head (`--pr`, `--branch`'s PR, or this branch's PR) or on the latest CI
// run of a branch (`--ref`, e.g. a base gone red on a flake), or one named
// workflow run (`--run <id>`, e.g. a tag's release run); a second rerun on
// the same head is `blocked` unless `--force`. The forge reruns the failed
// jobs only of a run that is over, so it waits for that (RERUN_WAIT_MS).
//
// logs --failed: the failing checks of the PR head, each with only the tail
// of its job log (LOG_LINES lines, at most the status document's few tails),
// so an agent never pulls a whole CI log into its context (#426).
import {
  buildStatusDoc,
  executeBranchRerun,
  executeRerun,
  executeRunRerun,
  gatingChecks,
  pollDelay,
  PUSH_LAG_MS,
  pushLags,
  recordPrStatus,
  selectPr,
  waitVerdict,
  type PrStatusDoc,
  type RerunOutcome,
  type WaitVerdict,
} from "@workit-dev/core/src/forge/report";
import { actorFromEnv } from "@workit-dev/core/src/ledger";
import { failure, type ForgePrStatus, type ForgeResult } from "@workit-dev/core/src/forge/types";
import {
  actionsRuns,
  type ActionsRun,
  type CiPresence,
} from "@workit-dev/core/src/forge/ci-presence";
import { awaitedPush, PASSED_RUN, runToCome } from "@workit-dev/core/src/forge/ci-new-run";
import type { ResolvedForge } from "@workit-dev/core/src/forge/resolve";
import { requireGrant } from "@workit-dev/core/src/autonomy";
import { forgeTarget } from "@workit-dev/core/src/core/remotes";
import { claimCiWaiter, liveCiWaiter, type CiWaiterClaim } from "@workit-dev/core/src/ci-waiter";
import { headSha, resolveRef } from "@workit-dev/core/src/git/rev";
import { emit, fail, ok, type Io } from "../output";
import { progressFor } from "../progress";
import {
  announce,
  BACKGROUND_HINT,
  connect,
  forgeDeps,
  forgeFail,
  parseDuration,
  parseFlags,
  positiveInt,
  renderStatus,
  usage,
} from "./forge-common";
import { waitOnBranch, waitOnTag } from "./ci-wait";

const WAIT_USAGE =
  "workit ci wait [--pr <n> | --branch <b> | --ref <b> | --tag <t>] [--head <sha>] [--timeout 20m] [--interval 30s] [--json]";
const RERUN_USAGE =
  "workit ci rerun [--pr <n> | --branch <b> | --ref <branch> | --run <id>] [--check <name>… | --failed] --reason flake|infra [--force] [--json]";

const LOGS_USAGE = "workit ci logs --failed [--pr <n> | --branch <b>] [--json]";

/** Log lines per failing job, as `workit check` prints by default. */
const LOG_LINES = 60;

/** Budget for a single poll when --timeout is shorter (e.g. --timeout 0). */
const ONE_POLL_MS = 20_000;

/** Consecutive failed polls tolerated before ci wait gives up. */
const MAX_POLL_ERRORS = 3;

/** How long `ci rerun` waits for the jobs that still run: the forge reruns only a run that is over. */
const RERUN_WAIT_MS = 20 * 60_000;

const seconds = (ms: number): string => `${Math.round(ms / 1000)}s`;

type HeadRun = { id: number; name: string; conclusion: string; url: string | null };

/**
 * The Actions runs API's word on the PR head, asked when the check rollup
 * still lists checks pending (#646): the rollup can lag, or describe another
 * commit, while the runs API keys on the head SHA. Returns the head's newest
 * run per workflow when every one completed without failing and every
 * pending check is an Actions run; else null and the rollup's verdict stands.
 */
function headRunsPassed(
  resolved: ResolvedForge,
  status: ForgePrStatus,
  missing: { required: readonly string[] | null; expected: readonly string[] },
): HeadRun[] | null {
  if (resolved.forge.kind !== "github") return null;
  // A required or expected check not posted on the head yet is not a pass, whatever the runs say.
  if ((missing.required?.length ?? 0) > 0 || missing.expected.length > 0) return null;
  const pending = status.checks.filter((check) => check.state === "pending");
  if (!pending.length || pending.some((check) => check.runId === null)) return null;
  if (status.checks.some((check) => check.state === "failing")) return null;
  const onHead = actionsRuns(resolved, status.head.sha);
  if (!onHead) return null;
  const passed = (headRun: ActionsRun) =>
    headRun.status === "completed" && PASSED_RUN.has(headRun.conclusion);
  // Each pending check's own run (a workflow can run twice on one head: push and pull_request).
  const byId = new Map(onHead.map((headRun) => [headRun.id, headRun]));
  for (const check of pending) {
    const own = check.runId === null ? undefined : byId.get(check.runId);
    if (!own || !passed(own)) return null;
  }
  const newest = new Map<number, ActionsRun>();
  for (const headRun of onHead) {
    const key = headRun.workflowId ?? headRun.id;
    if ((newest.get(key)?.id ?? -1) < headRun.id) newest.set(key, headRun);
  }
  const runs = [...newest.values()];
  if (!runs.length) return null;
  if (!runs.every(passed)) return null;
  return runs.map((headRun) => ({
    id: headRun.id,
    name: headRun.name ?? `run ${headRun.id}`,
    conclusion: headRun.conclusion ?? "",
    url: headRun.url,
  }));
}

async function wait(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, {
    pr: "value",
    branch: "value",
    ref: "value",
    tag: "value",
    head: "value",
    timeout: "value",
    interval: "value",
  });
  if (typeof flags === "string") return usage(io, flags, WAIT_USAGE);
  if (flags.values.ref !== undefined) {
    if (flags.values.branch !== undefined)
      return usage(io, "pass --branch or --ref, not both: --ref is --branch here", WAIT_USAGE);
    // Branch-only: a hex-looking name is a commit unless such a branch is known here.
    const ref = flags.values.ref;
    const known = [`refs/heads/${ref}`, `refs/remotes/origin/${ref}`].some(
      (name) => resolveRef(io.cwd, name) !== null,
    );
    if (/^[0-9a-f]{7,64}$/u.test(ref) && !known)
      return usage(
        io,
        `--ref names a branch here; for a commit pass --branch <b> --head ${flags.values.ref}`,
        WAIT_USAGE,
      );
    flags.values.branch = flags.values.ref;
  }
  if (flags.positionals.length)
    return usage(io, `unexpected argument ${flags.positionals[0]}`, WAIT_USAGE);
  const pr = positiveInt(flags.values.pr, "--pr");
  if (typeof pr === "string") return usage(io, pr, WAIT_USAGE);
  const timeoutMs = parseDuration(flags.values.timeout ?? "20m");
  const intervalMs = parseDuration(flags.values.interval ?? "30s");
  if (timeoutMs === null || timeoutMs > 6 * 3_600_000)
    return usage(io, "--timeout must be a duration up to 6h (20m, 90s)", WAIT_USAGE);
  if (intervalMs === null || intervalMs < 1000 || intervalMs > 600_000)
    return usage(io, "--interval must be between 1s and 10m", WAIT_USAGE);
  if (pr && flags.values.branch) return usage(io, "pass --pr or --branch, not both", WAIT_USAGE);
  const head = flags.values.head ?? null;
  if (head !== null && !/^[0-9a-f]{7,64}$/u.test(head))
    return usage(io, "--head must be a commit sha (7-64 hex chars)", WAIT_USAGE);
  const tag = flags.values.tag;
  if (tag !== undefined && (pr || flags.values.branch || head))
    return usage(
      io,
      "pass --tag alone: it waits on the tag's runs, not a PR, branch or head",
      WAIT_USAGE,
    );

  const target = tag
    ? `tag ${tag}`
    : pr
      ? `PR #${pr}`
      : flags.values.branch
        ? `branch ${flags.values.branch}`
        : "this branch's PR";
  announce(
    io,
    `ci wait: waiting on CI for ${target} for up to ${flags.values.timeout ?? "20m"} (--timeout <dur> sets it);${BACKGROUND_HINT}`,
  );
  // One hard deadline for every API call, from resolving the forge and the
  // identity check to the final status build (M2). A zero or tiny --timeout
  // still gets one complete poll.
  const started = forgeDeps.now();
  const deadline = started + timeoutMs;
  const connected = connect(io, flags.values.branch, {
    deadline: started + Math.max(timeoutMs, ONE_POLL_MS),
  });
  if (!connected.ok) return forgeFail(io, connected);
  const resolved = connected.data;
  if (tag) return waitOnTag(io, { resolved, tag, started, deadline, intervalMs, timeoutMs });
  const number = selectPr(io.cwd, resolved, { pr, branch: flags.values.branch ?? null });
  // A named branch with no PR (a trunk after a merge): its push runs.
  if (!number.ok && number.code === "not_found" && flags.values.branch)
    return waitOnBranch(io, {
      resolved,
      branch: flags.values.branch,
      head,
      started,
      deadline,
      intervalMs,
      timeoutMs,
    });
  if (!number.ok) return forgeFail(io, number);

  const expected =
    head ??
    (flags.values.branch
      ? resolveRef(io.cwd, `refs/heads/${flags.values.branch}`)
      : headSha(io.cwd));
  const running = liveCiWaiter(io.cwd, number.data, expected);
  if (running) {
    const at = running.head ?? expected;
    return emit(
      io,
      fail(
        "busy",
        `a workit ci wait for PR #${number.data}${at ? ` at ${at.slice(0, 12)}` : ""} is already running (pid ${running.pid}, until ${new Date(running.deadline).toISOString()}); its result arrives when it ends`,
        {
          data: { state: "in_flight", pr: number.data, waiter: running },
          unblock: "read the running wait's output when it ends; do not start another wait",
        },
      ),
    );
  }
  const claim = claimCiWaiter(io.cwd, number.data, { head, timeoutMs });
  try {
    return await pollChecks(io, {
      resolved,
      pr: number.data,
      head,
      started,
      deadline,
      intervalMs,
      timeoutMs,
      claim,
    });
  } finally {
    claim.release();
  }
}

type PollTarget = {
  resolved: ResolvedForge & { identity: NonNullable<PrStatusDoc["identity"]> };
  pr: number;
  head: string | null;
  started: number;
  deadline: number;
  intervalMs: number;
  timeoutMs: number;
  claim: CiWaiterClaim;
};

async function pollChecks(
  io: Io,
  { resolved, pr, head, started, deadline, intervalMs, timeoutMs, claim }: PollTarget,
): Promise<number> {
  const actor = actorFromEnv(io.env);
  let polls = 0;
  let errors = 0;
  let status: ForgePrStatus | null = null;
  let verdict: WaitVerdict = { state: "waiting", reason: "not_polled" };
  // Unreadable branch protection: the base branch's check names stand in for
  // the required ones. Read once; a failed read means no expectation (#510).
  let baseContexts: string[] | null = null;
  let expectedMissing: string[] = [];
  let headRuns: HeadRun[] | null = null;
  let rollupPending: string[] = [];
  // The last poll's CI presence for `status` (#1003): the final document
  // reuses it, since a read past the deadline would come back unknown.
  let presence: CiPresence | undefined;
  // The run still to come while the forge shows the one before it (#1525).
  let toCome: string | null = null;
  // The forge may only be late with this checkout's push.
  let lags = false;
  const waiting = progressFor(io).start("Waiting for CI");
  const abort = (...args: [Parameters<typeof forgeFail>[1], Record<string, unknown>?]) => {
    waiting.end("failed");
    return forgeFail(io, ...args);
  };
  for (;;) {
    const read = resolved.forge.prStatus(pr);
    polls += 1;
    const elapsedMs = forgeDeps.now() - started;
    if (read.ok) {
      errors = 0;
      status = read.data;
      claim.setHead(status.head.sha);
      const doc = buildStatusDoc(io.cwd, resolved, status, {
        logLines: 0,
        behind: false,
        now: forgeDeps.now(),
      });
      if (!doc.ok) return abort(doc);
      const { ciConfigured, ciReason } = doc.data.checks;
      presence = ciReason === null ? undefined : { configured: ciConfigured, why: ciReason };
      recordPrStatus(io.cwd, doc.data, actor);
      if (status.requiredContexts === null && baseContexts === null) {
        const base = resolved.forge.branchChecks(status.base);
        baseContexts = base.ok ? [...new Set(base.data.checks.map((check) => check.context))] : [];
      }
      const seen = new Set(status.checks.map((check) => check.context));
      expectedMissing = (baseContexts ?? []).filter((context) => !seen.has(context));
      const settled = verdict.reason === "forge_settling";
      verdict = waitVerdict(doc.data, { head, elapsedMs, expectedMissing });
      // A merge queue that lands the PR ends the forge's settling: nothing is left to wait for.
      if (settled && verdict.reason === "pr_merged") verdict = { state: "ready", reason: "merged" };
      if (verdict.state === "waiting" && verdict.reason === "checks_pending") {
        headRuns = headRunsPassed(resolved, status, {
          required: doc.data.checks.missingRequired,
          expected: expectedMissing,
        });
        if (headRuns) {
          rollupPending = doc.data.checks.pending;
          verdict = { state: "ready", reason: "runs_passed" };
        }
      }
      toCome = null;
      if (verdict.state !== "waiting" && status.state === "open") {
        const pushed = head
          ? null
          : awaitedPush(io.cwd, {
              remote: resolved.remote,
              branch: status.head.branch,
              now: status.head.sha,
              elapsedMs,
            });
        if (pushed) toCome = `the forge does not show the pushed head ${pushed.slice(0, 12)} yet`;
        else if (verdict.state !== "blocked")
          toCome = runToCome(io.cwd, resolved, {
            sha: status.head.sha,
            failing:
              verdict.state === "failed"
                ? gatingChecks(status).checks.filter((check) => check.state === "failing")
                : [],
            now: forgeDeps.now(),
          });
        if (toCome) {
          verdict = { state: "waiting", reason: "new_run_pending" };
          headRuns = null;
        }
      }
      if (verdict.state !== "waiting") break;
      if (head && verdict.reason === "head_mismatch") {
        const now = status.head.sha;
        lags = pushLags(io.cwd, {
          remote: resolved.remote,
          branch: status.head.branch,
          head,
          now,
        });
        if (!lags || elapsedMs >= PUSH_LAG_MS) {
          verdict = {
            state: "blocked",
            reason: "head_mismatch",
            unblock: lags
              ? `workit ci wait --pr ${pr} --head ${head}  # when you just pushed it; for the head the forge reports: --head ${now}`
              : `workit ci wait --pr ${pr} --head ${now}  # the PR's head now`,
          };
          break;
        }
      }
      const pending = doc.data.checks.pending;
      if (verdict.reason === "forge_settling")
        waiting.label(`Waiting for the forge: ${settling(doc.data)}`);
      else if (toCome) waiting.label(`Waiting for CI: ${toCome}`);
      else
        waiting.label(
          `Waiting for CI: ${pending.length} check${pending.length === 1 ? "" : "s"} pending${pending.length ? ` (${pending.slice(0, 3).join(", ")}${pending.length > 3 ? ", …" : ""})` : ""}`,
        );
    } else {
      errors += 1;
      if (read.code !== "unavailable" && read.code !== "failed") return abort(read);
      if (errors >= MAX_POLL_ERRORS) return abort(read, { polls });
    }
    const remaining = deadline - forgeDeps.now();
    if (remaining <= 0) break;
    await forgeDeps.sleep(Math.min(pollDelay(intervalMs, polls - 1), remaining));
  }
  const elapsedMs = forgeDeps.now() - started;
  waiting.end(
    verdict.state === "ready" ? "done" : verdict.state === "waiting" ? "skipped" : "failed",
  );
  if (!status)
    return emit(
      io,
      fail("unavailable", "no successful poll before the timeout", { data: { polls } }),
    );
  // The final payload is the full status, built inside what is left of the
  // deadline: log tails and the behind-base fetch are clamped (or skipped).
  const left = deadline - forgeDeps.now();
  const built = buildStatusDoc(io.cwd, resolved, status, {
    now: forgeDeps.now(),
    ci: presence,
    logLines: verdict.state === "failed" && left > 0 ? 60 : 0,
    behind: left >= 1000,
    behindTimeoutMs: Math.max(1000, Math.min(15_000, left)),
    identity: resolved.identity,
  });
  if (!built.ok) return forgeFail(io, built);
  const doc: PrStatusDoc = built.data;
  const data = {
    // A wait that ends with runs still going says so: `in_progress`.
    state: verdict.state === "waiting" ? "in_progress" : verdict.state,
    ...(verdict.state === "failed" && doc.checks.pending.length > 0
      ? { failFast: true, stillRunning: doc.checks.pending }
      : {}),
    reason: verdict.reason,
    ...(verdict.reason === "head_mismatch" ? { waitedHead: head, head: doc.head.sha } : {}),
    ...(expectedMissing.length > 0 ? { expectedMissing } : {}),
    ...(toCome ? { toCome } : {}),
    ...(headRuns ? { runs: headRuns, rollupPending } : {}),
    polls,
    elapsedMs,
    timeoutMs,
    status: doc,
  };
  if (!io.json && verdict.state !== "ready")
    for (const value of renderStatus(doc)) io.stdout(`${value}\n`);
  const never =
    expectedMissing.length > 0
      ? `; checks the base ran never registered: ${expectedMissing.join(", ")}`
      : "";
  if (verdict.state === "ready")
    return emit(io, ok(data), () => [
      (verdict.reason === "no_ci"
        ? `CI none: no CI configured for this head (no checks registered within the grace) after ${polls} poll${polls === 1 ? "" : "s"}, ${seconds(elapsedMs)}`
        : `CI pass (${verdict.reason}) after ${polls} poll${polls === 1 ? "" : "s"}, ${seconds(elapsedMs)}`) +
        never,
      ...(headRuns
        ? [
            `the check rollup still lists pending: ${rollupPending.join(", ")}; the Actions runs API says every run for head ${doc.head.sha.slice(0, 12)} completed, so it is trusted:`,
            ...headRuns.map(
              (headRun) =>
                `  run ${headRun.id} ${headRun.name}: ${headRun.conclusion}${headRun.url ? `  ${headRun.url}` : ""}`,
            ),
          ]
        : []),
      ...renderStatus(doc),
    ]);
  if (verdict.state === "failed")
    return emit(
      io,
      fail("failed", `CI fail: ${doc.checks.failing.map((check) => check.name).join(", ")}`, {
        data,
        unblock: "fix the failure, or if it is a flake: workit ci rerun --failed --reason flake",
      }),
    );
  if (verdict.state === "blocked")
    return emit(
      io,
      fail(
        "blocked",
        verdict.reason === "head_mismatch"
          ? lags
            ? `CI wait ended: after ${seconds(elapsedMs)} the forge still reports ${doc.head.sha} as the head of PR #${doc.number}, not ${head}, which this wait is for`
            : `CI wait ended: the head of PR #${doc.number} is ${doc.head.sha}, not ${head}, which this wait is for`
          : `CI wait blocked: ${verdict.reason}`,
        { data, unblock: verdict.unblock },
      ),
    );
  const retry = `workit ci wait --pr ${doc.number}${head ? ` --head ${head}` : ""}`;
  if (verdict.reason === "forge_settling")
    return emit(
      io,
      fail(
        "pending",
        `CI passed, but the forge is still settling after ${seconds(elapsedMs)} (wait-forge: ${settling(doc)})`,
        { data, unblock: `Retry as: ${retry}` },
      ),
    );
  if (toCome)
    return emit(
      io,
      fail(
        "pending",
        `CI still waits for the new run after ${seconds(elapsedMs)}: ${toCome}; the checks above are of the run before`,
        { data, unblock: `Retry as: ${retry}` },
      ),
    );
  if (verdict.reason === "checks_not_registered")
    return emit(
      io,
      fail(
        "pending",
        `CI never registered a check on head ${doc.head.sha.slice(0, 12)} after ${seconds(elapsedMs)}: the check set is empty (0 failing, 0 pending, 0 passing) and ${doc.checks.ciReason ?? "CI presence is unknown"}, so the empty set is not a pass`,
        {
          data,
          unblock: `check the CI triggers for ${doc.head.branch} (a push that skipped CI needs a new push), then: ${retry}`,
        },
      ),
    );
  return emit(
    io,
    fail("pending", `CI still ${verdict.reason.replaceAll("_", " ")} after ${seconds(elapsedMs)}`, {
      data,
      unblock: `Retry as: ${retry}`,
    }),
  );
}

/** What the forge is still deciding on a `wait-forge` PR. */
const settling = (doc: PrStatusDoc): string =>
  doc.inMergeQueue ? "the PR is in the merge queue" : "mergeability is still computing";

/** `attempt`, again and again while it is `busy`, for up to RERUN_WAIT_MS. */
async function onceOver(
  io: Io,
  options: { failed: boolean },
  attempt: () => ForgeResult<RerunOutcome>,
): Promise<ForgeResult<RerunOutcome>> {
  let done = progressFor(io).runSync("Rerunning the checks", attempt, (r) =>
    r.ok ? "done" : "failed",
  );
  // A check named with --check may pass in the end, and would then run again for nothing.
  if (done.ok || done.code !== "busy" || !options.failed) return done;
  announce(
    io,
    `ci rerun: ${done.error}; waiting for it for up to ${RERUN_WAIT_MS / 60_000}m;${BACKGROUND_HINT}`,
  );
  const waiting = progressFor(io).start("Waiting for the run to end");
  for (let polls = 0, waited = 0; waited < RERUN_WAIT_MS; polls += 1) {
    const delay = pollDelay(30_000, polls);
    await forgeDeps.sleep(delay);
    waited += delay;
    done = attempt();
    if (done.ok || done.code !== "busy") break;
  }
  waiting.end(done.ok ? "done" : "failed");
  return !done.ok && done.code === "busy"
    ? { ...done, unblock: "the same workit ci rerun again: it waits for the run to end" }
    : done;
}

async function rerun(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, {
    pr: "value",
    branch: "value",
    ref: "value",
    run: "value",
    check: "list",
    failed: "boolean",
    reason: "value",
    force: "boolean",
  });
  if (typeof flags === "string") return usage(io, flags, RERUN_USAGE);
  if (flags.positionals.length)
    return usage(io, `unexpected argument ${flags.positionals[0]}`, RERUN_USAGE);
  const pr = positiveInt(flags.values.pr, "--pr");
  if (typeof pr === "string") return usage(io, pr, RERUN_USAGE);
  const runId = positiveInt(flags.values.run, "--run");
  if (typeof runId === "string") return usage(io, runId, RERUN_USAGE);
  const names = flags.lists.check ?? [];
  const targets = [
    pr ? "--pr" : null,
    flags.values.branch ? "--branch" : null,
    flags.values.ref ? "--ref" : null,
    runId ? "--run" : null,
  ].filter(Boolean);
  if (targets.length > 1)
    return usage(
      io,
      `pass one of --pr, --branch, --ref or --run, not ${targets.join(" and ")}`,
      RERUN_USAGE,
    );
  if (runId && names.length)
    return usage(
      io,
      "--run reruns the run's failed jobs: pass --failed or nothing, not --check",
      RERUN_USAGE,
    );
  if (names.length && flags.booleans.has("failed"))
    return usage(io, "pass --check or --failed, not both", RERUN_USAGE);
  const reason = flags.values.reason;
  if (reason !== "flake" && reason !== "infra")
    return usage(
      io,
      "--reason flake|infra is required: rerun only what you judged a flake or an infrastructure failure",
      RERUN_USAGE,
    );

  const connected = connect(io, flags.values.branch ?? flags.values.ref);
  if (!connected.ok) return forgeFail(io, connected);
  const resolved = connected.data;
  // A mutation needs a verified account: a credential that cannot read /user
  // passes reads with a note, but never a rerun when an account is configured.
  if (resolved.expectedAccount && resolved.identity.login === null)
    return emit(
      io,
      fail(
        "blocked",
        `identity_unverified: the credential cannot prove it is ${resolved.expectedAccount} (${resolved.identity.note ?? "no /user access"})`,
        {
          unblock: `use a credential for ${resolved.expectedAccount} that can read /user (vcs.tokenFile or ${resolved.forge.kind === "github" ? "gh" : "glab"} auth login --hostname ${resolved.forge.apiHost})`,
        },
      ),
    );
  const grant = requireGrant(io.cwd, "rerun", {
    target: forgeTarget(resolved.forge.apiHost, resolved.forge.repo),
  });
  if (!grant.allowed)
    return emit(
      io,
      fail("blocked", grant.error, { unblock: grant.unblock, data: { reason: grant.reason } }),
    );
  const options = { failed: names.length === 0, names, reason, force: flags.booleans.has("force") };
  if (runId) {
    const done = await onceOver(io, options, () =>
      executeRunRerun(io.cwd, resolved, runId, options),
    );
    if (!done.ok) return forgeFail(io, done);
    return rerunReport(io, done.data, `run ${runId}`);
  }
  // The reason is about the commit that was there first, not one pushed during the wait.
  let first: string | null = null;
  const moved = (now: string | null) => {
    first ??= now;
    return first === now
      ? null
      : failure(
          "blocked",
          `the head is now ${now?.slice(0, 12)}, not ${first?.slice(0, 12)}, whose run this waited for`,
          "look at the CI of the new head",
        );
  };
  const branch = flags.values.ref;
  if (branch) {
    const done = await onceOver(io, options, () => {
      const ref = resolved.forge.branchChecks(branch);
      if (!ref.ok) return ref;
      return moved(ref.data.sha) ?? executeBranchRerun(io.cwd, resolved, branch, ref.data, options);
    });
    if (!done.ok) return forgeFail(io, done);
    return rerunReport(io, done.data, `branch ${branch}`);
  }
  const number = selectPr(io.cwd, resolved, { pr, branch: flags.values.branch ?? null });
  if (!number.ok)
    return number.code === "not_found"
      ? emit(
          io,
          fail("not_found", `${number.error}; ci rerun targets a PR or a branch's latest CI run`, {
            unblock: `workit ci rerun --ref ${flags.values.branch ?? "<branch>"} --failed --reason flake  # the branch's latest run; or a PR: workit ci rerun --pr <n> --failed --reason flake`,
          }),
        )
      : forgeFail(io, number);
  const done = await onceOver(io, options, () => {
    const status = resolved.forge.prStatus(number.data);
    if (!status.ok) return status;
    return moved(status.data.head.sha) ?? executeRerun(io.cwd, resolved, status.data, options);
  });
  if (!done.ok) return forgeFail(io, done);
  return rerunReport(io, done.data, `#${done.data.pr}`);
}

function rerunReport(io: Io, outcome: RerunOutcome, target: string): number {
  return emit(io, ok(outcome), () => [
    `rerun requested on ${target} head ${outcome.head.slice(0, 7)} (${outcome.reason}${outcome.forced ? ", forced" : ""}): ${outcome.rerun.map((check) => check.name).join(", ")}`,
    ...(outcome.skipped.length ? [`not rerunnable here: ${outcome.skipped.join(", ")}`] : []),
    ...(outcome.recorded
      ? []
      : ["warning: the rerun could not be recorded; the once-per-head guard will not see it"]),
    outcome.branch !== null
      ? `next: workit pr merge, once ${outcome.branch} is green`
      : outcome.pr === null
        ? "next: workit ci wait --tag <tag> (a tag's run), or watch the run"
        : "next: workit ci wait",
  ]);
}

async function logs(argv: string[], io: Io): Promise<number> {
  const flags = parseFlags(argv, { pr: "value", branch: "value", failed: "boolean" });
  if (typeof flags === "string") return usage(io, flags, LOGS_USAGE);
  if (flags.positionals.length)
    return usage(io, `unexpected argument ${flags.positionals[0]}`, LOGS_USAGE);
  if (!flags.booleans.has("failed"))
    return usage(io, "pass --failed: only the failing steps' tails are printed", LOGS_USAGE);
  const pr = positiveInt(flags.values.pr, "--pr");
  if (typeof pr === "string") return usage(io, pr, LOGS_USAGE);
  if (pr && flags.values.branch) return usage(io, "pass --pr or --branch, not both", LOGS_USAGE);
  const connected = connect(io, flags.values.branch);
  if (!connected.ok) return forgeFail(io, connected);
  const resolved = connected.data;
  const number = selectPr(io.cwd, resolved, { pr, branch: flags.values.branch ?? null });
  if (!number.ok) return forgeFail(io, number);
  const status = resolved.forge.prStatus(number.data);
  if (!status.ok) return forgeFail(io, status);
  const doc = buildStatusDoc(io.cwd, resolved, status.data, { logLines: LOG_LINES, behind: false });
  if (!doc.ok) return forgeFail(io, doc);
  const data = {
    pr: doc.data.number,
    head: status.data.head.sha,
    failing: doc.data.checks.failing.map((check) => ({
      name: check.name,
      url: check.url,
      conclusion: check.conclusion,
      logTail: check.logTail,
      ...(check.logError ? { logError: check.logError } : {}),
    })),
  };
  return emit(io, ok(data), () =>
    data.failing.length
      ? [
          `PR #${data.pr} head ${data.head.slice(0, 7)}: ${data.failing.length} failing check${data.failing.length === 1 ? "" : "s"} (last ${LOG_LINES} log lines each)`,
          ...data.failing.flatMap((check) => [
            `x ${check.name}${check.conclusion ? ` (${check.conclusion})` : ""}${check.url ? ` ${check.url}` : ""}`,
            ...(check.logTail.length
              ? check.logTail.map((line) => `  ${line}`)
              : [
                  `  (no log: ${check.logError ?? "not an Actions job, or beyond the tails fetched"})`,
                ]),
          ]),
        ]
      : [`PR #${data.pr} head ${data.head.slice(0, 7)}: no failing checks`],
  );
}

export async function run(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "wait") return wait(rest, io);
  if (sub === "rerun") return rerun(rest, io);
  if (sub === "logs") return logs(rest, io);
  return usage(
    io,
    sub && !sub.startsWith("-") ? `unknown ci subcommand "${sub}"` : "missing ci subcommand",
    `${WAIT_USAGE}\n       ${RERUN_USAGE}\n       ${LOGS_USAGE}`,
  );
}
