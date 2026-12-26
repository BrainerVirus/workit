// Claude Code's subagents that die and that are taken up again, for
// helper-failed.ts. The host's `StopFailure` names the agent and the error;
// what it was called stands in the file beside its transcript. A new agent has
// neither at its `SubagentStart`, so it is known by the Agent call before it.
// One that is stopped sends nothing: the lead's `TaskStop` names it, and after
// any other stop it is missing in what the lead's next `Stop` says is at work.
import fs from "node:fs";
import { signOf } from "../catch-up-helpers";
import { hostPid } from "../core/live-session";
import { stampActivity } from "../core/procs-activity";
import { activityDir } from "../core/procs-stamp";
import { parseWorktreeLine } from "../core/worker-binding";
import { currentBranch } from "../git/rev";
import { whenAnswered } from "../git/run";
import { helperWaits, recordHelperFailed, takeUpHelper } from "./helper-failed";
import { recordHelperStarted, recordHelperStopped } from "./helper-runs";
import { agentMeta, firstPrompt, parseUsageLimit } from "./model-limit";
import type { HookInput } from "./protocol";
import { boundWorktree, hostIsolated } from "./worktree-confine";

/** The branch of the worktree that a prompt names; never that of the lead's own checkout. */
const promptBranch = (prompt: unknown): string | null => {
  const worktree = typeof prompt === "string" ? parseWorktreeLine(prompt) : null;
  return worktree && currentBranch(worktree);
};

/** What the host keeps of an agent; null for a new one, and for the host's own (a prompt suggestion, `/btw`), which nobody gave work. */
const agentAt = (input: HookInput, helper: string) => {
  if (!input.transcriptPath) return null;
  const file = `${input.transcriptPath.replace(/\.jsonl$/u, "")}/subagents/agent-${helper}.jsonl`;
  const title = agentMeta(file, "description");
  if (title === null) return null;
  const session = { ...input.session, agentId: helper };
  const own =
    boundWorktree({ ...input, session }) ?? (hostIsolated(input.cwd, helper) ? input.cwd : null);
  const branch = own ? currentBranch(own) : promptBranch(firstPrompt(file));
  return { host: input.host, lead: input.session.id, helper, title, branch };
};

export const agentFailed = (input: HookInput, helper: string, error: string): void => {
  // A usage limit is marked, and told at the next spawn (model-limit.ts).
  const agent = parseUsageLimit(error) ? null : agentAt(input, helper);
  if (agent) recordHelperFailed(input.cwd, { ...agent, at: Date.now(), error });
};

/** `SubagentStart` comes again with the same id when the lead sends an agent a message. */
export const agentGoesOn = (input: HookInput, helper: string): void => {
  const { cwd, host, session } = input;
  takeUpHelper(cwd, { host, lead: session.id, helper, title: null, branch: null });
  // A git that hangs must not cost the helper what its start tells it.
  const agent = whenAnswered(() => agentAt(input, helper));
  if (agent) recordHelperStarted(cwd, agent);
};

export const agentStopped = (input: HookInput, helper: string): void => {
  const agent = agentAt(input, helper);
  if (agent) recordHelperStopped(input.cwd, agent);
};

/**
 * Whoever still says busy was stopped without a word when its host process is
 * gone, or when this one does not name it in `working` at the end of the lead's
 * turn. What another process runs of the same session this one cannot know.
 */
export const agentsLeft = (input: HookInput, working: readonly string[] | null): void => {
  const session = input.session.id;
  if (!session) return;
  const dir = activityDir(process.env, session);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    // It has no agents.
  }
  for (const name of names) {
    const agent = name.startsWith("a-") ? name.slice(2) : null;
    const sign = agent === null ? null : signOf(process.env, session, agent);
    if (agent === null || !sign || sign.state === "idle") continue;
    const isOurs = (): boolean => sign.pid !== null && sign.pid === hostPid("hook-process");
    if (sign.state === "busy" && !(working && !working.includes(agent) && isOurs())) continue;
    // Where git hangs it still says busy, so the next turn's end tries again.
    whenAnswered(() => {
      agentStopped(input, agent);
      stampActivity(process.env, { session, agent, busy: false, pid: 0 });
    });
  }
};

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
