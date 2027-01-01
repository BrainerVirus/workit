// `workit pr land <n…>` (#1438): land several independent verified PRs one
// after the other, in the given order.
//
// Each PR:
//   1. Skip immediately if a prerequisite named with `--after` was skipped (or,
//      when outside the list, is not merged on the forge).
//   2. If behind its base (or conflicting / rebase required): update in a clean
//      PR worktree or a temporary store worktree (never the user's checkout):
//      rebase onto `origin/<base>` with the changelog driver and push with a
//      lease; when the rebase conflicts on a branch that already resolved an
//      earlier merge of the base, abort the rebase and fall back to merging
//      `origin/<base>` instead; if that also conflicts, abort cleanly, record
//      the conflicting files, and skip.
//   3. Wait for CI up to `--ci-timeout`. When another `ci wait` for the same PR
//      and head already runs, join it instead of double-polling; if it ends
//      while checks are still pending, continue waiting up to the bound.
//   4. Merge through `mergePullRequest` (the exact `workit pr merge` gate:
//      READY, non-author verdict at the exact head, merge grant, base CI,
//      author guard, squash header). When the gate refuses only for a missing
//      verdict (`needs_verdict`), wait up to `--verdict-wait` polling the local
//      ledger (0 forge calls) and merge as soon as a valid verdict arrives; a
//      `failed_verdict` stops waiting immediately.
//      When another merge lands during 3 or 4 and the branch no longer merges,
//      it goes back to 2, a bounded number of times.
//   5. Any failure skips that PR, records why (including conflicting files),
//      and moves on to the next PR.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { requireGrant } from "../autonomy";
import { claimCiWaiter, liveCiWaiter, type CiWaiter, type CiWaiterClaim } from "../ci-waiter";
import { isProtectedTarget } from "../core/branch";
import { CHANGELOG_DRIVER, gitKeepingChangelog } from "../core/changelog-merge";
import { cleanupAfterMerge, pruneStale, type MergeCleanup } from "../core/cleanup";
import { prLaneGate } from "../core/policy/pr-lane";
import { pushTarget } from "../core/remotes";
import {
  executePush,
  git,
  gitCommit,
  gitError,
  operationInProgress,
  pushPreflight,
  type PushPlan,
} from "../git/ops";
import {
  fetchRefs,
  GIT_TIMEOUTS,
  hasCommit,
  remoteRefTip,
  resolveRef,
  type GitNetworkAuth,
} from "../git/rev";
import { appendObserved, storeRoot, type LedgerActor } from "../ledger";
import { verdictRows } from "../ledger-queries";
import { checkVerdictsCovered } from "../verdict-cover";
import { landedBaseGuard } from "./merge-gate-merged-base";
import {
  baseTarget,
  borrowForgeHead,
  forgeLogin,
  mergePullRequest,
  otherAuthor,
  type MergeInput,
  type MergeRefusal,
  type Sleep,
} from "./pr-ops";
import {
  buildStatusDoc,
  mergeGateForge,
  pollDelay,
  PUSH_LAG_MS,
  recordPrStatus,
  waitVerdict,
  waiveChecks,
  type CheckWaiver,
  type PrStatusDoc,
  type WaivedCheck,
} from "./report";
import type { ResolvedForge } from "./resolve";
import { failure, success, type ForgePrStatus, type ForgeResult, type MergeMethod } from "./types";

/** Consecutive transient forge errors tolerated while polling CI. */
const MAX_POLL_ERRORS = 3;
/** Times one PR is brought up to date again because another merge landed meanwhile. */
const MAX_UPDATES_AGAIN = 5;

/** Test seams: push preflight, CI waiter registry, and rebase timeout. */
export const prLandDeps: {
  pushPlan: (cwd: string, branch: string) => ForgeResult<PushPlan>;
  liveCiWaiter: (cwd: string, pr: number, head: string | null, nowMs?: number) => CiWaiter | null;
  claimCiWaiter: (
    cwd: string,
    pr: number,
    options: { head: string | null; timeoutMs: number; nowMs?: number },
  ) => CiWaiterClaim;
  rebaseTimeoutMs: number;
} = {
  pushPlan: (cwd, branch) => pushPreflight(cwd, { branch }),
  liveCiWaiter,
  claimCiWaiter,
  rebaseTimeoutMs: Number(process.env.WORKIT_STACK_REBASE_TIMEOUT_MS) || 10 * 60_000,
};

export type PrLandItem = {
  pr: number;
  /** Prerequisite PR numbers (`--after`) that must have landed first. */
  after: number[];
};

export type PrLandInput = {
  items: PrLandItem[];
  method: MergeMethod;
  deleteBranch: boolean;
  implicitDelete?: boolean;
  actor: LedgerActor;
  env?: NodeJS.ProcessEnv;
  dryRun: boolean;
  ciTimeoutMs: number;
  verdictWaitMs: number;
  intervalMs: number;
  baseRedOk?: { reason: string } | null;
  othersPr?: { reason: string } | null;
  allowFailing?: CheckWaiver | null;
  squashHeader?: MergeInput["squashHeader"];
  pushAuth?: (branch: string) => GitNetworkAuth | null;
  onProgress?: (message: string) => void;
};

export type PrLandCtx = {
  cwd: string;
  resolved: ResolvedForge;
  sleep: Sleep;
  now: () => number;
};

export type PrLandUpdateMode = "none" | "rebased" | "merged";

export type PrLandLanded = {
  pr: number;
  branch: string;
  base: string;
  head: string;
  mergeSha: string | null;
  updated: PrLandUpdateMode;
  waitedForVerdictMs: number;
  joinedCiWait: boolean;
  waived: WaivedCheck[];
  deletedBranch: boolean | { error: string } | { skipped: string };
  localCleanup: MergeCleanup | null;
};

export type PrLandAlreadyMerged = {
  pr: number;
  branch: string;
};

