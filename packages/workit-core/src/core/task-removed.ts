/** Task families Workit 4.0 removed (CLI verbs and `workit_<family>` tools), with what to use instead. */
export const REMOVED_FAMILIES: Readonly<Record<string, string>> = {
  state: "workit handoff --task <id> prints a task to hand over; tasks are shared across worktrees",
};
