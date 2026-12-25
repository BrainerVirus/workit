import { invariantBootstrap } from "@workit-dev/core/src/core";

/** OpenCode's host addendum, in the slot Claude Code's SessionStart gives its own. */
export const OPENCODE_ADDENDUM =
  "On OpenCode, run external mutations with native host tools or the workit CLI; workit_context is read-only and there is no managed external-action executor, so do not create proposals or request Workit approvals merely to invoke native tools. Record a meaningful user choice with workit_decision directly; it needs no question.";

const cached = new Map<string, string>();
const CACHE_DIRS = 32;

/**
 * The contract in the same closed `<workit-contract>` block Claude Code
 * renders (#793), for the session's directory: a workspace with
 * `feedback: "off"` drops the feedback line (#777). `once`: the rule for
 * **Needs you** that the session knows. Built once per directory and rule.
 */
export const getWorkitBootstrap = (cwd: string = process.cwd(), once = true): string | null => {
  const key = `${once}\0${cwd}`;
  const hit = cached.get(key);
  if (hit !== undefined) {
    cached.delete(key);
    cached.set(key, hit);
    return hit;
  }
  const block = `<workit-contract>\n${invariantBootstrap({ cwd, host: "opencode", once })}\n${OPENCODE_ADDENDUM}\n</workit-contract>`;
  cached.set(key, block);
  // Keep the last CACHE_DIRS directories: a long-lived server sees many.
  if (cached.size > CACHE_DIRS) cached.delete(cached.keys().next().value!);
  return block;
};
