// Claude Code's subagents that die and that are taken up again, for
// helper-failed.ts. The host's `StopFailure` names the agent and the error;
// what it was called stands in the file beside its transcript. A new agent has
// neither at its `SubagentStart`, so it is known by the Agent call before it.
import { parseWorktreeLine } from "../core/worker-binding";
import { currentBranch } from "../git/rev";
import { helperWaits, recordHelperFailed, takeUpHelper } from "./helper-failed";
import { agentMeta, firstPrompt, parseUsageLimit } from "./model-limit";
import type { HookInput } from "./protocol";
import { boundWorktree, hostIsolated } from "./worktree-confine";

/** The branch of the worktree that a prompt names; never that of the lead's own checkout. */
const promptBranch = (prompt: unknown): string | null => {
  const worktree = typeof prompt === "string" ? parseWorktreeLine(prompt) : null;
  return worktree && currentBranch(worktree);
};

export const agentFailed = (input: HookInput, helper: string, error: string): void => {
  // A usage limit is marked, and told at the next spawn (model-limit.ts).
  if (!input.transcriptPath || parseUsageLimit(error)) return;
  const file = `${input.transcriptPath.replace(/\.jsonl$/u, "")}/subagents/agent-${helper}.jsonl`;
  const title = agentMeta(file, "description");
  // The host's own agents (a prompt suggestion, `/btw`) are no helpers: nobody gave them work.
  if (title === null) return;
  const session = { ...input.session, agentId: helper };
  const own =
    boundWorktree({ ...input, session }) ?? (hostIsolated(input.cwd, helper) ? input.cwd : null);
  recordHelperFailed(input.cwd, {
    host: input.host,
    lead: input.session.id,
    helper,
    title,
    branch: own ? currentBranch(own) : promptBranch(firstPrompt(file)),
    at: Date.now(),
    error,
  });
};

/** `SubagentStart` comes again with the same id when the lead sends an agent a message. */
export const agentGoesOn = ({ cwd, host, session }: HookInput, helper: string): void =>
  takeUpHelper(cwd, { host, lead: session.id, helper, title: null, branch: null });

/** An Agent call that Workit lets run. */
export const agentSpawned = (
  { cwd, host, session }: HookInput,
  { description, prompt }: Record<string, unknown>,
): void => {
  if (!helperWaits(cwd)) return;
  takeUpHelper(cwd, {
    host,
    lead: session.id,
    helper: null,
    title: typeof description === "string" ? description : null,
    branch: promptBranch(prompt),
    createdAt: Date.now(),
  });
};
