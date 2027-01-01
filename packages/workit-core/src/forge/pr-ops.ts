// `workit pr create` and `workit pr merge` (design §2.1 S11): forge writes with
// a SHA bound before the call and verified after it.
//
// create: the branch must already be pushed (remote tip == local head); that
// SHA is bound, an open PR/MR for the branch is reused (`created: false`),
// and success means the forge reports the bound SHA as the PR head. The
// `pr.created` ledger row is what `ledger check --pr` resolves through (S13).
//
// merge: three independent gates, all required:
//   1. the S10 status document reads READY (the readiness reducer says the
//      head's CI is ready; no conflicts, threads, review or draft blockers);
//   2. an accepted S13 verdict for that exact head (fresh or carried). Under
//      `merge: true` only, `--unverified --reason` bypasses it, and the bypass
//      is recorded (`merge.unverified`) before the merge call;
//   3. the `merge` grant (autonomy.ts `requireGrant`; S16 fills the defaults).
// A head whose CI never reported (nothing failing or running) passes gate 1
// only through `--unreported-ok --reason` with the user's yes, or the
// workspace's `unreportedChecks: allow` (#1038), once CI was awaited
// `ci wait`'s default; the override is recorded (`merge.unreported_ok`).
// The merge call carries the head the ready verdict read (GitHub `sha=`,
// GitLab `sha=`), so a head that moves after the gates refuses instead of
// merging unverified code.
// --delete-branch deletes with a lease on that same SHA.
// A squash sends the PR title as its subject (#1166): GitHub's default for a
// one-commit PR is that commit's subject, which nothing checked. With
// --subject/--body, or in a workspace with `trailers: false`, it sends the
// whole message (the PR title and the branch's commits by default, on stdin)
// with `Workit-Session:` lines dropped from each trailer block.
import { messageRefusal } from "./outgoing";
import {
  requireGrant,
  resolveAutonomy,
  type AutonomySource,
  type DefaultEndpoint,
  type GrantDecision,
  type VerificationMode,
} from "../autonomy";
import { branchKindOf, flowRoute, gitFlowOf, isProtectedTarget } from "../core/branch";
import type { ForgeChangelog } from "../core/changelog-merge";
import { forgeTarget } from "../core/remotes";
import { vcsConfig } from "../core/vcs-config";
import { unreportedChecksMode } from "../core/grant-seal";
import { workspaceTrailers } from "../core/workspaces";
import { workspaceReleaseTracks } from "../core/release-tracks";
import { deleteRemoteBranch, stripSessionTrailers } from "../git/ops";
import { randomBytes } from "node:crypto";
import {
  currentBranch,
  fetchRefs,
  GIT_TIMEOUTS,
  gitNetwork,
  hasCommit,
  remoteRefTip,
  resolveRef,
} from "../git/rev";
import {
  appendObserved,
  branchHead,
  MAX_LINE_BYTES,
  observedRowBytes,
  failedVerdictUnblock,
  tamperedUnblock,
  unboundRecovery,
  type CarryNote,
  type LedgerActor,
  type VerdictCheck,
} from "../ledger";
import { checkVerdictsCovered, type StackCover } from "../verdict-cover";
import type { SetCover } from "../core/verdict-set";
import type { LaneNeed, ReviewLane } from "../core/policy/lane";
import { laneLabel, prLaneGate } from "../core/policy/pr-lane";
import {
  baseRedNextStep,
  classifyBaseRed,
  previousBaseChecks,
  uncoveredBaseRed,
  type BaseRedCause,
} from "./merge-gate-base-red";
import {
  misplacedByForge,
  misplacedLine,
  rebaseChangelogConflict,
  type ChangelogRebased,
} from "./merge-rebase";
import {
  blockersOf,
  buildStatusDoc,
  CI_WAIT_DEFAULT_MS,
  computeBehindBase,
  mergeGateDeps,
  prReadiness,
  recordPrStatus,
  selectPr,
  titleField,
  type PrStatusDoc,
} from "./report";
import type { ResolvedForge } from "./resolve";
import { postVerdictStatus, type VerdictStatusOutcome } from "./verdict-status";
import {
  failure,
  success,
  type ForgeCheck,
  type ForgeResult,
  type MergeMethod,
  type PrRef,
} from "./types";
import { prStatusesAt, verdictRows } from "../ledger-queries";
import { askGit, gitStep, unlessStopped } from "../git/run";

export type Sleep = (ms: number) => Promise<void>;

/** Post-verification retries: the forge may take a moment to show a new head or merge. */
const VERIFY_DELAYS_MS = [1_000, 2_000, 4_000];

/**
 * The wait before each lookup of a create whose outcome is unknown (#1167).
 * After every lookup but the last, one that found nothing sends it again.
 */
const CREATE_LOOKUP_DELAYS_MS = [1_000, 2_000, 4_000];

const noun = (resolved: ResolvedForge): string =>
  resolved.forge.kind === "github" ? "pull request" : "merge request";

/** The base repository a PR or merge acts on (#549: a fork's PR to a claimed upstream is capped). */
export const baseTarget = (resolved: ResolvedForge) =>
  forgeTarget(resolved.forge.apiHost, resolved.forge.repo);

const grantBlocked = (decision: Extract<ReturnType<typeof requireGrant>, { allowed: false }>) =>
  failure("blocked", decision.error, decision.unblock);

// ---------------------------------------------------------------------------
// create

export type CreateInput = {
  base: string;
  title: string;
  body: string;
  draft: boolean;
  actor: LedgerActor;
  /** Applied after the PR is opened or found (`--label`, `--reviewer`). */
  labels?: string[];
  reviewers?: string[];
};

export type CreateOutcome = {
  number: number;
  url: string;
  branch: string;
  base: string;
  head: string;
  created: boolean;
  draft: boolean;
  recorded: { id: string } | { error: string };
  /** The review step and what the effective endpoint does after it. */
  next: string;
};

const AFTER_REVIEW: Record<DefaultEndpoint, string> = {
  commit: "stop here; review comes when the user asks",
  pr: "stop here; review comes when the user asks",
  green: "babysit it to merge-ready, never merging",
  merged: "babysit it, then land it after verification",
};

const createNext = (cwd: string): string => {
  const endpoint = resolveAutonomy(cwd).effectiveEndpoint;
  return `a non-author verifies the head (workit-review); the endpoint is ${endpoint}, so ${AFTER_REVIEW[endpoint]}`;
};

/**
 * `--fill`: the title and body from the branch's commits on top of the base
 * (fetched first). One commit gives its subject and body; several give the
 * oldest subject and every subject with its body, like `gh pr create
 * --fill-verbose`. Workit's own `Workit-Session:` trailers (ledger
 * provenance, not PR prose) are left out of each commit's trailer block.
 */
export function fillFromCommits(
  cwd: string,
  resolved: ResolvedForge,
  base: string,
): ForgeResult<{ title: string; body: string }> {
  const tracking = `refs/remotes/${resolved.baseRemote}/${base}`;
  if (!base.startsWith("-"))
    fetchRefs(cwd, resolved.baseRemote, [`+refs/heads/${base}:${tracking}`]);
  const from = resolveRef(cwd, tracking) ?? resolveRef(cwd, `refs/heads/${base}`);
  if (!from)
    return failure(
      "not_found",
      `base ${base} is not available locally`,
      `git fetch ${resolved.baseRemote} ${base}`,
    );
  const log = askGit(cwd, [
    "log",
    "--reverse",
    "--no-merges",
    "--format=%h%x1f%s%x1f%b%x1e",
    `${from}..HEAD`,
  ]);
  const commits = (log.ok ? log.stdout : "")
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [id = "", subject = "", body = ""] = entry.split("\x1f");
      return {
        ref: `commit ${id}`,
        subject: subject.trim(),
        body: stripSessionTrailers(body, { subject: false }).trim(),
      };
    });
  const refusal = messageRefusal(
    commits.map(({ ref, subject, body }) => ({ ref, text: `${subject}\n\n${body}` })),
  );
  if (refusal) return failure("blocked", refusal.error, refusal.unblock);
  if (commits.length === 0)
    return failure(
      "invalid_input",
      `no commits on top of ${base}; nothing to describe`,
      "pass --title <t>",
    );
  if (commits.length === 1) return success({ title: commits[0].subject, body: commits[0].body });
  return success({
    title: commits[0].subject,
    body: commits
      .map((commit) =>
        [`- ${commit.subject}`, ...(commit.body ? ["", indent(commit.body), ""] : [])].join("\n"),
      )
      .join("\n")
      .trim(),
  });
}

const indent = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line ? `  ${line}` : line))
    .join("\n");

/**
 * Labels and reviewers a PR write may send, checked before any forge call
 * (so `pr create --label/--reviewer` never fails after the PR is open):
 * comma-free names (GitLab joins labels with commas), GitLab reviewers are
 * usernames, and a GitHub `org/team` belongs to the repository's owner.
 */
