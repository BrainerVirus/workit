// What an open task's policy record still decides. Workit 4 writes none (the
// diff's lane and `workit ledger risk` decide the review); a task of 3.x may
// hold one with an open product choice.
import { currentBranch } from "../../git/rev";
import { decisionRows } from "../../ledger-queries";
import type { Judgment, TaskRecord } from "../task-contract";

const PRODUCT_CHOICE = "decision:product";

export const latestJudgment = (task: TaskRecord): Judgment | null =>
  task.judgments?.at(-1)?.data ?? null;

/** A user decision recorded on the task, or a ledger decision on this branch since the task began. */
const choiceRecorded = (task: TaskRecord, root: string): boolean => {
  if (
    task.decisions.some(
      ({ data }) =>
        data.revoked === null &&
        (data.response === "approved" || data.response === "stated") &&
        data.purpose !== "limitation",
    )
  )
    return true;
  const since = Date.parse(task.createdAt);
  const branch = currentBranch(root);
  const read = decisionRows(root);
  // Outside git (no branch) the checkout's own ledger rows carry no branch either.
  return (
    read.ok &&
    read.value.rows.some(
      (row) =>
        row.by !== "decider" &&
        !row.superseded &&
        (row.branch ?? null) === branch &&
        Date.parse(row.at) >= since,
    )
  );
};

export type WriteBlocker = { ruleId: string; reason: string };

/** What an open task's record keeps from being written: a product choice the user has not made. */
export function writeBlockers(task: TaskRecord, root: string): WriteBlocker[] {
  if (
    task.status === "closed" ||
    !task.policy?.requirements.some((item) => item.ruleId === PRODUCT_CHOICE) ||
    choiceRecorded(task, root)
  )
    return [];
  return [
    {
      ruleId: PRODUCT_CHOICE,
      reason:
        'open product choice: ask the user, then `workit ledger decision "<choice>" --why "<reason>"`',
    },
  ];
}
