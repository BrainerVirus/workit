// Review ticket planner (#1261): one pure function computing the review tier,
// model, scope (full or delta recheck), round count and refusal reason
// (`ci_red` | `rounds_exhausted`) from the diff, ledger history and CI state.
//
// Consumed by `workit review plan`, `workit pr status`, `workit ledger verdict`
// and the judge spawn gates (Claude Code, Antigravity/T3 Code, OpenCode).
import { resolveAutonomy, type VerificationMode } from "../../autonomy";
import { gateCheckNames, loadCheckConfig } from "../../check-config";
import { defaultBase } from "../../git/default-base";
import { currentBranch, headSha, resolveRef } from "../../git/rev";
import { branchHead, branchScope, verdictVoids, type ReadRow } from "../../ledger";
import { reviewHistoryRows } from "../../ledger-queries";
import { overriddenBranchLane } from "../risk-override";
import { resolveAvailableRoleModel } from "../role-models";
import { recheckDelta, type DeltaScope, type RecheckFinding } from "./carry";
import { neededChecks } from "./check-evidence";
import { currentJudgment } from "./current-judgment";
import {
  computeJudgeTier,
  laneNeed,
  type BranchLane,
  type JudgeTier,
  type LaneAssessment,
  type LaneNeed,
  type ReviewLane,
} from "./lane";
import { recordedCi } from "./pr-lane";
import { MAX_REVIEW_ROUNDS, reviewHistoryFromRows, type ReviewHistory } from "./review-rounds";

type ReviewScope = { kind: "full" } | DeltaScope;
type ReviewRefusal = "ci_red" | "rounds_exhausted";

export type ReviewPlan = {
  branch: string;
  head: string | null;
  base: string | null;
  need: LaneNeed;
  lane: ReviewLane;
  tier: JudgeTier;
  role: "verifier" | "reviewer" | null;
  model: string | null;
  effort: string | null;
  modelSource: string | null;
  scope: ReviewScope;
  round: number;
  maxRounds: number;
  failedRounds: number;
  checks: string[];
  reasons: string[];
  ci: string | null;
  refuse?: ReviewRefusal;
  refuseReason?: string;
  verifyGuidance: string | null;
};

/** Read the branch's review history from the repository ledger. */
function branchReviewHistory(
  cwd: string,
  branch: string,
  rows?: readonly ReadRow[],
): ReviewHistory {
  const loaded =
    rows ??
    (() => {
      const read = reviewHistoryRows(cwd);
      return read.ok ? read.value : [];
    })();
  const scope = branchScope(cwd, branch);
  const voided = verdictVoids(loaded, { chained: true });
  return reviewHistoryFromRows(loaded, scope, voided);
}

const VERIFY_GUIDANCE: Readonly<Record<Exclude<JudgeTier, "none">, string>> = {
  light: "reads the diff, runs targeted tests, cites CI",
  standard: "runs the change and checks",
  hard: "verifier plus reviewer, live surface, probe base against head for guard, login or permission changes",
};

