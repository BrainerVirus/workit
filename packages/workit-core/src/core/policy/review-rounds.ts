// Pure branch review round counting & escalation history (#1261).
// Zero runtime imports from ledger.ts so ledger.ts and review-plan.ts share
// one source of truth with no circular dependency.
import { JUDGE_TIERS, type JudgeTier } from "./lane";

/** Maximum failed review rounds on a branch before a decider ruling is required (#1261). */
export const MAX_REVIEW_ROUNDS = 2;

type ReviewHistoryRow = {
  id: string;
  at: string;
  type: string;
  branch: string | null;
  head: string | null;
  base: string | null;
  baseSha: string | null;
  superseded?: boolean;
  integrity?: string;
  observer?: unknown;
  by?: unknown;
  self?: unknown;
  result?: unknown;
  how?: unknown;
  tier?: unknown;
  escalate?: unknown;
};

type FailedVerdictSummary = {
  id: string;
  head: string | null;
  base: string | null;
  baseSha: string | null;
  how: string;
  tier: JudgeTier | null;
  at: string;
};

export type ReviewHistory = {
  /** Failed non-self verdicts on the branch since the latest decider ruling or merge. */
  failedCount: number;
  /** Most recent failed verdict in the current cycle, if any. */
  lastFailed: FailedVerdictSummary | null;
  /** Tier of the most recent `blocked --escalate` verdict after the last failed/passed verdict, if any. */
  escalatedFrom: JudgeTier | null;
  /** Id of the latest decider ruling/decision that reset the round count, if any. */
  lastDeciderRulingId: string | null;
};

const JUDGE_TIER_SET: ReadonlySet<string> = new Set(JUDGE_TIERS);

const asJudgeTier = (value: unknown): JudgeTier | null =>
  typeof value === "string" && JUDGE_TIER_SET.has(value) ? (value as JudgeTier) : null;

const isDeciderReset = (row: ReviewHistoryRow): boolean => {
  if (row.superseded) return false;
  if (row.type === "decision" && row.by === "decider") return true;
  if (row.type === "ruling") return true;
  if (row.type === "pr.merged" && row.observer === "workit_cli") return true;
  return false;
};

/**
 * Pure review round & escalation history for one branch from chained ledger rows.
 * Counts non-self, non-voided, non-superseded `failed` verdicts on the branch
 * since the latest decider ruling/decision (or merge), regardless of commit SHA.
 */
export function reviewHistoryFromRows(
  rows: readonly ReviewHistoryRow[],
  inBranch: (row: { branch: string | null; at: string }) => boolean,
  voided: ReadonlyMap<string, unknown>,
): ReviewHistory {
  const own = rows.filter(
    (row) => row.integrity !== "unverified" && !voided.has(row.id) && inBranch(row),
  );
  let resetIndex = -1;
  let lastDeciderRulingId: string | null = null;
  for (let index = 0; index < own.length; index += 1) {
    const row = own[index];
    if (isDeciderReset(row)) {
      resetIndex = index;
      lastDeciderRulingId = row.type === "pr.merged" ? null : row.id;
    }
  }
  const active = own
    .slice(resetIndex + 1)
    .filter((row) => row.type === "verdict" && !row.superseded && row.self !== true);

  let failedCount = 0;
  let lastFailed: FailedVerdictSummary | null = null;
  let escalatedFrom: JudgeTier | null = null;

  for (const row of active) {
    const result = typeof row.result === "string" ? row.result : "";
    if (result === "failed") {
      failedCount += 1;
      lastFailed = {
        id: row.id,
        head: row.head,
        base: row.base,
        baseSha: row.baseSha,
        how: typeof row.how === "string" ? row.how : "",
        tier: asJudgeTier(row.tier),
        at: row.at,
      };
      escalatedFrom = null;
    } else if (result === "blocked" && row.escalate === true) {
      escalatedFrom = asJudgeTier(row.tier) ?? escalatedFrom ?? "light";
    } else if (result === "verified" || result === "tests-verified") {
      // A passing verdict clears pending recheck/escalation state while preserving
      // `failedCount` for the branch-wide round cap.
      lastFailed = null;
      escalatedFrom = null;
    }
  }

  return { failedCount, lastFailed, escalatedFrom, lastDeciderRulingId };
}