export function checkNames(
  kind: "github" | "gitlab",
  repo: string,
  labels: readonly string[],
  reviewers: readonly string[],
): string | null {
  const bad = [...labels, ...reviewers].find(
    (value) => !value.trim() || value.includes(",") || value !== value.trim(),
  );
  if (bad !== undefined) return `invalid label or reviewer "${bad}"`;
  const owner = repo.split("/")[0]?.toLowerCase() ?? "";
  for (const reviewer of reviewers) {
    if (!reviewer.includes("/")) continue;
    if (kind === "gitlab") return `GitLab reviewers are usernames, not teams ("${reviewer}")`;
    const [org = "", team = "", ...rest] = reviewer.split("/");
    if (!team || rest.length) return `invalid team reviewer "${reviewer}" (use <org>/<team>)`;
    if (org.toLowerCase() !== owner)
      return `team ${reviewer} is not in ${owner}; GitHub only requests teams of the repository's owner`;
  }
  return null;
}

/** The pushed head of the current branch, bound before any forge write. */
export function boundSource(
  cwd: string,
  resolved: ResolvedForge,
): ForgeResult<{ branch: string; sha: string }> {
  const branch = currentBranch(cwd);
  if (!branch) return failure("invalid_input", "HEAD is detached; check out the PR branch");
  const sha = resolveRef(cwd, `refs/heads/${branch}`);
  if (!sha) return failure("not_found", `branch ${branch} has no commit`);
  const remote = remoteRefTip(cwd, resolved.remote, `refs/heads/${branch}`);
  if (!remote.ok) return failure(remote.code, remote.error);
  if (remote.sha !== sha)
    return failure(
      "blocked",
      remote.sha === null
        ? `not_pushed: ${branch} is not on ${resolved.remote}`
        : `not_pushed: ${resolved.remote}/${branch} is at ${remote.sha.slice(0, 12)}, local ${branch} is at ${sha.slice(0, 12)}`,
      "workit git push",
    );
  return success({ branch, sha });
}

async function verifiedHead(
  resolved: ResolvedForge,
  branch: string,
  sha: string,
  first: PrRef,
  sleep: Sleep,
  base: string,
): Promise<ForgeResult<PrRef>> {
  let ref = first;
  for (const delay of [0, ...VERIFY_DELAYS_MS]) {
    if (ref.headSha === sha) return success(ref);
    if (delay) await sleep(delay);
    const found = resolved.forge.findPr(branch, {
      owner: resolved.headRepo.split("/")[0] ?? null,
      projectId: resolved.headProjectId,
      sha,
      base,
    });
    if (!found.ok) return found;
    if (found.data && found.data.number === first.number) ref = found.data;
  }
  return ref.headSha === sha
    ? success(ref)
    : failure(
        "failed",
        `head_unverified: ${noun(resolved)} #${first.number} reports head ${ref.headSha?.slice(0, 12) ?? "(none)"}, not the pushed ${sha.slice(0, 12)}`,
        `workit pr status --pr ${first.number}`,
      );
}

/**
 * Open the PR once. A create the forge may have applied before it failed (a
 * 5xx, a timeout, a dropped connection) is looked up first: the PR it opened
 * is the result. Only when the forge answered and the lookup finds none is it
 * sent again; a refusal then (the PR exists after all) is looked up too.
 */
async function openOnce(
  resolved: ResolvedForge,
  request: Parameters<ResolvedForge["forge"]["createPr"]>[0],
  find: () => ForgeResult<PrRef | null>,
  sleep: Sleep,
): Promise<ForgeResult<PrRef>> {
  let made = resolved.forge.createPr(request);
  if (made.ok || !made.unsure) return made;
  let { unsure } = made;
  const rerun = `rerun the same workit pr create in a minute: it reuses an open ${noun(resolved)}, so none is opened twice`;
  for (const [index, delay] of CREATE_LOOKUP_DELAYS_MS.entries()) {
    if (unsure.remainingMs !== null && delay >= unsure.remainingMs)
      return failure(
        made.code,
        `${made.error}; no time was left to look whether it opened the ${noun(resolved)}`,
        rerun,
      );
    await sleep(delay);
    const found = find();
    if (!found.ok)
      return failure(
        made.code,
        `${made.error}; whether it opened the ${noun(resolved)} could not be read (${found.error})`,
        rerun,
      );
    if (found.data?.state === "open") return success(found.data);
    if (!unsure.resend || index === CREATE_LOOKUP_DELAYS_MS.length - 1) continue;
    made = resolved.forge.createPr(request);
    if (made.ok) return made;
    unsure = made.unsure ?? {
      resend: false,
      remainingMs: unsure.remainingMs === null ? null : unsure.remainingMs - delay,
    };
  }
  return failure(
    made.code,
    `${made.error}; a lookup found no open ${noun(resolved)} for ${request.head}`,
    made.unsure ? rerun : (made.unblock ?? rerun),
  );
}

export async function createPullRequest(
  cwd: string,
  resolved: ResolvedForge,
  input: CreateInput,
  sleep: Sleep,
): Promise<ForgeResult<CreateOutcome>> {
  const names = checkNames(
    resolved.forge.kind,
    resolved.forge.repo,
    input.labels ?? [],
    input.reviewers ?? [],
  );
  if (names) return failure("invalid_input", names);
  const grant = requireGrant(cwd, "pr", { target: baseTarget(resolved) });
  if (!grant.allowed) return grantBlocked(grant);
  const source = boundSource(cwd, resolved);
  if (!source.ok) return source;
  const { branch, sha } = source.data;
  if (branch === input.base)
    return failure(
      "invalid_input",
      `the PR source and base are both ${branch}`,
      "pass --base <branch>",
    );

  // Head AND base: a release branch with an open PR into main still gets
  // its back-merge PR into develop.
  const find = () =>
    resolved.forge.findPr(branch, {
      owner: resolved.headRepo.split("/")[0] ?? null,
      projectId: resolved.headProjectId,
      sha,
      base: input.base,
    });
  const existing = find();
  if (!existing.ok) return existing;
  let created = false;
  let ref: PrRef;
  if (existing.data && existing.data.state === "open") ref = existing.data;
  else {
    const made = await openOnce(
      resolved,
      {
        head: branch,
        headRepo: resolved.headRepo,
        headProjectId: resolved.headProjectId,
        base: input.base,
        title: input.title,
        body: input.body,
        draft: input.draft,
      },
      find,
      sleep,
    );
    if (!made.ok) return made;
    ref = made.data;
    created = true;
  }
  const verified = await verifiedHead(resolved, branch, sha, ref, sleep, input.base);
  if (!verified.ok) return verified;
  const row = appendObserved(cwd, {
    type: "pr.created",
    actor: input.actor,
    branch,
    head: sha,
    pr: ref.number,
    base: input.base,
    url: ref.url,
    forge: resolved.forge.kind,
    repo: resolved.forge.repo,
    created,
    // One that was already open may have another title than the one given now.
    ...(created ? titleField(input.title) : {}),
  });
  const labels = input.labels ?? [];
  const reviewers = input.reviewers ?? [];
  if (labels.length || reviewers.length) {
    const edited = resolved.forge.editPr(ref.number, {
      addLabels: labels,
      removeLabels: [],
      addReviewers: reviewers,
    });
    if (!edited.ok)
      return failure(
        edited.code,
        `${noun(resolved)} #${ref.number} is open (${ref.url}), but its labels or reviewers were not set: ${edited.error}`,
        `workit pr edit --pr ${ref.number}${labels.map((name) => ` --add-label ${name}`).join("")}${reviewers.map((name) => ` --add-reviewer ${name}`).join("")}`,
      );
  }
  return success({
    number: ref.number,
    url: ref.url,
    branch,
    base: input.base,
    head: sha,
    created,
    draft: input.draft,
    recorded: row.ok ? { id: String(row.value.id) } : { error: row.error },
    next: createNext(cwd),
  });
}

// ---------------------------------------------------------------------------
// merge

export type MergeInput = {
  pr: number | null;
  method: MergeMethod;
  /** `--delete-branch`: delete, refusing a protected branch before the merge. */
  deleteBranch: boolean;
  /**
   * The workspace default (`deleteBranch`, no `--keep-branch`): delete when it
   * is safe, otherwise skip with a note; never refuses the merge.
   */
  implicitDelete?: boolean;
  actor: LedgerActor;
  /**
   * Stack landing (S12): refuse unless the PR still targets this base and
   * comes from this branch, re-checked right before the merge call.
   */
  expect?: { base: string; branch: string };
  /** Merge without a verdict (`merge: true` only); the reason is recorded. */
  unverified?: { reason: string };
  /** Merge onto a base whose latest CI is red (`--base-red-ok`); the reason is recorded. */
  baseRedOk?: { reason: string };
  /** Merge a PR someone else authored (`--others-pr`); the reason is recorded. */
  othersPr?: { reason: string };
  /**
   * Merge a head whose CI never reported (`--unreported-ok`, #1038); the
   * reason is recorded. `consent` is the user's yes, asked only when the
   * override is what the merge needs, right before it is recorded.
   */
  unreportedOk?: { reason: string; consent: (pr: number) => Promise<UnreportedConsent> };
  /**
   * The user's yes for this one merge when the workspace does not grant merge
   * (#1149: OpenCode's own prompt, approvals/merge-grant-ask.ts), asked only
   * when the grant is what stops it; null keeps the grant's own refusal. The
   * yes never stands in for `merge: true`: `--unverified` stays refused.
   */
  grantConsent?: (workspace: string | null) => MergeGrantConsent | null;
  /**
   * Squash commit subject and body (`--subject`, `--body`); unset parts use the
   * defaults. Squash only: any other method with either is refused.
   */
  subject?: string;
  body?: string;
  /**
   * A GitHub squash without `subject` lands `<PR title> (#n)` (#939): the
   * refusal when that header breaks the repo's commit rules, or null.
   */
  squashHeader?: (title: string, number: number) => { error: string; unblock: string } | null;
  /**
   * The command that repeats this merge, printed after a changelog-only
   * conflict is rebased and pushed (#923); default `workit pr merge [--pr n] --method <m>`.
   */
  again?: string;
};