/** Pure review ticket computation from diff lane, history, CI state and role model. */
export function computeReviewPlan(input: {
  branch: string;
  head: string | null;
  base: string | null;
  lane: Pick<LaneAssessment, "lane" | "reasons" | "riskFiles" | "signals">;
  verification: VerificationMode;
  history: ReviewHistory;
  ci: string | null;
  riskTier?: "trivial" | "normal" | "high" | null;
  leadTier?: JudgeTier | null;
  delta?: DeltaScope | null;
  checks?: readonly string[];
  model?: { model: string; effort: string | null; source: string } | null;
}): ReviewPlan {
  const need: LaneNeed =
    input.verification === "proportional" ? laneNeed(input.lane.lane) : "non-author";
  const tier = computeJudgeTier({
    lane: input.lane,
    riskTier: input.riskTier,
    failedTier: input.history.lastFailed?.tier ?? null,
    escalatedFrom: input.history.escalatedFrom,
    leadTier: input.leadTier,
    requireJudge: need === "non-author",
  });
  const role: ReviewPlan["role"] =
    tier === "none" ? null : tier === "hard" ? "reviewer" : "verifier";
  const round = input.history.failedCount + 1;
  const scope: ReviewScope =
    input.history.lastFailed && input.delta ? input.delta : { kind: "full" };

  let refuse: ReviewRefusal | undefined;
  let refuseReason: string | undefined;
  if (input.ci === "failing") {
    refuse = "ci_red";
    refuseReason = `CI is failing on ${(input.head ?? "head").slice(0, 12)}; verified and tests-verified verdicts are refused until CI is green`;
  } else if (input.history.failedCount >= MAX_REVIEW_ROUNDS) {
    refuse = "rounds_exhausted";
    refuseReason = `${input.history.failedCount} failed verdicts recorded on ${input.branch} since the last decider ruling (cap: ${MAX_REVIEW_ROUNDS}); record a decider ruling before another review round`;
  }

  return {
    branch: input.branch,
    head: input.head,
    base: input.base,
    need,
    lane: input.lane.lane,
    tier,
    role,
    model: tier === "none" ? null : (input.model?.model ?? null),
    effort: tier === "none" ? null : (input.model?.effort ?? null),
    modelSource: tier === "none" ? null : (input.model?.source ?? null),
    scope,
    round,
    maxRounds: MAX_REVIEW_ROUNDS,
    failedRounds: input.history.failedCount,
    checks: [...(input.checks ?? [])],
    reasons: [...input.lane.reasons],
    ci: input.ci,
    ...(refuse ? { refuse, refuseReason } : {}),
    verifyGuidance: tier === "none" ? null : VERIFY_GUIDANCE[tier],
  };
}

/**
 * Compute the review plan for a branch in `cwd` using the repo's diff lane,
 * ledger history, CI status, configured checks and role models.
 */
export function planReview(
  cwd: string,
  options: {
    branch: string;
    head?: string | null;
    base?: string | null;
    host?: string | null;
    ci?: string | null;
    leadTier?: JudgeTier | null;
    lane?: BranchLane;
    findings?: readonly RecheckFinding[];
    rows?: readonly ReadRow[];
    /** Skip delta caller grep, check config and model resolution (for hook/ledger hot paths). */
    lightweight?: boolean;
  },
): ReviewPlan {
  const head = options.head ?? branchHead(cwd, options.branch) ?? headSha(cwd);
  const judgment = currentBranch(cwd) === options.branch ? currentJudgment(cwd) : null;
  const lane =
    options.lane ??
    overriddenBranchLane(cwd, {
      base: options.base ?? null,
      head,
      judgment,
    });
  const verification = resolveAutonomy(cwd).verification;
  const history = branchReviewHistory(cwd, options.branch, options.rows);
  const ci = options.ci !== undefined ? options.ci : head ? recordedCi(cwd, head) : null;
  const checks = options.lightweight
    ? []
    : neededChecks(lane.lane, gateCheckNames(loadCheckConfig(cwd), "verification"));

  let delta: DeltaScope | null = null;
  if (!options.lightweight && history.lastFailed?.head && head) {
    const baseRef = options.base ?? lane.base ?? defaultBase(cwd);
    const toBase = baseRef ? resolveRef(cwd, baseRef) : null;
    const fromBase = history.lastFailed.baseSha ?? toBase;
    delta = recheckDelta(cwd, {
      since: history.lastFailed.head,
      to: head,
      fromBase,
      toBase,
      findings: options.findings,
      failedVerdict: { id: history.lastFailed.id, how: history.lastFailed.how },
    });
  }

  const prelim = computeReviewPlan({
    branch: options.branch,
    head,
    base: lane.base ?? options.base ?? null,
    lane,
    verification,
    history,
    ci,
    riskTier: judgment?.riskTier ?? null,
    leadTier: options.leadTier,
    delta,
    checks,
  });

  if (options.lightweight || prelim.tier === "none" || !prelim.role) return prelim;

  const host = options.host ?? "claude_code";
  const resolved = resolveAvailableRoleModel(cwd, { role: prelim.role, tier: prelim.tier }, host);
  return {
    ...prelim,
    model: resolved?.model ?? null,
    effort: resolved?.effort ?? null,
    modelSource: resolved?.source ?? null,
  };
}