export type PrLandSkipped = {
  pr: number;
  branch: string | null;
  reason: string;
  detail: string;
  conflicts?: string[];
  dependency?: number;
  unblock?: string;
};

export type PrLandDryRunItem = {
  pr: number;
  branch: string;
  base: string;
  needsUpdate: boolean;
  needsVerdict: boolean;
};

export type PrLandOutcome = {
  dryRun: boolean;
  landed: PrLandLanded[];
  alreadyMerged: PrLandAlreadyMerged[];
  skipped: PrLandSkipped[];
  wouldLand: PrLandDryRunItem[];
  summary: string;
};

const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 12) : "?");

const prLabel = (kind: "github" | "gitlab", pr: number): string =>
  `${kind === "github" ? "PR #" : "MR !"}${pr}`;

// ---------------------------------------------------------------------------
// git helpers (worktree-isolated, never touching the user's main checkout)

const isAncestor = (cwd: string, ancestor: string, descendant: string): boolean =>
  Boolean(ancestor) &&
  Boolean(descendant) &&
  git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]).ok;

const trackedDirt = (dir: string): boolean => {
  const status = git(dir, ["status", "--porcelain", "--untracked-files=no"]);
  return !status.ok || status.stdout.trim() !== "";
};

const conflictedPaths = (dir: string): string[] =>
  git(dir, ["diff", "--name-only", "--diff-filter=U"])
    .stdout.split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** The worktree that currently has `branch` checked out, if any. */
function worktreeOf(cwd: string, branch: string): string | null {
  const list = git(cwd, ["worktree", "list", "--porcelain"]);
  if (!list.ok) return null;
  let current: string | null = null;
  for (const line of list.stdout.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
    else if (line === `branch refs/heads/${branch}` && current) return current;
  }
  return null;
}

/** Conflicts `head` has against `base` without touching any checkout (for --dry-run). */
function dryRunConflicts(cwd: string, base: string, head: string): string[] | null {
  const run = git(
    cwd,
    [
      "-c",
      `merge.${CHANGELOG_DRIVER}.driver=git merge-file %A %O %B`,
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "-z",
      base,
      head,
    ],
    { timeoutMs: GIT_TIMEOUTS.worktree },
  );
  if (run.status === 0) return [];
  if (run.status !== 1) return null;
  const [, ...paths] = run.stdout.split("\0").filter(Boolean);
  return [...new Set(paths)];
}

/** Ensure both `origin/<base>` and the PR head commit are present locally. */
function fetchBaseAndHead(
  cwd: string,
  resolved: ResolvedForge,
  doc: PrStatusDoc,
): ForgeResult<{ baseSha: string; headSha: string }> {
  const baseRef = `refs/remotes/${resolved.baseRemote}/${doc.base}`;
  const fetchedBase = fetchRefs(cwd, resolved.baseRemote, [`+refs/heads/${doc.base}:${baseRef}`]);
  if (!fetchedBase.ok)
    return failure(
      fetchedBase.code,
      `${resolved.baseRemote}/${doc.base} could not be fetched (${fetchedBase.error})`,
    );
  const baseSha = resolveRef(cwd, `${baseRef}^{commit}`);
  if (!baseSha)
    return failure(
      "not_found",
      `${resolved.baseRemote}/${doc.base} does not resolve to a commit after fetch`,
    );
  const head = doc.head.sha;
  if (!hasCommit(cwd, head)) {
    const pullRef =
      resolved.forge.kind === "github"
        ? `refs/pull/${doc.number}/head`
        : `refs/merge-requests/${doc.number}/head`;
    fetchRefs(cwd, resolved.remote, [
      `+refs/heads/${doc.head.branch}:refs/remotes/${resolved.remote}/${doc.head.branch}`,
    ]);
    if (!hasCommit(cwd, head)) fetchRefs(cwd, resolved.remote, [head]);
    if (!hasCommit(cwd, head)) fetchRefs(cwd, resolved.baseRemote, [pullRef]);
  }
  if (!hasCommit(cwd, head))
    return failure(
      "unavailable",
      `PR head ${short(head)} could not be fetched from ${resolved.remote}`,
    );
  return success({ baseSha, headSha: head });
}

type UpdateResult =
  | { ok: true; head: string; mode: PrLandUpdateMode; pushed: boolean }
  | { ok: false; reason: string; detail: string; conflicts?: string[]; unblock?: string };

/**
 * Bring `branch` up to date with `baseSha` in its clean worktree or a temporary
 * store worktree (never the user's main checkout): rebase onto `baseSha` and
 * lease-push; when rebase conflicts on a branch with an earlier merge commit,
 * abort the rebase and fall back to merging `baseSha` instead.
 */
