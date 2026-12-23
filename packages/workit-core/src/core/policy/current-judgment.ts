import { currentBranch } from "../../git/rev";
import { branchRows } from "../../ledger-queries";
import type { Judgment } from "../task-contract";

/** What the gates use of a judgment: its risk raises the lane, its behavior change owes a verdict. */
export type CurrentJudgment = Pick<Judgment, "riskTier" | "behaviorChange">;

/**
 * The checked-out branch's latest judgment since its last merge, from the
 * ledger's `policy.judged` rows (the hash chain must hold), or null when none
 * is recorded. Never reads the task store and never throws.
 */
export function currentJudgment(cwd: string): CurrentJudgment | null {
  try {
    const branch = currentBranch(cwd);
    const rows = branch ? branchRows(cwd, branch) : null;
    if (!rows?.ok) return null;
    const row = rows.value.findLast(
      ({ type, observer }) =>
        observer === "workit_cli" && (type === "policy.judged" || type === "pr.merged"),
    );
    if (row?.type !== "policy.judged") return null;
    const { riskTier, behaviorChange } = row.judgment as CurrentJudgment;
    return { riskTier, behaviorChange };
  } catch {
    return null;
  }
}