/** The user's yes to one merge the workspace does not grant, from the host's prompt. */
export type MergeGrantConsent =
  | { ok: true }
  | { ok: false; reason: "grant_required" | "approval_not_bound"; error: string; unblock: string };

/** A merge grant: the workspace's, or the user's yes from the host's prompt for this one call. */
type MergeGrant =
  | GrantDecision
  | { allowed: true; source: "ask"; allowUnverified: false; workspace: string | null };

/** The user's yes to `--unreported-ok`: the host's prompt or Workit's window (`ask`), or the user's own terminal. */
export type UnreportedConsent =
  | { ok: true; via: "ask" | "terminal" }
  | { ok: false; reason: "not_approved" | "approval_not_bound"; error: string; unblock: string };

export type MergeOutcome = {
  number: number;
  url: string;
  branch: string;
  base: string;
  head: string;
  method: MergeMethod;
  mergeSha: string | null;
  /**
   * `required`: the gate asked for a verdict (false under lane none or a
   * bypass); `accepted`: an accepted independent verdict covers the head;
   * `verdictId`: the verdict the merge relied on (the author's own under lane
   * self, shown as self-reviewed); `lane`/`need`: the review lane and what it
   * asked (`need` is non-author outside `verification: proportional`).
   */
  verdict: {
    required: boolean;
    accepted: boolean;
    verdictId: string | null;
    review: "verified" | "self-reviewed" | "none";
    lane: ReviewLane;
    need: LaneNeed;
    verification: VerificationMode;
    /** The stack verdict above this PR that covers it (#334), when it has none of its own. */
    cover?: StackCover | null;
    /** The set verdict (#891) that covers this PR's diff, when it has none of its own. */
    set?: SetCover | null;
    /** How a verdict on an older head carried to this one over a follow-up change (#334). */
    carry?: CarryNote | null;
  };
  /** Set when `--unverified` bypassed the verdict: the reason and its ledger row. */
  unverified: { reason: string; recorded: string } | null;
  /** Set when `--others-pr` merged another author's PR: who, and the recorded reason. */
  othersPr: { author: string; login: string; reason: string } | null;
  /**
   * Set when CI never reported on the head and the merge overrode it (#1038):
   * the required checks still missing (none: nothing registered), how long
   * CI was awaited, how it was allowed, and its `merge.unreported_ok` row.
   */
  unreported: {
    reason: string;
    via: "ask" | "terminal" | "setting";
    checks: string[];
    waitedMs: number;
    recorded: string;
  } | null;
  /** The base branch's CI at its head: a one-line note when it was not green, and the override used. */
  /**
   * `fixes`: the red base checks this PR's head passes, so it merged without
   * `--base-red-ok`; `unneeded`: the `--base-red-ok` reason given anyway.
   */
  baseCi: {
    note: string | null;
    override: { reason: string } | null;
    fixes?: string[];
    unneeded?: { reason: string };
  };
  /** `ask`: the user's yes from the host's prompt for this one merge (#1149). */
  grant: { source: AutonomySource | "ask" };
  /** `skipped`: the implicit default found a reason to keep the branch; the merge is unaffected. */
  deletedBranch: boolean | { error: string } | { skipped: string };
  recorded: { id: string } | { error: string };
  /** The `pr.merge.verified` row confirming `recorded`, or why it was not written. */
  confirmed: { id: string } | { error: string };
  /**
   * The `workit/verdict` commit status posted on `head` once the forge
   * reported the PR merged (#1133); `posted: false` carries why not. Best
   * effort: the merge stands either way. Null on a forge that posts none
   * (GitLab).
   */
  verdictStatus: VerdictStatusOutcome | null;
  /**
   * Release tracks: when the PR landed on a track's production branch, the
   * branches it must flow back into (mergeBackBranches); empty otherwise.
   * Workit reports them; it does not open the merge-back PRs itself.
   */
  mergeBack: string[];
  mergeBackTrack: string | null;
};

/**
 * The merge-back a merge into `base` owes: the track whose production branch
 * `base` is, by ownership alone (no --track, no WORKIT_RELEASE_TRACK, no
 * history); without tracks, a git-flow release/* or hotfix/* landing on the
 * production branch owes develop. Best effort: a config problem never stops
 * the pr.merged record.
 */
const mergeBackFor = (
  cwd: string,
  base: string,
  head: string,
): { track: string | null; branches: string[] } => {
  try {
    const read = workspaceReleaseTracks(cwd);
    if (!read.tracks.length) {
      const flow = gitFlowOf(cwd);
      const kind = branchKindOf(head);
      const route = flow && kind ? flowRoute(flow, kind) : null;
      return route?.mergeBack && route.target === base
        ? { track: "git-flow", branches: [route.mergeBack] }
        : { track: null, branches: [] };
    }
    const owners = read.tracks.filter((track) => track.productionBranch === base);
    if (owners.length !== 1) return { track: null, branches: [] };
    return {
      track: owners[0].name,
      branches: owners[0].mergeBackBranches.filter((branch) => branch !== base),
    };
  } catch (error) {
    unlessStopped(error);
    return { track: null, branches: [] };
  }
};

/** Why `pr merge` refused, for the envelope `data` (agents branch on `reason`). */
export type MergeRefusal = {
  reason:
    | "grant_required"
    | "unverified_refused"
    | "failed_verdict"
    | "not_ready"
    | "not_approved"
    | "approval_not_bound"
    | "needs_verdict"
    | "head_mismatch"
    | "already_merged"
    | "closed"
    | "protected_branch"
    | "others_pr"
    | "identity_unknown"
    | "base_mismatch"
    | "base_red"
    | "ledger_tampered"
    | "intent_unrecorded"
    | "head_unfetched"
    | "rebased_pushed"
    | "changelog_misplaced"
    | "changelog_unchecked"
    | "title_too_long";
  next?: string;
  blockers?: string[];
  /** A conflict state: the paths git here reports conflicting with the base. */
  conflicts?: string[];
  /** rebased_pushed: the changelog-only conflict was rebased and pushed; nothing was merged. */
  rebased?: ChangelogRebased;
  /** base_red: whether the previous base run makes it look like a flake. */
  baseRedCause?: BaseRedCause["kind"];
  verdict?: Pick<VerdictCheck, "head" | "accepted" | "authors">;
};

export type MergeResult =
  | { ok: true; data: MergeOutcome }
  | {
      ok: false;
      code: "blocked" | "failed" | "unavailable" | "not_found" | "busy" | "invalid_input";
      error: string;
      unblock?: string;
      refusal?: MergeRefusal;
      /** merge_unverified: the `pr.merged` row (verified:false) written when the forge accepted it. */
      recorded?: { id: string } | { error: string };
    };

type Borrowed = { ok: true; release: () => void } | { ok: false; error: string };

/**
 * The merge gate reads a PR branch from `refs/heads` or `refs/remotes/origin`
 * (#311). When this checkout has neither, point the tracking ref at the
 * forge's head for the gate only, fetching the commit if it is missing, and
 * remove it on release: the user never gains a ref.
 */
export function borrowForgeHead(
  cwd: string,
  resolved: ResolvedForge,
  pr: { branch: string; head: string; number: number },
): Borrowed {
  const kept: Borrowed = { ok: true, release: () => {} };
  if (branchHead(cwd, pr.branch) !== null) return kept;
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(pr.head))
    return { ok: false, error: "the forge head is not a commit id" };
  const ref = `refs/remotes/origin/${pr.branch}`;
  const gitAt = (args: string[]) => gitStep(cwd, args).ok;
  if (!gitAt(["check-ref-format", ref]))
    return { ok: false, error: `${pr.branch} is not a valid branch name` };
  // Only our ref goes: a ref the user fetched meanwhile points elsewhere or is kept.
  const release = () => void gitAt(["update-ref", "-d", ref, pr.head]);
  // Create only: an empty old value refuses a ref that appeared meanwhile, and
  // the gate then reads that ref (a head_mismatch), never one forced over it.
  const lend = (): Borrowed =>
    gitAt(["update-ref", ref, pr.head, ""])
      ? { ok: true, release }
      : resolveRef(cwd, ref) !== null
        ? kept
        : { ok: false, error: `could not point ${ref} at it` };
  if (hasCommit(cwd, pr.head)) return lend();
  const pull =
    resolved.forge.kind === "github"
      ? `refs/pull/${pr.number}/head`
      : `refs/merge-requests/${pr.number}/head`;
  // Fetched into a private ref, never onto the tracking ref; --refmap= stops
  // git's opportunistic update of refs/remotes/origin/<branch> too.
  const scratch = `refs/workit/borrow/${process.pid}-${randomBytes(6).toString("hex")}`;
  let last = "";
  try {
    for (const remote of new Set([resolved.baseRemote, "origin"]))
      for (const source of [pr.head, pull, `refs/heads/${pr.branch}`]) {
        if (remote.startsWith("-")) continue;
        const fetched = gitNetwork(
          cwd,
          [
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--quiet",
            "--refmap=",
            remote,
            `+${source}:${scratch}`,
          ],
          GIT_TIMEOUTS.network,
        );
        const at = fetched.ok ? resolveRef(cwd, scratch) : null;
        if (at === pr.head) return lend();
        if (at) gitAt(["update-ref", "-d", scratch, at]);
        if (!fetched.ok)
          last = fetched.timedOut
            ? `git fetch ${remote} timed out after ${GIT_TIMEOUTS.network} ms`
            : `git fetch ${remote} failed (unreachable, not authorized, or ref missing)`;
      }
  } finally {
    gitAt(["update-ref", "-d", scratch, pr.head]);
  }
  return { ok: false, error: last || `the remote has no commit ${pr.head.slice(0, 12)}` };
}

