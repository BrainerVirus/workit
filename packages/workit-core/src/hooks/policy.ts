import { shellBranchPolicyViolation } from "../core/route-intent";
import type { HookDecision } from "./protocol";
import { ShellAnalysisError, type ShellDialect } from "./shell-words";

/**
 * Branch policy for one shell command: a raw branch creation (`git switch -c`,
 * `checkout -b`, `branch`, `worktree add -b`, in any chain, directory or
 * wrapper) onto a noncompliant name runs with a note that carries the policy's
 * correction (#1514): a name can still change, and `workit git push` checks it.
 * A command the hook cannot analyze has none.
 */
export const shellPolicy = (
  cwd: string,
  command: string,
  dialect: ShellDialect = "posix",
): HookDecision => {
  let policy: ReturnType<typeof shellBranchPolicyViolation>;
  try {
    policy = shellBranchPolicyViolation(cwd, command, dialect);
  } catch (error) {
    if (error instanceof ShellAnalysisError) return { kind: "none" };
    throw error;
  }
  return policy && !policy.ok
    ? { kind: "context", text: `workit: ${policy.error}` }
    : { kind: "none" };
};
