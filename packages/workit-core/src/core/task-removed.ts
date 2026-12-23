/** Task families Workit 4.0 removed (CLI verbs and `workit_<family>` tools), with what to use instead. */
export const REMOVED_FAMILIES: Readonly<Record<string, string>> = {
  evidence:
    "workit check <name> records what ran; put anything else in a finding or a verdict's --how",
  policy:
    'the diff decides the review lane (`workit pr status`); workit ledger risk high --why "<reason>" raises it',
  state: "workit handoff --task <id> prints a task to hand over; tasks are shared across worktrees",
};