function updateBranchOntoBase(
  cwd: string,
  resolved: ResolvedForge,
  doc: PrStatusDoc,
  baseSha: string,
  input: PrLandInput,
): UpdateResult {
  const branch = doc.head.branch;
  const headSha = doc.head.sha;
  const onto = `${resolved.baseRemote}/${doc.base}`;

  if (isAncestor(cwd, baseSha, headSha) && !doc.conflicts && !doc.rebaseRequired)
    return { ok: true, head: headSha, mode: "none", pushed: false };

  if (doc.headRepo !== null)
    return {
      ok: false,
      reason: "fork_pr",
      detail: `${prLabel(resolved.forge.kind, doc.number)} comes from fork ${doc.headRepo}; workit pr land does not push updates to a fork`,
    };

  if (isProtectedTarget(cwd, branch))
    return {
      ok: false,
      reason: "protected_branch",
      detail: `${branch} is protected by the workspace branch policy; refusing to rewrite it`,
    };

  const owner = worktreeOf(cwd, branch);
  let workDir: string;
  let tempDir: string | null = null;
  let createdLocalBranch = false;
  let previousLocalTip: string | null = null;

  if (owner) {
    if (operationInProgress(owner))
      return {
        ok: false,
        reason: "worktree_busy",
        detail: `${branch} has a git operation in progress in ${owner}`,
      };
    if (trackedDirt(owner))
      return {
        ok: false,
        reason: "worktree_dirty",
        detail: `${branch} has uncommitted tracked changes in ${owner}`,
      };
    const localTip = resolveRef(owner, `refs/heads/${branch}`);
    previousLocalTip = localTip;
    if (localTip !== headSha) {
      if (localTip && isAncestor(owner, localTip, headSha)) {
        const ff = git(owner, ["merge", "--ff-only", "--quiet", headSha], {
          timeoutMs: GIT_TIMEOUTS.worktree,
        });
        if (!ff.ok)
          return {
            ok: false,
            reason: "branch_diverged",
            detail: `could not fast-forward ${branch} in ${owner} to ${short(headSha)}: ${gitError(ff)}`,
          };
      } else {
        return {
          ok: false,
          reason: "branch_diverged",
          detail: `local ${branch} in ${owner} (${short(localTip)}) diverged from PR head ${short(headSha)}`,
        };
      }
    }
    workDir = owner;
  } else {
    const root = storeRoot(cwd);
    if (!root.ok)
      return {
        ok: false,
        reason: "store_unavailable",
        detail: root.error,
      };
    const scratchRoot = path.join(root.value.root, "pr-land-worktrees");
    fs.mkdirSync(scratchRoot, { recursive: true });
    tempDir = path.join(
      scratchRoot,
      `${branch.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 40)}-${randomBytes(4).toString("hex")}`,
    );
    const localTip = resolveRef(cwd, `refs/heads/${branch}`);
    previousLocalTip = localTip;
    if (localTip === null) {
      const added = git(cwd, ["worktree", "add", "-q", "-b", branch, tempDir, headSha], {
        timeoutMs: GIT_TIMEOUTS.worktree,
      });
      if (!added.ok)
        return {
          ok: false,
          reason: "worktree_failed",
          detail: `could not prepare temporary worktree for ${branch}: ${gitError(added)}`,
        };
      createdLocalBranch = true;
    } else if (localTip === headSha || isAncestor(cwd, localTip, headSha)) {
      const added = git(cwd, ["worktree", "add", "-q", tempDir, branch], {
        timeoutMs: GIT_TIMEOUTS.worktree,
      });
      if (!added.ok)
        return {
          ok: false,
          reason: "worktree_failed",
          detail: `could not prepare temporary worktree for ${branch}: ${gitError(added)}`,
        };
      if (localTip !== headSha) {
        const ff = git(tempDir, ["merge", "--ff-only", "--quiet", headSha], {
          timeoutMs: GIT_TIMEOUTS.worktree,
        });
        if (!ff.ok) {
          git(cwd, ["worktree", "remove", "--force", tempDir]);
          return {
            ok: false,
            reason: "branch_diverged",
            detail: `could not fast-forward ${branch} to ${short(headSha)}: ${gitError(ff)}`,
          };
        }
      }
    } else {
      return {
        ok: false,
        reason: "branch_diverged",
        detail: `local ${branch} (${short(localTip)}) diverged from PR head ${short(headSha)}`,
      };
    }
    workDir = tempDir;
  }

  const restoreBranch = () => {
    const target = previousLocalTip ?? headSha;
    git(workDir, ["reset", "--quiet", "--hard", target]);
  };
  let committedUpdate = false;

  try {
    // Check remote tip before rewriting so we never overwrite a newer push.
    const prePlan = prLandDeps.pushPlan(workDir, branch);
    if (!prePlan.ok)
      return {
        ok: false,
        reason: prePlan.code,
        detail: prePlan.error,
        unblock: prePlan.unblock,
      };
    const auth = input.pushAuth?.(branch) ?? null;
    const remoteBefore = remoteRefTip(workDir, prePlan.data.rawUrl, `refs/heads/${branch}`, {
      auth,
    });
    if (!remoteBefore.ok)
      return {
        ok: false,
        reason: remoteBefore.code,
        detail: `${prePlan.data.remote}/${branch} could not be read (${remoteBefore.error})`,
      };
    if (remoteBefore.sha !== headSha)
      return {
        ok: false,
        reason: "head_mismatch",
        detail: `${prePlan.data.remote}/${branch} moved to ${short(remoteBefore.sha)}, not PR head ${short(headSha)}`,
      };
    const pushGrant = requireGrant(cwd, "push", {
      forge: !prePlan.data.local,
      target: () => pushTarget(cwd, prePlan.data.remote),
    });
    if (!pushGrant.allowed)
      return {
        ok: false,
        reason: "grant_required",
        detail: `updating ${branch} needs the push grant (${pushGrant.error})`,
        unblock: pushGrant.unblock,
      };

    // Detect an earlier merge of the base already resolved on this branch.
    const mergeCount = git(workDir, ["rev-list", "--count", "--merges", `${baseSha}..${headSha}`]);
    const hasEarlierMerge = mergeCount.ok && Number(mergeCount.stdout.trim()) > 0;

    const gitEnv: NodeJS.ProcessEnv = {
      ...(input.env ?? process.env),
      PATH: (input.env ?? process.env).PATH,
      GIT_TERMINAL_PROMPT: "0",
      GIT_EDITOR: "true",
      GIT_SEQUENCE_EDITOR: "true",
      GIT_MERGE_AUTOEDIT: "no",
      LC_ALL: "C",
      LANGUAGE: "C",
    };

    const { run: rebaseRun } = gitKeepingChangelog(
      workDir,
      (config) =>
        git(
          workDir,
          [
            ...config,
            "-c",
            "rebase.autoStash=false",
            "-c",
            "rebase.updateRefs=false",
            "rebase",
            "--quiet",
            "--no-autosquash",
            baseSha,
          ],
          { env: gitEnv, timeoutMs: prLandDeps.rebaseTimeoutMs },
        ),
      (config) =>
        git(workDir, [...config, "rebase", "--continue"], {
          env: gitEnv,
          timeoutMs: prLandDeps.rebaseTimeoutMs,
        }),
    );

    let mode: PrLandUpdateMode = "rebased";
    if (!rebaseRun.ok) {
      const rebaseConflicts = conflictedPaths(workDir);
      if (operationInProgress(workDir)) git(workDir, ["rebase", "--abort"]);
      if (resolveRef(workDir, "HEAD") !== headSha)
        git(workDir, ["reset", "--quiet", "--hard", headSha]);

      if (rebaseConflicts.length > 0 && hasEarlierMerge) {
        // An earlier merge of base was already resolved on this branch: fall back to merging base.
        const rawMsg = `chore: merge ${doc.base} into ${branch}`;
        const message = rawMsg.length <= 72 ? rawMsg : `chore: merge ${doc.base}`;
        const { run: mergeRun } = gitKeepingChangelog(workDir, (config) =>
          git(
            workDir,
            [
              ...config,
              "-c",
              "merge.autoStash=false",
              "merge",
              "--no-ff",
              "--no-commit",
              "-m",
              message,
              baseSha,
            ],
            { env: gitEnv, timeoutMs: prLandDeps.rebaseTimeoutMs },
          ),
        );
        const inMerge = operationInProgress(workDir)?.operation === "merge";
        const mergeConflicts = mergeRun.ok ? [] : conflictedPaths(workDir);
        if (!mergeRun.ok && !(mergeRun.status === 1 && inMerge && !mergeConflicts.length)) {
          if (inMerge) git(workDir, ["merge", "--abort"]);
          restoreBranch();
          const files = mergeConflicts.length ? mergeConflicts : rebaseConflicts;
          return {
            ok: false,
            reason: "conflict",
            detail: `conflicts with ${onto} in ${files.join(", ")} (rebase and fallback merge both conflicted)`,
            conflicts: files,
          };
        }
        if (inMerge) {
          const committed = gitCommit(workDir, {
            message,
            staged: true,
            allowEmpty: true,
            trailers: [],
            actor: input.actor,
            ...(input.env ? { env: input.env } : {}),
          });
          if (!committed.ok) {
            git(workDir, ["merge", "--abort"]);
            restoreBranch();
            return {
              ok: false,
              reason: "merge_commit_failed",
              detail: `fallback merge of ${onto} into ${branch} could not commit: ${committed.error}`,
              unblock: committed.unblock,
            };
          }
        }
        mode = "merged";
      } else if (rebaseConflicts.length > 0) {
        return {
          ok: false,
          reason: "conflict",
          detail: `conflicts with ${onto} in ${rebaseConflicts.join(", ")}`,
          conflicts: rebaseConflicts,
        };
      } else {
        return {
          ok: false,
          reason: "rebase_failed",
          detail: `rebase of ${branch} onto ${onto} failed: ${gitError(rebaseRun)}`,
        };
      }
    }

    const newHead = resolveRef(workDir, "HEAD");
    if (!newHead) {
      restoreBranch();
      return {
        ok: false,
        reason: "rebase_failed",
        detail: `${branch} HEAD unreadable after update`,
      };
    }
    if (newHead === headSha) return { ok: true, head: headSha, mode: "none", pushed: false };

    if (mode === "rebased") {
      const countRun = git(workDir, ["rev-list", "--count", `${baseSha}..${newHead}`]);
      const commits = countRun.ok ? Number(countRun.stdout.trim()) || 0 : 0;
      if (commits === 0) {
        restoreBranch();
        return {
          ok: false,
          reason: "empty_after_rebase",
          detail: `${onto} already contains all commits of ${branch}; nothing left to push`,
        };
      }
      appendObserved(cwd, {
        type: "branch.rebased",
        actor: input.actor,
        branch,
        base: onto,
        baseSha,
        previous: headSha,
        head: newHead,
      });
    }

    const postPlan = prLandDeps.pushPlan(workDir, branch);
    if (!postPlan.ok) {
      restoreBranch();
      return {
        ok: false,
        reason: postPlan.code,
        detail: postPlan.error,
        unblock: postPlan.unblock,
      };
    }
    const pushed = executePush(workDir, postPlan.data, {
      forceWithLease: mode === "rebased",
      expect: mode === "rebased" ? headSha : null,
      actor: input.actor,
      auth,
    });
    if (!pushed.ok) {
      restoreBranch();
      return {
        ok: false,
        reason: "push_failed",
        detail: `updated ${branch} (${short(headSha)} -> ${short(newHead)}) but push failed: ${pushed.error}`,
        unblock: pushed.unblock,
      };
    }

    // Keep the remote tracking ref aligned so `branchHead` sees `newHead` even
    // when a temporary local branch is removed right after.
    git(cwd, ["update-ref", `refs/remotes/${resolved.remote}/${branch}`, newHead]);
    committedUpdate = true;
    return { ok: true, head: newHead, mode, pushed: true };
  } finally {
    if (!committedUpdate && !tempDir && previousLocalTip) {
      if (operationInProgress(workDir)) {
        git(workDir, ["rebase", "--abort"]);
        git(workDir, ["merge", "--abort"]);
      }
      if (resolveRef(workDir, "HEAD") !== previousLocalTip) restoreBranch();
    }
    if (tempDir) {
      git(cwd, ["worktree", "remove", "--force", tempDir]);
      if (createdLocalBranch) git(cwd, ["update-ref", "-d", `refs/heads/${branch}`]);
      pruneStale(cwd);
    }
  }
}