/** `ms` as whole minutes, for a refusal or a ledger line. */
const minutes = (ms: number): string => `${Math.floor(ms / 60_000)} min`;

/** The doc's merge blockers with `ci` as the head's CI reading (the override's). */
const blockersWith = (doc: PrStatusDoc, ci: ReturnType<typeof prReadiness>) =>
  blockersOf({
    forge: doc.forge,
    state: doc.state,
    draft: doc.draft,
    conflicts: doc.conflicts,
    rebaseRequired: doc.rebaseRequired,
    mergeable: doc.mergeable,
    mergeState: doc.mergeState,
    inMergeQueue: doc.inMergeQueue,
    reviewDecision: doc.reviews.decision,
    threads: doc.reviews.unresolvedThreads.length,
    ci,
  });

/**
 * How long CI was awaited on the PR's head (#1038): since the first
 * `pr.status` row the CLI recorded for this PR at this head (`ci wait`, `pr
 * status`), with one recorded now when there is none, so a first merge
 * starts the clock.
 */
const awaitedMs = (cwd: string, doc: PrStatusDoc, actor: LedgerActor): number => {
  recordPrStatus(cwd, doc, actor);
  const seen = prStatusesAt(cwd, doc.head.sha);
  if (!seen.ok) return 0;
  const first = seen.value.find((row) => row.pr === doc.number && row.repo === doc.repo);
  const at = first ? Date.parse(String(first.at)) : Number.NaN;
  return Number.isFinite(at) ? Math.max(0, mergeGateDeps.now() - at) : 0;
};

const refuse = (error: string, unblock: string, refusal: MergeRefusal): MergeResult => ({
  ok: false,
  code: "blocked",
  error,
  unblock,
  refusal,
});

/**
 * The command (or step) that clears a `next` blocker, for `pr status` and a
 * `pr merge` refusal; null for READY and the terminal states.
 */
export function nextHint(next: string, number: number, onto?: string): string | null {
  const pr = `--pr ${number}`;
  const rebase = `workit git rebase${onto ? ` --onto ${onto}` : ""}`;
  switch (next) {
    case "RESOLVE_CONFLICTS":
      return `${rebase}  # then: workit git push --force-with-lease; a conflict outside the changelog stops it: merge the base, resolve and commit, then workit git push`;
    case "REBASE":
      return `${rebase}  # then: workit git push --force-with-lease`;
    case "RESOLVE_THREADS":
      return `workit pr threads ${pr}; fix or answer each: workit pr reply ${pr} --thread <id> --body-file <f> [--resolve]`;
    case "FIX_CI":
      return "fix the failing checks (workit pr status shows the log tails), push, then workit ci wait";
    case "WAITING_CI":
      return "workit ci wait";
    case "ADDRESS_REVIEW":
      return `address the requested changes; answer threads with workit pr reply ${pr} --thread <id> --body-file <f>`;
    case "REVIEW":
      return `get the required review (workit pr edit ${pr} --add-reviewer <login>)`;
    case "MARK_READY":
      return `workit pr ready ${pr}`;
    case "IN_MERGE_QUEUE":
      return "the PR is already in the merge queue";
    case "MERGED":
      return "workit verify-delivery merged";
    case "CLOSED":
      return "the PR is closed; reopen it or open a new one: workit pr create --fill";
    case "NOT_MERGEABLE":
      return "workit pr status  # the forge reports it cannot merge yet";
    default:
      return null;
  }
}

/** The header a GitHub squash lands: the PR title and its number, once. */
export const squashHeaderOf = (title: string, number: number): string =>
  title.trimEnd().endsWith(`(#${number})`) ? title.trimEnd() : `${title} (#${number})`;

/**
 * The squash message workit sends, or null to leave the forge default (no
 * squash, or a PR without a title). The subject is --subject, else the PR
 * title (`checkedTitle` when the header check read it), with the `(#n)` GitHub
 * appends to its own default. The body is chosen here only with --subject/--body or
 * in a workspace with `trailers: false`: the branch's commits as GitHub lists
 * them; Workit-Session lines never survive.
 */
function squashMessageFor(
  cwd: string,
  resolved: ResolvedForge,
  input: MergeInput,
  doc: PrStatusDoc,
  checkedTitle: string | null,
): ForgeResult<{ subject: string; body?: string }> | null {
  if (input.method !== "squash") return null;
  let subject = input.subject?.trim() ?? "";
  if (!subject) {
    let title = checkedTitle;
    if (title === null) {
      const meta = resolved.forge.prMeta(doc.number);
      if (!meta.ok) return meta;
      title = meta.data.title;
    }
    if (!title.trim()) return null;
    subject = resolved.forge.kind === "github" ? squashHeaderOf(title, doc.number) : title;
  }
  if (input.subject === undefined && input.body === undefined && workspaceTrailers(cwd).enabled)
    return success({ subject });
  // An explicit body is kept byte for byte but for its trailer block.
  const body =
    input.body === undefined
      ? squashCommitList(cwd, resolved, doc.base, doc.head.sha)
      : stripSessionTrailers(input.body, { subject: false });
  return success({ subject, body });
}

/** Bounds of the generated squash body: a forge message, not an archive. */
const SQUASH_LIST_MAX_COMMITS = 100;
const SQUASH_LIST_MAX_CHARS = 60_000;

/**
 * `* subject` and body of each non-merge commit on `base..head`, oldest
 * first, from the local clone ("" when absent); each commit loses its
 * Workit-Session trailers, and past the bounds the rest is counted.
 */
function squashCommitList(
  cwd: string,
  resolved: ResolvedForge,
  base: string,
  head: string,
): string {
  const from =
    resolveRef(cwd, `refs/remotes/${resolved.baseRemote}/${base}`) ??
    resolveRef(cwd, `refs/heads/${base}`);
  if (!from) return "";
  const log = askGit(cwd, [
    "log",
    "--reverse",
    "--no-merges",
    "--format=%B%x1e",
    `${from}..${head}`,
  ]);
  if (!log.ok) return "";
  const entries = log.stdout
    .split("\x1e")
    .map((message) => stripSessionTrailers(message.replace(/^\n+/u, ""), { subject: true }))
    .filter((message) => message.trim())
    .map((message) => {
      const [subject = "", ...rest] = message.trimEnd().split("\n");
      const body = rest.join("\n").replace(/^\n+/u, "");
      return body ? `* ${subject}\n\n${body}` : `* ${subject}`;
    });
  const listed: string[] = [];
  let size = 0;
  for (const entry of entries) {
    if (listed.length >= SQUASH_LIST_MAX_COMMITS || size + entry.length > SQUASH_LIST_MAX_CHARS)
      break;
    listed.push(entry);
    size += entry.length + 2;
  }
  const more = entries.length - listed.length;
  return [...listed, ...(more ? [`… and ${more} more commit${more === 1 ? "" : "s"}`] : [])].join(
    "\n\n",
  );
}

/**
 * Why the implicit delete keeps `branch`, or null when it is safe to delete:
 * a protected, base or default-target branch, a fork's branch, a branch another
 * open PR targets (a stack child), and a PR by someone other than the
 * workspace's `vcs.account`. What cannot be read keeps the branch too.
 */
function implicitDeleteSkip(
  cwd: string,
  resolved: ResolvedForge,
  doc: PrStatusDoc,
  branch: string,
): string | null {
  const resolvedVcs = vcsConfig("resolve", cwd);
  const defaultTarget =
    resolvedVcs.ok === false ? null : String(resolvedVcs.defaultTargetBranch ?? "") || null;
  const account = resolved.expectedAccount?.trim() ?? "";
  const lower = branch.toLowerCase();
  if (isProtectedTarget(cwd, branch))
    return `${branch} is protected by the workspace branch policy`;
  if (lower === doc.base.toLowerCase()) return `${branch} is the PR base`;
  if (defaultTarget !== null && lower === defaultTarget.toLowerCase())
    return `${branch} is the default target branch`;
  if (doc.headRepo !== null) return `${branch} is a fork's branch (${doc.headRepo})`;
  const meta = resolved.forge.prMeta(doc.number);
  if (!meta.ok) return `could not read the PR author and head repository (${meta.error})`;
  if (meta.data.fork !== false) return `${branch} is not known to be in ${resolved.forge.repo}`;
  if (account && (meta.data.author ?? "").toLowerCase() !== account.toLowerCase())
    return `the PR is by ${meta.data.author ?? "an unknown author"}, not ${account} (vcs.account)`;
  const children = resolved.forge.openPrsInto(branch);
  if (!children.ok) return `could not list the open PRs into ${branch} (${children.error})`;
  if (children.data.length)
    return `open PR ${children.data.map((n) => `#${n}`).join(", ")} targets ${branch} (a stack)`;
  return null;
}

