import { delegationMaxDepth, type DelegationMaxDepth } from "./core/config";

// The worker orders every spawned Workit worker reads first, on every host:
// the first block of `workit fanout brief`, the opening lines of the
// SubagentStart text for a Workit role (Claude Code, Codex) and OpenCode's
// `<workit-standing>` part (docs/agents/hosts.md#host-parity). Agent files and the brief's RULES
// add only what is role- or slice-specific; never restate one of these there.
// A brief whose worktree exists names its absolute path for `<worktree>`.
export const WORKER_ORDERS = [
  "WORKER ORDERS (every Workit worker, every host; STANDING orders add to them):",
  "  - Work only in your WORKTREE. A verifier or reviewer never changes it and writes only to its scratch dir.",
  "  - Run workit one verb per call against it (`workit check --cwd <worktree> <name>`), never `cd … &&` chains or a shell variable in a path; run tests, lint, typecheck and builds only through `workit check`.",
  "  - An implementer commits with `workit git --cwd <worktree> commit -m <msg> -- <paths in SCOPE>`; no worker pushes, rebases or merges unless the brief says so, or records a verdict on its own work.",
  '  - Decide ambiguities yourself: `workit ledger ruling "<what>" --why "<why>" --cost-if-wrong "<cost>"`; stop only for an irreversible, security-sensitive or out-of-worktree action.',
  "  - Before you end with the REPORT, wait for or stop every background command you started.",
].join("\n");

/** Added when nested delegation (`delegation.maxDepth === 2`, the default; opt out with `1`) is enabled (#1141). */
export const NESTED_DELEGATION_ORDER =
  "  - When spawning a read-only helper child, pass WORKER ORDERS as its first line and keep it inside your worktree and scope (no depth-3 spawns).";

/**
 * The orders with `<worktree>` replaced by the slice's absolute worktree path,
 * when made, plus the nested-delegation line when `maxDepth >= 2`
 * (defaults to `delegationMaxDepth()`, which defaults to `2`; pass `{ maxDepth: 1 }`
 * for depth-2 helpers or hosts without Workit depth-2 nesting enforcement).
 */
export const workerOrders = (
  worktree: string | null,
  options?: { maxDepth?: DelegationMaxDepth },
): string => {
  const depth = options?.maxDepth ?? delegationMaxDepth();
  const base = depth >= 2 ? `${WORKER_ORDERS}\n${NESTED_DELEGATION_ORDER}` : WORKER_ORDERS;
  return worktree ? base.replaceAll("<worktree>", worktree) : base;
};