// ---------------------------------------------------------------------------
// CI wait (join existing waiter, continue up to bound)

type CiWaitResult =
  | { ok: true; state: "ready"; doc: PrStatusDoc; joined: boolean }
  | { ok: true; state: "already_merged"; doc: PrStatusDoc; joined: boolean }
  | { ok: false; reason: string; detail: string; joined: boolean };

async function awaitPrCi(
  ctx: PrLandCtx,
  pr: number,
  head: string,
  justPushed: boolean,
  input: PrLandInput,
): Promise<CiWaitResult> {
  const { cwd, resolved, sleep, now } = ctx;
  const started = now();
  const deadline = started + input.ciTimeoutMs;
  let joined = false;

  // Join an already-running `workit ci wait` for this PR and head instead of double-polling.
  let existing = prLandDeps.liveCiWaiter(cwd, pr, head, now());
  while (existing && now() < deadline) {
    if (!joined) {
      joined = true;
      input.onProgress?.(
        `Joining running CI wait for ${prLabel(resolved.forge.kind, pr)} at ${short(head)} (pid ${existing.pid})`,
      );
    }
    const until = Math.min(deadline, existing.deadline);
    const step = Math.min(input.intervalMs, Math.max(1, until - now()));
    if (step <= 0) break;
    await sleep(step);
    existing = prLandDeps.liveCiWaiter(cwd, pr, head, now());
  }

  const remainingForClaim = Math.max(0, deadline - now());
  const claim = prLandDeps.claimCiWaiter(cwd, pr, {
    head,
    timeoutMs: remainingForClaim,
    nowMs: now(),
  });
  let polls = 0;
  let errors = 0;
  let baseContexts: string[] | null = null;
  let lastDoc: PrStatusDoc | null = null;
  let lastReason = "checks_pending";

  try {
    for (;;) {
      const read = resolved.forge.prStatus(pr);
      polls += 1;
      const elapsedMs = now() - started;
      if (read.ok) {
        errors = 0;
        let raw: ForgePrStatus = read.data;
        if (input.allowFailing && raw.state === "open") {
          const waived = waiveChecks(raw, input.allowFailing, { perPr: true });
          if (!waived.ok)
            return { ok: false, reason: "waiver_refused", detail: waived.error, joined };
          raw = waived.data.status;
        }
        const built = buildStatusDoc(cwd, resolved, raw, {
          logLines: 0,
          behind: false,
          now: now(),
        });
        if (!built.ok) return { ok: false, reason: "forge_error", detail: built.error, joined };
        const doc = built.data;
        lastDoc = doc;
        recordPrStatus(cwd, doc, input.actor);
        if (doc.state === "merged") return { ok: true, state: "already_merged", doc, joined };
        if (doc.state === "closed")
          return {
            ok: false,
            reason: "closed",
            detail: `${prLabel(resolved.forge.kind, pr)} is closed`,
            joined,
          };

        if (raw.requiredContexts === null && baseContexts === null) {
          const base = resolved.forge.branchChecks(raw.base);
          baseContexts = base.ok ? [...new Set(base.data.checks.map((c) => c.context))] : [];
        }
        const seen = new Set(raw.checks.map((c) => c.context));
        const expectedMissing = (baseContexts ?? []).filter((c) => !seen.has(c));
        const verdict = waitVerdict(doc, { head, elapsedMs, expectedMissing });
        lastReason = verdict.reason;

        if (verdict.state === "ready") return { ok: true, state: "ready", doc, joined };
        if (verdict.state === "failed") {
          const failing = doc.checks.failing.map((c) => c.name).join(", ");
          return {
            ok: false,
            reason: "ci_failed",
            detail: `CI failed: ${failing || verdict.reason}`,
            joined,
          };
        }
        if (verdict.state === "blocked") {
          return {
            ok: false,
            reason: verdict.reason,
            detail:
              verdict.reason === "head_mismatch"
                ? `head moved to ${short(doc.head.sha)}, expected ${short(head)}`
                : `CI wait blocked: ${verdict.reason}`,
            joined,
          };
        }
        if (verdict.reason === "head_mismatch") {
          if (!justPushed || elapsedMs >= PUSH_LAG_MS)
            return {
              ok: false,
              reason: "head_mismatch",
              detail: `forge reports head ${short(doc.head.sha)}, expected ${short(head)}`,
              joined,
            };
        }
        input.onProgress?.(
          `Waiting for CI on ${prLabel(resolved.forge.kind, pr)}: ${doc.checks.pending.length ? `${doc.checks.pending.length} pending` : verdict.reason}`,
        );
      } else {
        errors += 1;
        if ((read.code !== "unavailable" && read.code !== "failed") || errors >= MAX_POLL_ERRORS)
          return { ok: false, reason: "forge_error", detail: read.error, joined };
      }

      const remaining = deadline - now();
      if (remaining <= 0) break;
      await sleep(Math.min(pollDelay(input.intervalMs, polls - 1), remaining));
    }
  } finally {
    claim.release();
  }

  const pending = lastDoc?.checks.pending ?? [];
  return {
    ok: false,
    reason: "ci_timeout",
    detail: `CI still ${lastReason.replaceAll("_", " ")} after ${Math.round(input.ciTimeoutMs / 1000)}s${pending.length ? ` (${pending.join(", ")})` : ""}`,
    joined,
  };
}