type BaseCi =
  | { ok: true; note: string | null }
  | { ok: false; failing: ForgeCheck[]; sha: string | null; requiredKnown: boolean };

/**
 * The base branch head's CI before a merge lands on it: red (a failing check)
 * refuses, pending or unreadable proceeds with a note, green or no checks
 * proceeds quietly. Only a protected target is guarded: a stack's lower
 * branch is its own PR's business.
 */
function baseCiState(cwd: string, resolved: ResolvedForge, base: string): BaseCi {
  if (!isProtectedTarget(cwd, base)) return { ok: true, note: null };
  const read = resolved.forge.branchChecks(base);
  if (!read.ok)
    return { ok: true, note: `base ${base} CI not read (${read.error}); merging anyway` };
  // Only checks branch protection requires gate; with the required set
  // unreadable, count hard failures not known to be optional.
  const { requiredKnown } = read.data;
  const failing = read.data.checks.filter(
    (check) =>
      check.state === "failing" &&
      (requiredKnown
        ? check.required === true
        : check.required !== false && check.conclusion === "failure"),
  );
  if (failing.length) return { ok: false, failing, sha: read.data.sha, requiredKnown };
  const pending = read.data.checks.filter((check) => check.state === "pending");
  return {
    ok: true,
    note: pending.length
      ? `base ${base} CI is still running (${pending.map((check) => check.name).join(", ")}); merging without waiting`
      : null,
  };
}

/**
 * Whether the PR head contains the base tip its red CI ran on (#906). Not
 * confirmed (no tip, an unfetchable commit) counts as not contained.
 */
function baseTipInHead(
  cwd: string,
  resolved: ResolvedForge,
  baseSha: string | null,
  head: string,
): { ok: true } | { ok: false; why: string | null } {
  if (!baseSha) return { ok: false, why: "the forge reported no tip for its red CI" };
  const counted = computeBehindBase(
    cwd,
    { base: resolved.baseRemote, head: resolved.remote },
    baseSha,
    head,
  );
  if (!counted.ok) return { ok: false, why: counted.error };
  if (counted.data.upToDate) return { ok: true };
  return {
    ok: false,
    why:
      counted.data.upToDate === false
        ? `${counted.data.behind ?? "some"} commit(s) behind`
        : (counted.data.error ?? null),
  };
}

/** The forge login (the account the CLI acts as), or null when it cannot be read. */
export function forgeLogin(resolved: ResolvedForge): string | null {
  const account = resolved.expectedAccount?.trim() || null;
  const identity = resolved.forge.identity(account);
  return (identity.ok ? identity.data.login : null) ?? account;
}

/**
 * The PR's author versus the forge login: null when the PR is the caller's
 * own. `pr merge` and `stack land`'s pre-flight share it; a caller checking
 * many PRs passes the login it read once.
 */
export function otherAuthor(
  resolved: ResolvedForge,
  number: number,
  knownLogin?: string | null,
): { ok: true; author: string; login: string } | { ok: false; error: string } | null {
  const login = knownLogin === undefined ? forgeLogin(resolved) : knownLogin;
  if (!login) return { ok: false, error: "the forge login could not be read" };
  const meta = resolved.forge.prMeta(number);
  if (!meta.ok) return { ok: false, error: `the PR author could not be read (${meta.error})` };
  if (!meta.data.author) return { ok: false, error: "the forge did not name the PR author" };
  return meta.data.author.toLowerCase() === login.toLowerCase()
    ? null
    : { ok: true, author: meta.data.author, login };
}

