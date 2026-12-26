import { currentBranch } from "../../git/rev";
import { branchScope, nameLeftAt } from "../../ledger";
import { riskRows } from "../../ledger-queries";
import type { Judgment } from "../task-contract";
import { unlessStopped } from "../../git/run";

/** What the gates use of a judgment: a high risk raises the lane to full. */
export type CurrentJudgment = Pick<Judgment, "riskTier">;

/**
 * The checked-out branch's latest judgment since its last merge, from the
 * ledger's `policy.judged` rows (`workit ledger risk`; the hash chain must
 * hold), or null when none is recorded. It follows the branch through
 * `git branch -m`, as verdicts do, and never passes to a later branch of the
 * same name. Never reads the task store and never throws.
 */
export function currentJudgment(cwd: string): CurrentJudgment | null {
  try {
    const branch = currentBranch(cwd);
    const rows = branch ? riskRows(cwd) : null;
    if (!branch || !rows?.ok || !rows.value.length) return null;
    const own = rows.value.filter(branchScope(cwd, branch));
    if (!own.some((row) => row.type === "policy.judged")) return null;
    const left = nameLeftAt(cwd, branch) ?? Number.NEGATIVE_INFINITY;
    const row = own.findLast((item) => item.branch !== branch || Date.parse(item.at) >= left);
    if (row?.type !== "policy.judged") return null;
    return { riskTier: (row.judgment as CurrentJudgment).riskTier };
  } catch (error) {
    unlessStopped(error);
    return null;
  }
}