// ---------------------------------------------------------------------------
// Local-ledger verdict poll (zero forge calls while waiting for a verdict)

type LocalVerdictProbe = "ready" | "failed" | "waiting";

function probeLocalVerdict(
  cwd: string,
  resolved: ResolvedForge,
  doc: PrStatusDoc,
  head: string,
): LocalVerdictProbe {
  const ledger = verdictRows(cwd);
  if (!ledger.ok) return "waiting";
  const borrowed = borrowForgeHead(cwd, resolved, {
    branch: doc.head.branch,
    head,
    number: doc.number,
  });
  if (!borrowed.ok) return "waiting";
  try {
    const check = checkVerdictsCovered(cwd, doc.head.branch, ledger.value, {
      ci: doc.checks.state,
    });
    const gate = prLaneGate(cwd, check, {
      branch: doc.head.branch,
      base: doc.base,
      head,
      ci: doc.checks.state,
    });
    if (check.head === head && check.accepted.reasons.includes("failing_verdict")) return "failed";
    if (gate.satisfied && (gate.need === "none" || check.head === head)) return "ready";
    return "waiting";
  } finally {
    borrowed.release();
  }
}

/** Whether `pr merge` refused because the branch no longer merges into its base as it should. */
const outdated = (refusal: MergeRefusal | undefined): boolean =>
  refusal?.reason === "changelog_misplaced" ||
  (refusal?.reason === "not_ready" &&
    (refusal.next === "RESOLVE_CONFLICTS" || refusal.next === "REBASE"));