export async function mergePullRequest(
  cwd: string,
  resolved: ResolvedForge,
  input: MergeInput,
  sleep: Sleep,
): Promise<MergeResult> {
  // Only a squash takes a message from workit: a merge commit or a rebase
  // gets the forge's own, so a subject or body there would be dropped silently.
  if (input.method !== "squash" && (input.subject !== undefined || input.body !== undefined))
    return failure(
      "invalid_input",
      `--subject and --body set a squash commit message; a ${input.method} merge takes the forge's own message`,
      "merge with --method squash, or drop --subject/--body",
    );
  let grant: MergeGrant = requireGrant(cwd, "merge", { target: baseTarget(resolved) });
  if (!grant.allowed) {
    const consent =
      grant.reason === "grant_required" ? (input.grantConsent?.(grant.workspace) ?? null) : null;
    if (!consent) return refuse(grant.error, grant.unblock, { reason: "grant_required" });
    if (!consent.ok) return refuse(consent.error, consent.unblock, { reason: consent.reason });
    grant = { allowed: true, source: "ask", allowUnverified: false, workspace: grant.workspace };
  }
  const bypass = input.unverified ?? null;
  if (bypass && !bypass.reason.trim())
    return failure("invalid_input", "--unverified needs --reason <why the user asked for it>");
  if (bypass && !grant.allowUnverified)
    return refuse(
      `unverified_refused: workspace ${grant.workspace ? `"${grant.workspace}"` : "(none)"} grants merge: "verified", which never merges without an accepted independent verdict`,
      "a non-author session verifies the head (workit-review), then merge without --unverified",
      { reason: "unverified_refused" },
    );

  const baseRed = input.baseRedOk ?? null;
  if (baseRed && !baseRed.reason.trim())
    return failure(
      "invalid_input",
      "--base-red-ok needs --reason <why merging onto a red base is fine>",
    );
  if (input.unreportedOk && !input.unreportedOk.reason.trim())
    return failure(
      "invalid_input",
      "--unreported-ok needs --reason <why CI that never reported may be merged past>",
    );

  const number = selectPr(cwd, resolved, { pr: input.pr });
  if (!number.ok) return number;
  const status = resolved.forge.prStatus(number.data);
  if (!status.ok) return status;
  const built = buildStatusDoc(cwd, resolved, status.data, { logLines: 0, behind: false });
  if (!built.ok) return built;
  const doc: PrStatusDoc = built.data;
  const label = `${resolved.forge.kind === "github" ? "PR #" : "MR !"}${doc.number}`;
  if (doc.state === "merged")
    return refuse(
      `already_merged: ${label} is already merged`,
      `workit verify-delivery merged --pr ${doc.number}`,
      {
        reason: "already_merged",
      },
    );
  if (doc.state === "closed")
    return refuse(`closed: ${label} is closed`, "reopen it on the forge first", {
      reason: "closed",
    });
  let checkedTitle: string | null = null;
  if (
    input.squashHeader &&
    input.method === "squash" &&
    input.subject === undefined &&
    resolved.forge.kind === "github"
  ) {
    const meta = resolved.forge.prMeta(doc.number);
    if (!meta.ok) return meta;
    checkedTitle = meta.data.title;
    const long = input.squashHeader(checkedTitle, doc.number);
    if (long) return refuse(long.error, long.unblock, { reason: "title_too_long" });
  }
  /** Rebase the branch with the changelog driver and push it; never merges. */
  const settleChangelog = (
    why: string,
    refusal: MergeRefusal,
    misplaced?: readonly ForgeChangelog[],
  ): MergeResult => {
    const foreign = otherAuthor(resolved, doc.number);
    const settled = rebaseChangelogConflict(cwd, resolved, {
      doc,
      label,
      again,
      ciWait: `workit ci wait${input.pr ? ` --pr ${doc.number}` : ""}`,
      actor: input.actor,
      ...(misplaced ? { misplaced } : {}),
      notYours:
        foreign === null
          ? null
          : foreign.ok
            ? `${label} is by ${foreign.author}, not ${foreign.login} (the forge login)`
            : `${foreign.error}, so ${label} cannot be shown to be yours`,
    });
    if (settled.ok)
      return refuse(settled.message, settled.unblock, {
        reason: "rebased_pushed",
        rebased: settled.data,
      });
    const conflicts = settled.conflicts ? { conflicts: settled.conflicts } : {};
    if (settled.code === "failed")
      return {
        ok: false,
        code: "failed",
        error: `${why}; ${settled.why}`,
        unblock: settled.unblock,
        refusal: { ...refusal, ...conflicts },
      };
    return refuse(`${why}; ${settled.why}`, settled.unblock, { ...refusal, ...conflicts });
  };
  const again =
    input.again ??
    `workit pr merge${input.pr ? ` --pr ${doc.number}` : ""} --method ${input.method}`;
  // READY implies a ready reading (the blockers came from the same reducer);
  // the second test narrows `ready` to the head the merge call sends.
  let ready = prReadiness(doc);
  // CI that never reported on the head (#1038): nothing failed or runs, yet
  // nothing passed. Only the override reads it ready, and only once CI was
  // awaited as long as `workit ci wait` waits by default.
  const lifted = ready.state === "ready" ? null : prReadiness(doc, { unreported: "allow" });
  const unreportable = lifted?.state === "ready" ? lifted : null;
  const setting = unreportable ? unreportedChecksMode(cwd) : "ask";
  let unreportedWait: { checks: string[]; waitedMs: number } | null = null;
  if (
    unreportable &&
    (input.unreportedOk || setting === "allow") &&
    !blockersWith(doc, unreportable).length
  ) {
    const waitedMs = awaitedMs(cwd, doc, input.actor);
    if (waitedMs < CI_WAIT_DEFAULT_MS) {
      const left = Math.ceil((CI_WAIT_DEFAULT_MS - waitedMs) / 60_000);
      return refuse(
        `not_ready: CI never reported on ${label}'s head ${doc.head.sha.slice(0, 12)}, but it was awaited only ${minutes(waitedMs)} of ${minutes(CI_WAIT_DEFAULT_MS)}; the override waits ${left} min more, in case CI is only slow`,
        `workit ci wait${input.pr ? ` --pr ${doc.number}` : ""} --timeout ${left + 1}m  # then workit pr merge again`,
        { reason: "not_ready", next: doc.next, blockers: doc.blockers },
      );
    }
    ready = unreportable;
    unreportedWait = { checks: doc.checks.missingRequired ?? [], waitedMs };
  }
  if ((doc.next !== "READY" && !unreportedWait) || ready.state !== "ready") {
    const notReady = `not_ready: ${label} is ${doc.next} (${doc.blockers.join(", ") || doc.next.toLowerCase()})`;
    const refusal: MergeRefusal = { reason: "not_ready", next: doc.next, blockers: doc.blockers };
    // A stack land (`expect`) syncs its own branches; only a plain merge rebases.
    if ((doc.next === "RESOLVE_CONFLICTS" || doc.next === "REBASE") && !input.expect)
      return settleChangelog(notReady, refusal);
    const hint =
      nextHint(doc.next, doc.number, `${resolved.baseRemote}/${doc.base}`) ?? "workit pr status";
    return refuse(
      notReady,
      doc.next === "WAITING_CI" && unreportable && setting !== "allow" && !input.unreportedOk
        ? `${hint}; only if CI never reports on this head: workit pr merge${input.pr ? ` --pr ${doc.number}` : ""} --unreported-ok --reason "<why>" (the host asks the user; a failing or running check is never overridden)`
        : hint,
      refusal,
    );
  }

  if (input.expect && (doc.base !== input.expect.base || doc.head.branch !== input.expect.branch))
    return refuse(
      `base_mismatch: ${label} is ${doc.head.branch} -> ${doc.base}, expected ${input.expect.branch} -> ${input.expect.base}`,
      "workit stack sync  # retarget it, then land again",
      { reason: "base_mismatch" },
    );
  const branch = doc.head.branch;
  const head = ready.head;
  // --delete-branch never deletes a protected branch, the base, or the
  // default target (a develop -> main release PR must keep develop). Refused
  // before merging, so the caller decides without a half-done delivery.
  if (input.deleteBranch) {
    const resolvedVcs = vcsConfig("resolve", cwd);
    const defaultTarget =
      resolvedVcs.ok === false ? null : String(resolvedVcs.defaultTargetBranch ?? "") || null;
    const lower = branch.toLowerCase();
    const reason = isProtectedTarget(cwd, branch)
      ? "is protected by the workspace branch policy"
      : lower === doc.base.toLowerCase()
        ? "is the PR base"
        : defaultTarget !== null && lower === defaultTarget.toLowerCase()
          ? "is the default target branch"
          : null;
    if (reason)
      return refuse(
        `protected_branch: --delete-branch would delete ${branch}, which ${reason}; workit never deletes it`,
        `workit pr merge${input.pr ? ` --pr ${doc.number}` : ""} --method ${input.method}  # without --delete-branch`,
        { reason: "protected_branch" },
      );
  }
  const othersBypass = input.othersPr ?? null;
  if (othersBypass && !othersBypass.reason.trim())
    return failure(
      "invalid_input",
      "--others-pr needs --reason <why the user asked you to merge a PR someone else authored>",
    );
  const prFlag = input.pr ? ` --pr ${doc.number}` : "";
  const foreign = otherAuthor(resolved, doc.number);
  let othersPr: { author: string; login: string; reason: string } | null = null;
  if (foreign !== null && !foreign.ok)
    return refuse(
      `identity_unknown: ${foreign.error}, so ${label} cannot be shown to be yours`,
      `fix: gh auth status / gh auth login (or glab auth login), then retry workit pr merge${prFlag}`,
      { reason: "identity_unknown" },
    );
  if (foreign !== null) {
    if (!othersBypass)
      return refuse(
        `others_pr: ${label} is by ${foreign.author}, not ${foreign.login} (the forge login); workit never merges another author's PR on its own`,
        `only if the user asks you to merge it: workit pr merge${prFlag} --others-pr --reason "<why>"`,
        { reason: "others_pr" },
      );
    othersPr = {
      author: foreign.author,
      login: foreign.login,
      reason: othersBypass.reason.trim(),
    };
  }
  const ledger = verdictRows(cwd);
  if (!ledger.ok) return ledger;
  const borrowed = borrowForgeHead(cwd, resolved, { branch, head, number: doc.number });
  if (!borrowed.ok)
    return refuse(
      `head_unfetched: ${branch} is not in this checkout and ${label}'s head ${head.slice(0, 12)} could not be fetched (${borrowed.error})`,
      `git fetch origin ${branch}  # then workit pr merge${prFlag} again`,
      { reason: "head_unfetched" },
    );
  let check: ReturnType<typeof checkVerdictsCovered>;
  let gate: ReturnType<typeof prLaneGate>;
  try {
    // The forge merges the changelog without the driver, and can put a new entry
    // under a version a roll made without any conflict (#1398).
    const misplaced = misplacedByForge(cwd, resolved, {
      base: doc.base,
      baseSha: status.data.baseSha,
      head,
    });
    if (!misplaced.ok)
      return refuse(
        `changelog_unchecked: ${misplaced.why}`,
        `${misplaced.unblock}  # then: ${again}`,
        { reason: "changelog_unchecked" },
      );
    if (misplaced.files.length) {
      const why = `changelog_misplaced: ${misplacedLine(misplaced.files, doc.base)}`;
      const refusal: MergeRefusal = { reason: "changelog_misplaced" };
      // A stack land syncs its own branches, as with a conflict.
      if (input.expect)
        return refuse(
          why,
          `workit git rebase --onto ${resolved.baseRemote}/${doc.base}  # on ${doc.head.branch}, then: workit git push --force-with-lease, workit stack sync, and land again`,
          refusal,
        );
      return settleChangelog(why, refusal, misplaced.files);
    }
    // A lower PR of a stack may be covered by the verdict at its top (#334).
    check = checkVerdictsCovered(cwd, branch, ledger.value, { ci: doc.checks.state });
    gate = prLaneGate(cwd, check, { branch, base: doc.base, head, ci: doc.checks.state });
  } finally {
    borrowed.release();
  }
  const summary = {
    head: check.head,
    accepted: check.accepted,
    authors: check.authors,
    lane: gate.lane.lane,
    need: gate.need,
  };
  // Lane none needs no verdict, so no verdict head either.
  const covered = gate.satisfied && (gate.need === "none" || check.head === head);
  let verdict: MergeOutcome["verdict"] = {
    required: gate.need !== "none",
    accepted: check.head === head && check.accepted.accepted,
    verdictId: covered ? gate.verdictId : null,
    review: covered ? gate.review : "none",
    lane: gate.lane.lane,
    need: gate.need,
    verification: gate.verification,
    ...(covered && gate.review === "verified"
      ? {
          cover: check.cover,
          set: check.set,
          carry: check.cover || check.set ? null : check.carry,
        }
      : {}),
  };
  let unverified: MergeOutcome["unverified"] = null;
  // The bypass covers a missing verdict, never a rejection.
  if (!covered && bypass && check.accepted.reasons.includes("failing_verdict"))
    return refuse(
      `failed_verdict: ${label} has a current independent failed verdict${typeof check.accepted.verdict?.id === "string" ? ` (${check.accepted.verdict.id})` : ""}; --unverified never merges over a rejection`,
      failedVerdictUnblock(
        typeof check.accepted.verdict?.id === "string" ? check.accepted.verdict.id : null,
        cwd,
      ),
      { reason: "failed_verdict", verdict: summary },
    );
  if (!covered && bypass) {
    // Recorded before the merge call: a bypass that cannot be audited never merges.
    const reason = bypass.reason.trim();
    const recorded = appendObserved(cwd, {
      type: "merge.unverified",
      actor: input.actor,
      branch,
      head,
      pr: doc.number,
      base: doc.base,
      reason,
      grant: grant.source,
    });
    if (!recorded.ok)
      return failure(
        "failed",
        `unverified_unrecorded: the --unverified bypass could not be recorded (${recorded.error}); nothing was merged`,
      );
    verdict = { ...verdict, required: false, accepted: false, verdictId: null, review: "none" };
    unverified = { reason, recorded: String(recorded.value.id) };
  } else if (!covered && check.head !== head) {
    // No local branch: the check read a tracking ref, which a fetch moves.
    const tracked = check.head !== null && resolveRef(cwd, `refs/heads/${branch}`) === null;
    const protectedBranch = isProtectedTarget(cwd, branch);
    return refuse(
      `head_mismatch: the verdict check reads ${tracked ? `origin/${branch} (no local branch)` : branch} at ${check.head?.slice(0, 12) ?? "(missing)"} but ${label} is at ${head.slice(0, 12)}`,
      protectedBranch
        ? `do not merge a fork PR into local ${branch} (a protected branch); check out ${label} detached or on a topic branch instead of updating local ${branch}`
        : tracked
          ? `git fetch origin ${branch}  # then workit pr merge${prFlag} again`
          : `git fetch && git switch ${branch} && git merge --ff-only @{u}  # then re-verify that head`,
      { reason: "head_mismatch", verdict: summary },
    );
  } else if (!covered && check.accepted.reasons.includes("ledger_tampered"))
    return refuse(
      `ledger_tampered: a ledger row was edited, removed or moved, so no verdict for ${label} is accepted until it is repaired`,
      tamperedUnblock(cwd),
      { reason: "ledger_tampered", verdict: summary },
    );
  else if (!covered) {
    const bypassHint = grant.allowUnverified
      ? `; or, only if the user asks to merge unverified: workit pr merge --unverified --reason "<why>"`
      : "";
    const lane = gate.verification === "proportional" ? `, ${laneLabel(gate)}` : "";
    return refuse(
      gate.need === "self"
        ? `NEEDS_VERDICT: ${label} has no verdict for ${head.slice(0, 12)}${lane}: the author's own --self verdict is enough (${check.accepted.reasons.join(", ")})`
        : `NEEDS_VERDICT: ${label} has no accepted independent verdict for ${head.slice(0, 12)}${lane} (${check.accepted.reasons.join(", ")})`,
      gate.need === "self"
        ? `after an observed passing \`workit check test\`, the author runs: workit ledger verdict tests-verified --self --how "<what you ran>" --branch ${branch} (or a verifier records one)${bypassHint}`
        : check.accepted.reasons.includes("unbound_session")
          ? `${unboundRecovery(check.accepted.verdict?.actor.session ?? check.current.verdict?.actor.session ?? null, branch)}${bypassHint}`
          : `an independent session verifies the head and runs: workit ledger verdict verified --head <commit judged> --how "<what was exercised>" --branch ${branch}${bypassHint}`,
      { reason: "needs_verdict", verdict: summary },
    );
  }

  const baseCi = baseCiState(cwd, resolved, doc.base);
  let baseRedOverride: { reason: string } | null = null;
  let baseRedFixed: string[] | null = null;
  // A head that passes every red base check is the fix, so it merges without
  // the bypass; only the checks it does not cover gate (#906). Its green
  // proves that only when the head contains the base tip the red CI ran on:
  // a head behind it never ran those checks on the red code.
  const byName = baseCi.ok ? [] : uncoveredBaseRed(baseCi.failing, status.data.checks);
  const contains =
    baseCi.ok || byName.length === baseCi.failing.length
      ? null
      : baseTipInHead(cwd, resolved, baseCi.sha, head);
  const uncovered = baseCi.ok ? [] : contains?.ok === false ? baseCi.failing : byName;
  if (!baseCi.ok && !uncovered.length) baseRedFixed = baseCi.failing.map((failed) => failed.name);
  else if (!baseCi.ok) {
    const names = baseCi.failing.map((failed) => failed.name).join(", ");
    const url = uncovered.find((failed) => failed.url)?.url ?? null;
    const passed = baseCi.failing.filter((failed) => !byName.includes(failed));
    const stale = contains?.ok === false;
    const coverage = stale
      ? `; ${label} is not up to date with ${doc.base} (${baseCi.sha?.slice(0, 12) ?? "its head"}); rebase so its CI runs on the red base${contains.why ? ` (${contains.why})` : ""}`
      : passed.length
        ? `; ${label}'s head passes ${passed.map((failed) => failed.name).join(", ")} but not ${uncovered.map((failed) => failed.name).join(", ")}`
        : `; ${label}'s head does not pass ${uncovered.map((failed) => failed.name).join(", ")}`;
    if (!baseRed) {
      const cause = classifyBaseRed(uncovered, previousBaseChecks(resolved, doc.base));
      const next = baseRedNextStep(
        doc.base,
        cause,
        `workit pr merge${input.pr ? ` --pr ${doc.number}` : ""} --base-red-ok --reason "<why>"`,
      );
      return refuse(
        `base_red: ${doc.base} at ${baseCi.sha?.slice(0, 12) ?? "its head"} has failing CI (${names}${baseCi.requiredKnown ? "" : "; the required checks could not be read, so every failed check counts"})${url ? `: ${url}` : ""}; merging ${label} onto it would land on a red base${coverage}; ${next.detail}`,
        stale
          ? `workit git rebase  # then: workit git push --force-with-lease, workit ci wait, and workit pr merge${input.pr ? ` --pr ${doc.number}` : ""} again`
          : next.unblock,
        {
          reason: "base_red",
          blockers: uncovered.map((failed) => failed.name),
          baseRedCause: cause.kind,
        },
      );
    }
    baseRedOverride = baseRed;
  }

  const squashMessage = squashMessageFor(cwd, resolved, input, doc, checkedTitle);
  if (squashMessage && !squashMessage.ok) return squashMessage;
  let unreported: MergeOutcome["unreported"] = null;
  if (unreportedWait) {
    // The user's yes is used here, once nothing else refuses; a setting needs none.
    const consent =
      setting === "allow" ? null : ((await input.unreportedOk?.consent(doc.number)) ?? null);
    if (consent && !consent.ok)
      return refuse(consent.error, consent.unblock, { reason: consent.reason });
    const via = consent?.via ?? "setting";
    const reason = input.unreportedOk?.reason.trim() || "workspace unreportedChecks: allow";
    const { checks, waitedMs } = unreportedWait;
    // Recorded before the merge call: an override that cannot be audited never merges.
    const row = appendObserved(cwd, {
      type: "merge.unreported_ok",
      actor: input.actor,
      branch,
      head,
      pr: doc.number,
      base: doc.base,
      checks,
      waitedMs,
      ciReason: doc.checks.ciReason,
      reason,
      via,
      what: `#${doc.number} merged although CI never reported on ${head.slice(0, 12)}${checks.length ? ` (missing ${checks.join(", ")})` : ""}, awaited ${minutes(waitedMs)} (${via}; reason: ${reason})`,
    });
    if (!row.ok)
      return failure(
        "failed",
        `unreported_unrecorded: the --unreported-ok override could not be recorded (${row.error}); nothing was merged`,
      );
    unreported = { reason, via, checks, waitedMs, recorded: String(row.value.id) };
  }
  // Re-read verdicts right before pr.merge.intent: a failed verdict or a void
  // recorded during network fetches or interactive consent wait must block the
  // merge (even when --unverified was set, a failing verdict always blocks).
  const freshLedger = verdictRows(cwd);
  if (!freshLedger.ok) return freshLedger;
  const reborrowed = borrowForgeHead(cwd, resolved, { branch, head, number: doc.number });
  if (!reborrowed.ok)
    return refuse(
      `head_unfetched: ${branch} is not in this checkout and ${label}'s head ${head.slice(0, 12)} could not be fetched (${reborrowed.error})`,
      `git fetch origin ${branch}  # then workit pr merge${prFlag} again`,
      { reason: "head_unfetched" },
    );
  let freshCheck: ReturnType<typeof checkVerdictsCovered>;
  let freshGate: ReturnType<typeof prLaneGate>;
  try {
    freshCheck = checkVerdictsCovered(cwd, branch, freshLedger.value, { ci: doc.checks.state });
    freshGate = prLaneGate(cwd, freshCheck, { branch, base: doc.base, head, ci: doc.checks.state });
  } finally {
    reborrowed.release();
  }
  const freshSummary = {
    head: freshCheck.head,
    accepted: freshCheck.accepted,
    authors: freshCheck.authors,
    lane: freshGate.lane.lane,
    need: freshGate.need,
  };
  const freshCovered =
    freshGate.satisfied && (freshGate.need === "none" || freshCheck.head === head);
  if (!freshCovered && freshCheck.accepted.reasons.includes("failing_verdict"))
    return refuse(
      `failed_verdict: ${label} has a current independent failed verdict${typeof freshCheck.accepted.verdict?.id === "string" ? ` (${freshCheck.accepted.verdict.id})` : ""}; --unverified never merges over a rejection`,
      failedVerdictUnblock(
        typeof freshCheck.accepted.verdict?.id === "string" ? freshCheck.accepted.verdict.id : null,
        cwd,
      ),
      { reason: "failed_verdict", verdict: freshSummary },
    );
  if (!freshCovered && freshCheck.accepted.reasons.includes("ledger_tampered"))
    return refuse(
      `ledger_tampered: a ledger row was edited, removed or moved, so no verdict for ${label} is accepted until it is repaired`,
      tamperedUnblock(cwd),
      { reason: "ledger_tampered", verdict: freshSummary },
    );
  if (!freshCovered && !bypass) {
    if (freshCheck.head !== head) {
      const tracked = freshCheck.head !== null && resolveRef(cwd, `refs/heads/${branch}`) === null;
      const protectedBranch = isProtectedTarget(cwd, branch);
      return refuse(
        `head_mismatch: the verdict check reads ${tracked ? `origin/${branch} (no local branch)` : branch} at ${freshCheck.head?.slice(0, 12) ?? "(missing)"} but ${label} is at ${head.slice(0, 12)}`,
        protectedBranch
          ? `do not merge a fork PR into local ${branch} (a protected branch); check out ${label} detached or on a topic branch instead of updating local ${branch}`
          : tracked
            ? `git fetch origin ${branch}  # then workit pr merge${prFlag} again`
            : `git fetch && git switch ${branch} && git merge --ff-only @{u}  # then re-verify that head`,
        { reason: "head_mismatch", verdict: freshSummary },
      );
    }
    const bypassHint = grant.allowUnverified
      ? `; or, only if the user asks to merge unverified: workit pr merge --unverified --reason "<why>"`
      : "";
    const lane = freshGate.verification === "proportional" ? `, ${laneLabel(freshGate)}` : "";
    return refuse(
      freshGate.need === "self"
        ? `NEEDS_VERDICT: ${label} has no verdict for ${head.slice(0, 12)}${lane}: the author's own --self verdict is enough (${freshCheck.accepted.reasons.join(", ")})`
        : `NEEDS_VERDICT: ${label} has no accepted independent verdict for ${head.slice(0, 12)}${lane} (${freshCheck.accepted.reasons.join(", ")})`,
      freshGate.need === "self"
        ? `after an observed passing \`workit check test\`, the author runs: workit ledger verdict tests-verified --self --how "<what you ran>" --branch ${branch} (or a verifier records one)${bypassHint}`
        : freshCheck.accepted.reasons.includes("unbound_session")
          ? `${unboundRecovery(freshCheck.accepted.verdict?.actor.session ?? freshCheck.current.verdict?.actor.session ?? null, branch)}${bypassHint}`
          : `an independent session verifies the head and runs: workit ledger verdict verified --head <commit judged> --how "<what was exercised>" --branch ${branch}${bypassHint}`,
      { reason: "needs_verdict", verdict: freshSummary },
    );
  } else if (!freshCovered && bypass && !unverified) {
    // Recorded before pr.merge.intent: a verdict voided after the initial check
    // turns a covered merge into an unverified bypass that must be audited.
    const reason = bypass.reason.trim();
    const recorded = appendObserved(cwd, {
      type: "merge.unverified",
      actor: input.actor,
      branch,
      head,
      pr: doc.number,
      base: doc.base,
      reason,
      grant: grant.source,
    });
    if (!recorded.ok)
      return failure(
        "failed",
        `unverified_unrecorded: the --unverified bypass could not be recorded (${recorded.error}); nothing was merged`,
      );
    verdict = { ...verdict, required: false, accepted: false, verdictId: null, review: "none" };
    unverified = { reason, recorded: String(recorded.value.id) };
  }
  if (freshCovered && !unverified) {
    verdict = {
      required: freshGate.need !== "none",
      accepted: freshCheck.head === head && freshCheck.accepted.accepted,
      verdictId: freshGate.verdictId,
      review: freshGate.review,
      lane: freshGate.lane.lane,
      need: freshGate.need,
      verification: freshGate.verification,
      ...(freshGate.review === "verified"
        ? {
            cover: freshCheck.cover,
            set: freshCheck.set,
            carry: freshCheck.cover || freshCheck.set ? null : freshCheck.carry,
          }
        : {}),
    };
  }
  // The intent goes in before the forge write: a merge call that errors after
  // the forge did merge still leaves a record `pr status` reads. A merge that
  // cannot be recorded never starts.
  const intent = appendObserved(cwd, {
    type: "pr.merge.intent",
    actor: input.actor,
    branch,
    head,
    pr: doc.number,
    base: doc.base,
    method: input.method,
    verdictId: verdict.verdictId,
    review: verdict.review,
    lane: verdict.lane,
    ...(unverified ? { unverified: unverified.recorded } : {}),
    ...(baseRedOverride ? { baseRedOk: baseRedOverride.reason } : {}),
    ...(baseRedFixed ? { baseRedFixed } : {}),
    ...(baseRedFixed && baseRed ? { baseRedOkUnneeded: baseRed.reason } : {}),
    ...(othersPr ? { othersPr } : {}),
    ...(unreported ? { unreportedOk: unreported.recorded } : {}),
    grant: grant.source,
  });
  if (!intent.ok)
    return refuse(
      `intent_unrecorded: the merge intent for ${label} could not be recorded (${intent.error}); nothing was merged`,
      "fix the ledger (workit ledger check), then merge again",
      { reason: "intent_unrecorded" },
    );
  const intentId = String(intent.value.id);
  const merged = resolved.forge.merge(doc.number, {
    ready,
    method: input.method,
    ...(squashMessage ? { squashMessage: squashMessage.data } : {}),
  });
  if (!merged.ok)
    return {
      ...merged,
      error: `${merged.error} (merge intent ${intentId} is recorded: if the forge merged anyway, workit pr status reads it)`,
    };
  // Recorded as soon as the forge accepts it (N3): a failed read below must
  // not leave a merge that `pr status`, the stop hook and `verify-delivery
  // merged` cannot see. The post-verify then confirms it in its own row.
  const landed = {
    type: "pr.merged",
    actor: input.actor,
    branch,
    head,
    pr: doc.number,
    base: doc.base,
    mergeSha: merged.data.mergeSha,
    method: input.method,
    verdictId: verdict.verdictId,
    review: verdict.review,
    lane: verdict.lane,
    ...(unverified ? { unverified: unverified.recorded } : {}),
    ...(baseRedOverride ? { baseRedOk: baseRedOverride.reason } : {}),
    ...(baseRedFixed ? { baseRedFixed } : {}),
    ...(baseRedFixed && baseRed ? { baseRedOkUnneeded: baseRed.reason } : {}),
    ...(othersPr ? { othersPr } : {}),
    ...(unreported ? { unreportedOk: unreported.recorded } : {}),
    grant: grant.source,
    intent: intentId,
    verified: false,
  };
  // A long title never costs the merge its row.
  const titled = { ...landed, ...titleField(doc.title) };
  const row = appendObserved(cwd, observedRowBytes(titled) > MAX_LINE_BYTES ? landed : titled);
  const recorded = row.ok ? { id: String(row.value.id) } : { error: row.error };
  // Post-verify: the forge must report the PR merged.
  let state = "open";
  for (const delay of [0, ...VERIFY_DELAYS_MS]) {
    if (delay) await sleep(delay);
    const after = resolved.forge.prStatus(doc.number);
    if (after.ok) state = after.data.state;
    if (state === "merged") break;
  }
  if (state !== "merged")
    return {
      ok: false,
      code: "failed",
      error: `merge_unverified: the forge accepted the merge of ${label} but still reports it ${state}${state === "open" ? ", so it is not merged yet (a merge queue or auto-merge may hold it)" : ""}${"id" in recorded ? `; recorded as pr.merged ${recorded.id} (verified: false)` : `; the pr.merged row could not be written (${recorded.error})`}`,
      unblock: `workit verify-delivery merged --pr ${doc.number}`,
      recorded,
    };
  const confirmation =
    "id" in recorded
      ? appendObserved(cwd, {
          type: "pr.merge.verified",
          actor: input.actor,
          branch,
          head,
          pr: doc.number,
          base: doc.base,
          merged: recorded.id,
          mergeSha: merged.data.mergeSha,
        })
      : null;
  const confirmed: MergeOutcome["confirmed"] =
    confirmation === null
      ? { error: "no pr.merged row to confirm" }
      : confirmation.ok
        ? { id: String(confirmation.value.id) }
        : { error: confirmation.error };
  const verdictStatus = postVerdictStatus(resolved.forge, {
    verdict:
      verdict.review === "verified"
        ? check.accepted.verdict
        : verdict.review === "self-reviewed"
          ? check.selfVerdict
          : null,
    lane: verdict.lane,
    head,
    unverified: unverified !== null,
    unreportedOk: unreported !== null,
  });

  let deletedBranch: MergeOutcome["deletedBranch"] = false;
  const skipReason =
    !input.deleteBranch && input.implicitDelete
      ? implicitDeleteSkip(cwd, resolved, doc, branch)
      : null;
  if (othersPr && (input.deleteBranch || input.implicitDelete))
    deletedBranch = {
      skipped: `the PR is by ${othersPr.author}, not ${othersPr.login}; workit never deletes another author's branch`,
    };
  else if (!input.deleteBranch && input.implicitDelete && skipReason !== null)
    deletedBranch = { skipped: skipReason };
  else if (input.deleteBranch || input.implicitDelete) {
    const deleted = deleteRemoteBranch(cwd, resolved.remote, branch, head);
    // The forge may delete merged branches itself; gone is deleted.
    const gone = !deleted.ok && remoteRefTip(cwd, resolved.remote, `refs/heads/${branch}`);
    deletedBranch =
      deleted.ok || (gone && gone.ok && gone.sha === null) ? true : { error: deleted.error };
  }
  const mergeBack = mergeBackFor(cwd, doc.base, branch);
  return {
    ok: true,
    data: {
      number: doc.number,
      url: doc.url,
      branch,
      base: doc.base,
      head,
      method: input.method,
      mergeSha: merged.data.mergeSha,
      verdict,
      unverified,
      othersPr,
      unreported,
      baseCi: {
        note: baseRedFixed
          ? `base ${doc.base} CI is red (${baseRedFixed.join(", ")}); ${label}'s head passes it, so this merge fixes the red base check${baseRed ? `; --base-red-ok was not needed (reason recorded: ${baseRed.reason})` : ""}`
          : baseRedOverride
            ? `base ${doc.base} CI is red; merged anyway (--base-red-ok: ${baseRedOverride.reason})`
            : baseCi.ok
              ? baseCi.note
              : null,
        override: baseRedOverride,
        ...(baseRedFixed ? { fixes: baseRedFixed } : {}),
        ...(baseRedFixed && baseRed ? { unneeded: { reason: baseRed.reason } } : {}),
      },
      grant: { source: grant.source },
      deletedBranch,
      recorded,
      confirmed,
      verdictStatus,
      mergeBack: mergeBack.branches,
      mergeBackTrack: mergeBack.track,
    },
  };
}
