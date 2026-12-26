// What a hook does when git does not answer (#1412). A host kills a hook at its
// own limit and then lets the call through, and OpenCode runs Workit in its own
// process, so all git calls of one hook share a short budget. When it is over:
//
// - a guard could not look, so it takes the way of a call that is judged too
//   late (deadline-class.ts, docs/specs/threat-model.md): the few calls that
//   only the hook gates are denied with a retry, and so is a git command that
//   may be an alias for one; every other call runs, and one line says that
//   nobody judged it;
// - a hook that only adds text leaves out what needs git (handle.ts).
import { GitStopped, stoppedText, withGitBudget, type GitStop } from "../git/run";
import { deniedUnjudged } from "./deadline-class";
import type { HookDecision, HookInput } from "./protocol";
import { mayBeGitAlias } from "./raw-git";

/** All git calls of one hook process together: well under its shortest host limit (15 s) and deadline (8 s). */
export const HOOK_GIT_MS = 5_000;
/** The same inside OpenCode, where the whole host waits meanwhile. */
export const PLUGIN_GIT_MS = 3_000;

/** The deny of a call that only the hook gates; null for any other. */
export const stoppedDenial = (
  { event, session }: Pick<HookInput, "event" | "session">,
  stop: GitStop,
): string | null => {
  const gated =
    event.kind === "shell.pre"
      ? deniedUnjudged("shell", event.command, session.agentType) ||
        mayBeGitAlias(event.command, event.dialect ?? "posix")
      : event.kind === "write.pre" &&
        deniedUnjudged(
          "write",
          [...(event.paths ?? []), event.text ?? ""].join("\n"),
          session.agentType,
        );
  return gated
    ? `workit: ${stoppedText(stop)}, so Workit could not check this call and it does not run. Run it again; if it repeats, stop and tell the user.`
    : null;
};

/** A guard's answer under the budget: careful when git was stopped in it, also where a `catch` hid that. */
export function judgeWithGit(
  input: HookInput,
  ms: number,
  judge: () => HookDecision,
): HookDecision {
  const { value, stop } = withGitBudget(ms, (): HookDecision | GitStopped => {
    try {
      return judge();
    } catch (error) {
      if (error instanceof GitStopped) return error;
      throw error;
    }
  });
  const thrown = value instanceof GitStopped;
  const found = thrown ? value.by : stop;
  if (!found) return thrown ? { kind: "none" } : value;
  if (!thrown && (value.kind === "deny" || value.kind === "ask")) return value;
  const reason = stoppedDenial(input, found);
  if (reason) return { kind: "deny", reason, unblock: null };
  const text = `workit: ${stoppedText(found)}, so Workit did not check this call.`;
  if (thrown || value.kind === "none") return { kind: "context", text };
  return "text" in value
    ? { ...value, text: [value.text, text].filter(Boolean).join("\n") }
    : value;
}