// ---------------------------------------------------------------------------
// Summary formatting

export function formatSummaryLine(
  kind: "github" | "gitlab",
  outcome: Pick<PrLandOutcome, "dryRun" | "landed" | "alreadyMerged" | "skipped" | "wouldLand">,
): string {
  const tag = (pr: number) => prLabel(kind, pr);
  const skipTag = (entry: PrLandSkipped): string => {
    if (entry.reason === "conflict" && entry.conflicts?.length)
      return `${tag(entry.pr)} (conflict: ${entry.conflicts.join(", ")})`;
    if (entry.reason === "dependency_skipped" && entry.dependency !== undefined)
      return `${tag(entry.pr)} (after ${tag(entry.dependency)})`;
    return `${tag(entry.pr)} (${entry.reason})`;
  };
  if (outcome.dryRun) {
    const would = outcome.wouldLand.length
      ? outcome.wouldLand.map((item) => tag(item.pr)).join(", ")
      : "none";
    const already = outcome.alreadyMerged.length
      ? `; already merged: ${outcome.alreadyMerged.map((item) => tag(item.pr)).join(", ")}`
      : "";
    const skip = outcome.skipped.length ? outcome.skipped.map(skipTag).join(", ") : "none";
    return `would land: ${would}${already}; would skip: ${skip}`;
  }
  const landed = outcome.landed.length
    ? outcome.landed.map((item) => tag(item.pr)).join(", ")
    : "none";
  const already = outcome.alreadyMerged.length
    ? `; already merged: ${outcome.alreadyMerged.map((item) => tag(item.pr)).join(", ")}`
    : "";
  const skipped = outcome.skipped.length ? outcome.skipped.map(skipTag).join(", ") : "none";
  return `landed: ${landed}${already}; skipped: ${skipped}`;
}

// ---------------------------------------------------------------------------
// Main entry

export async function landPullRequests(
  ctx: PrLandCtx,
  input: PrLandInput,
): Promise<ForgeResult<PrLandOutcome>> {
  const { cwd, resolved, sleep, now } = ctx;
  const kind = resolved.forge.kind;

  // Enforce the exact `pr merge` grant up front before updating any PR branch.
  if (!input.dryRun) {
    const grant = requireGrant(cwd, "merge", { target: baseTarget(resolved) });
    if (!grant.allowed) return failure("blocked", grant.error, grant.unblock);
  }

  const outcome: PrLandOutcome = {
    dryRun: input.dryRun,
    landed: [],
    alreadyMerged: [],
    skipped: [],
    wouldLand: [],
    summary: "",
  };

  const landedIds = new Set<number>();
  const skippedMap = new Map<number, PrLandSkipped>();
  const loginCache = { read: false, value: null as string | null };
  const getLogin = (): string | null => {
    if (!loginCache.read) {
      loginCache.value = forgeLogin(resolved);
      loginCache.read = true;
    }
    return loginCache.value;
  };

  const skip = (entry: PrLandSkipped): void => {
    skippedMap.set(entry.pr, entry);
    outcome.skipped.push(entry);
  };

  for (const item of input.items) {
    const label = prLabel(kind, item.pr);

    // 1. Check `--after` dependencies.
    let blockedDep: PrLandSkipped | null = null;
    for (const dep of item.after) {
      const priorSkip = skippedMap.get(dep);
      if (priorSkip) {
        blockedDep = {
          pr: item.pr,
          branch: null,
          reason: "dependency_skipped",
          detail: `skipped because ${prLabel(kind, dep)} was skipped (${priorSkip.reason})`,
          dependency: dep,
        };
        break;
      }
      if (!landedIds.has(dep)) {
        const depStatus = resolved.forge.prStatus(dep);
        if (!depStatus.ok) {
          blockedDep = {
            pr: item.pr,
            branch: null,
            reason: "dependency_unreadable",
            detail: `prerequisite ${prLabel(kind, dep)} could not be read (${depStatus.error})`,
            dependency: dep,
          };
          break;
        }
        if (depStatus.data.state !== "merged") {
          blockedDep = {
            pr: item.pr,
            branch: null,
            reason: "dependency_not_merged",
            detail: `prerequisite ${prLabel(kind, dep)} is ${depStatus.data.state}, not merged`,
            dependency: dep,
          };
          break;
        }
      }
    }
    if (blockedDep) {
      skip(blockedDep);
      continue;
    }

    // 2. Read current PR state.
    input.onProgress?.(`Checking ${label}`);
    const initialRead = resolved.forge.prStatus(item.pr);
    if (!initialRead.ok) {
      skip({
        pr: item.pr,
        branch: null,
        reason: "forge_error",
        detail: initialRead.error,
        unblock: initialRead.unblock,
      });
      continue;
    }
    const initialDocResult = buildStatusDoc(cwd, resolved, initialRead.data, {
      logLines: 0,
      behind: false,
      now: now(),
    });
    if (!initialDocResult.ok) {
      skip({
        pr: item.pr,
        branch: initialRead.data.head.branch,
        reason: "forge_error",
        detail: initialDocResult.error,
      });
      continue;
    }
    let doc = initialDocResult.data;
    const branch = doc.head.branch;

    if (doc.state === "merged") {
      outcome.alreadyMerged.push({ pr: item.pr, branch });
      landedIds.add(item.pr);
      continue;
    }
    if (doc.state === "closed") {
      skip({ pr: item.pr, branch, reason: "closed", detail: `${label} is closed` });
      continue;
    }
    if (doc.draft) {
      skip({
        pr: item.pr,
        branch,
        reason: "draft",
        detail: `${label} is a draft`,
        unblock: `workit pr ready --pr ${item.pr}`,
      });
      continue;
    }
    if (doc.inMergeQueue) {
      skip({
        pr: item.pr,
        branch,
        reason: "in_merge_queue",
        detail: `${label} is already in the merge queue`,
      });
      continue;
    }

    // Check author guard before touching or rebasing another author's branch.
    if (!input.othersPr) {
      const foreign = otherAuthor(resolved, item.pr, getLogin());
      if (foreign !== null && !foreign.ok) {
        skip({
          pr: item.pr,
          branch,
          reason: "identity_unknown",
          detail: `${foreign.error}, so ${label} cannot be shown to be yours`,
        });
        continue;
      }
      if (foreign !== null) {
        skip({
          pr: item.pr,
          branch,
          reason: "others_pr",
          detail: `${label} is by ${foreign.author}, not ${foreign.login}`,
          unblock: `only if the user asks: pass --others-pr --reason "<why>"`,
        });
        continue;
      }
    }

    if (doc.reviews.unresolvedThreads.length > 0) {
      skip({
        pr: item.pr,
        branch,
        reason: "unresolved_threads",
        detail: `${label} has ${doc.reviews.unresolvedThreads.length} unresolved review thread(s)`,
        unblock: `workit pr threads --pr ${item.pr}`,
      });
      continue;
    }
    if (doc.reviews.decision === "changes_requested") {
      skip({
        pr: item.pr,
        branch,
        reason: "changes_requested",
        detail: `${label} has requested changes`,
      });
      continue;
    }
    if (doc.reviews.decision === "review_required") {
      skip({
        pr: item.pr,
        branch,
        reason: "review_required",
        detail: `${label} requires review approval`,
      });
      continue;
    }

    // 3. Fetch latest base & PR head; check behind-base and update.
    const fetched = fetchBaseAndHead(cwd, resolved, doc);
    if (!fetched.ok) {
      skip({ pr: item.pr, branch, reason: "fetch_failed", detail: fetched.error });
      continue;
    }
    const { baseSha, headSha } = fetched.data;
    const needsUpdate = !isAncestor(cwd, baseSha, headSha) || doc.conflicts || doc.rebaseRequired;

    if (input.dryRun) {
      if (needsUpdate) {
        const conflicts = dryRunConflicts(cwd, baseSha, headSha);
        if (conflicts && conflicts.length > 0) {
          skip({
            pr: item.pr,
            branch,
            reason: "conflict",
            detail: `conflicts with ${resolved.baseRemote}/${doc.base} in ${conflicts.join(", ")}`,
            conflicts,
          });
          continue;
        }
      }
      const probe = probeLocalVerdict(cwd, resolved, doc, headSha);
      if (probe === "failed") {
        skip({
          pr: item.pr,
          branch,
          reason: "failed_verdict",
          detail: `${label} has a current independent failed verdict`,
        });
        continue;
      }
      outcome.wouldLand.push({
        pr: item.pr,
        branch,
        base: doc.base,
        needsUpdate,
        needsVerdict: probe !== "ready",
      });
      landedIds.add(item.pr);
      continue;
    }

    let currentHead = headSha;
    let updated: PrLandUpdateMode = "none";
    let joinedCiWait = false;
    let updatesAgain = 0;
    const onto = `${resolved.baseRemote}/${doc.base}`;

    /** Brings the branch onto `base`; null when that skipped the PR. */
    const update = (base: string, by: string | undefined): { pushed: boolean } | null => {
      input.onProgress?.(`Updating ${label} (${branch}) onto ${onto}`);
      const result = updateBranchOntoBase(cwd, resolved, doc, base, input);
      if (!result.ok) {
        const unblock = result.unblock ?? by;
        skip({
          pr: item.pr,
          branch,
          reason: result.reason,
          detail: result.detail,
          ...(result.conflicts ? { conflicts: result.conflicts } : {}),
          ...(unblock ? { unblock } : {}),
        });
        return null;
      }
      currentHead = result.head;
      if (result.mode !== "none") updated = result.mode;
      return { pushed: result.pushed };
    };
    /** The same once another merge made the branch conflict after its update. */
    const updateAgain = async (by?: string): Promise<{ pushed: boolean } | null> => {
      updatesAgain += 1;
      doc = { ...doc, head: { ...doc.head, sha: currentHead }, conflicts: true };
      const latest = fetchBaseAndHead(cwd, resolved, doc);
      if (!latest.ok) {
        skip({ pr: item.pr, branch, reason: "fetch_failed", detail: latest.error });
        return null;
      }
      const result = update(latest.data.baseSha, by);
      // Nothing to update: the forge has not read the last push yet.
      if (result && !result.pushed) await sleep(input.intervalMs);
      return result;
    };
    /** Waits for the CI of the head; false when the PR is done with (skipped, or merged by another). */
    const ciPassed = async (pushedNow: boolean): Promise<boolean> => {
      let justPushed = pushedNow;
      for (;;) {
        const ci = await awaitPrCi(ctx, item.pr, currentHead, justPushed, input);
        joinedCiWait ||= ci.joined;
        if (ci.ok && ci.state === "ready") {
          doc = ci.doc;
          return true;
        }
        if (ci.ok) {
          outcome.alreadyMerged.push({ pr: item.pr, branch });
          landedIds.add(item.pr);
          return false;
        }
        if (ci.reason !== "conflicts" || updatesAgain >= MAX_UPDATES_AGAIN) {
          skip({ pr: item.pr, branch, reason: ci.reason, detail: ci.detail });
          return false;
        }
        const again = await updateAgain();
        if (!again) return false;
        justPushed = again.pushed;
      }
    };

    const first = needsUpdate ? update(baseSha, undefined) : { pushed: false };
    if (!first) continue;

    // 4. Wait for CI (joining any running wait, continuing up to ciTimeoutMs).
    if (!(await ciPassed(first.pushed))) continue;

    // 5. Merge through the exact `workit pr merge` gate, waiting for verdict up to `--verdict-wait`.
    const verdictWaitStart = now();
    const verdictDeadline = verdictWaitStart + input.verdictWaitMs;
    let waitedForVerdictMs = 0;
    let mergeabilityRetries = 0;
    let settled = false;

    while (!settled) {
      const gate = mergeGateForge(resolved.forge, cwd, {
        waiver: input.allowFailing ?? null,
        actor: input.actor,
        perPr: true,
      });
      const gated = { ...resolved, forge: gate };
      const landedBase = landedBaseGuard(gated.forge, resolved, cwd);

      input.onProgress?.(`Merging ${label} at ${short(currentHead)}`);
      const merged = await mergePullRequest(
        cwd,
        { ...gated, forge: landedBase.forge },
        {
          pr: item.pr,
          method: input.method,
          deleteBranch: input.deleteBranch,
          implicitDelete: input.implicitDelete,
          actor: input.actor,
          ...(input.baseRedOk ? { baseRedOk: input.baseRedOk } : {}),
          ...(input.othersPr ? { othersPr: input.othersPr } : {}),
          ...(input.squashHeader ? { squashHeader: input.squashHeader } : {}),
          again: `workit pr merge --pr ${item.pr} --method ${input.method}`,
        },
        sleep,
      );

      if (merged.ok) {
        const localCleanup: MergeCleanup | null =
          merged.data.deletedBranch !== true
            ? null
            : await cleanupAfterMerge(cwd, merged.data.branch, merged.data.head, {
                actor: input.actor,
                trigger: "pr land",
                env: input.env ?? process.env,
                openPr: (name) => {
                  const open = gate.openPrsInto(name);
                  if (!open.ok) return `could not list the open PRs into it (${open.error})`;
                  return open.data.length
                    ? `open PR ${open.data.map((n) => `#${n}`).join(", ")} targets it`
                    : null;
                },
              });
        outcome.landed.push({
          pr: item.pr,
          branch: merged.data.branch,
          base: merged.data.base,
          head: merged.data.head,
          mergeSha: merged.data.mergeSha,
          updated,
          waitedForVerdictMs,
          joinedCiWait,
          waived: [...gate.waived],
          deletedBranch: merged.data.deletedBranch,
          localCleanup,
        });
        landedIds.add(item.pr);
        settled = true;
        break;
      }

      const refusal = "refusal" in merged ? merged.refusal : undefined;
      if (refusal?.reason === "already_merged") {
        outcome.alreadyMerged.push({ pr: item.pr, branch });
        landedIds.add(item.pr);
        settled = true;
        break;
      }

      if (updatesAgain < MAX_UPDATES_AGAIN) {
        // `pr merge` updates only the branch of its own checkout; this one may be in another worktree.
        if (refusal?.reason === "rebased_pushed" && refusal.rebased) {
          updatesAgain += 1;
          currentHead = refusal.rebased.head;
          updated = "rebased";
          if (await ciPassed(true)) continue;
          break;
        }
        if (merged.code === "blocked" && outdated(refusal)) {
          const again = await updateAgain(merged.unblock);
          if (again && (await ciPassed(again.pushed))) continue;
          break;
        }
      }

      if (
        refusal?.reason === "not_ready" &&
        refusal.blockers?.includes("mergeability_unknown") &&
        mergeabilityRetries < 3
      ) {
        mergeabilityRetries += 1;
        await sleep(input.intervalMs);
        continue;
      }

      if (
        refusal?.reason === "needs_verdict" &&
        refusal.verdict?.accepted.reasons.includes("failing_verdict")
      ) {
        skip({
          pr: item.pr,
          branch,
          reason: "failed_verdict",
          detail: merged.error,
          ...(merged.unblock ? { unblock: merged.unblock } : {}),
        });
        settled = true;
        break;
      }

      if (refusal?.reason === "needs_verdict" && now() < verdictDeadline) {
        // Poll the local ledger with zero forge calls until a valid verdict arrives or deadline passes.
        let arrived = false;
        let failedVerdict = false;
        while (now() < verdictDeadline) {
          const waitStep = Math.min(input.intervalMs, Math.max(1, verdictDeadline - now()));
          input.onProgress?.(
            `Waiting for verdict on ${label} head ${short(currentHead)} (${Math.ceil((verdictDeadline - now()) / 60_000)}m left)`,
          );
          await sleep(waitStep);
          waitedForVerdictMs = now() - verdictWaitStart;
          const probe = probeLocalVerdict(cwd, resolved, doc, currentHead);
          if (probe === "ready") {
            arrived = true;
            break;
          }
          if (probe === "failed") {
            failedVerdict = true;
            break;
          }
        }
        waitedForVerdictMs = now() - verdictWaitStart;
        if (arrived) continue;
        if (failedVerdict) {
          skip({
            pr: item.pr,
            branch,
            reason: "failed_verdict",
            detail: `${label} received a failed verdict while waiting`,
          });
          settled = true;
          break;
        }
        skip({
          pr: item.pr,
          branch,
          reason: "needs_verdict",
          detail: merged.error,
          unblock: merged.unblock,
        });
        settled = true;
        break;
      }

      skip({
        pr: item.pr,
        branch,
        reason: landedBase.refusal()?.data.reason ?? refusal?.reason ?? merged.code,
        detail: merged.error,
        ...(refusal?.conflicts?.length ? { conflicts: refusal.conflicts } : {}),
        ...(merged.unblock ? { unblock: merged.unblock } : {}),
      });
      settled = true;
    }
  }

  outcome.summary = formatSummaryLine(kind, outcome);
  return success(outcome);
}
