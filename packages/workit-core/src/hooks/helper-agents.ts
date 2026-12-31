// Claude Code's subagents that die and that are taken up again, for
// helper-failed.ts. The host's `StopFailure` names the agent and the error;
// what it was called stands in the file beside its transcript. A new agent has
// neither at its `SubagentStart`, so it is known by the Agent call before it.
// One that is stopped sends nothing: the lead's `TaskStop` names it, and after
// any other stop it is missing in what the lead's next `Stop` says is at work.
import fs from "node:fs";
import path from "node:path";
import { signOf } from "../catch-up-helpers";
import { roleRan } from "../core/ran-on";
import { hostPid } from "../core/live-session";
import { dropStamp, stampActivity } from "../core/procs-activity";
import { activityDir, activityFile, besideOf, leftDir, MAYBE, PLACED } from "../core/procs-stamp";
import { parseWorktreeLine } from "../core/worker-binding";
import { currentBranch } from "../git/rev";
import { whenAnswered } from "../git/run";
import { helperWaits, recordHelperFailed, takeUpHelper } from "./helper-failed";
import { recordHelperStarted, recordHelperStopped } from "./helper-runs";
import { agentMeta, firstPrompt, parseUsageLimit, transcriptModel } from "./model-limit";
import type { HookInput } from "./protocol";
import { boundWorktree, hostIsolated } from "./worktree-confine";

/** The worktree that a prompt names; never the lead's own checkout. */
const promptWorktree = (prompt: unknown): string | null =>
  typeof prompt === "string" ? parseWorktreeLine(prompt) : null;

/** What the host keeps of an agent; null for a new one, and for the host's own (a prompt suggestion, `/btw`), which nobody gave work. */
const agentAt = (input: HookInput, helper: string) => {
  if (!input.transcriptPath) return null;
  const file = `${input.transcriptPath.replace(/\.jsonl$/u, "")}/subagents/agent-${helper}.jsonl`;
  const title = agentMeta(file, "description");
  if (title === null) return null;
  const session = { ...input.session, agentId: helper };
  const own =
    boundWorktree({ ...input, session }) ?? (hostIsolated(input.cwd, helper) ? input.cwd : null);
  const prompt = firstPrompt(file);
  const worktree = own ?? promptWorktree(prompt);
  const branch = worktree && currentBranch(worktree);
  const ran = { ...roleRan(agentMeta(file, "agentType"), prompt), ...transcriptModel(file) };
  return { host: input.host, lead: input.session.id, helper, title, branch, worktree, ran };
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
  if (!agent) return;
  recordHelperStarted(cwd, agent);
  notePlaced(session.id, helper);
};

const notePlaced = (session: string, helper: string): void =>
  stampActivity(process.env, {
    session,
    agent: besideOf(helper, PLACED),
    busy: false,
    pid: 0,
  });

/**
 * A new agent has no file at its start, and several may start at once: so its
 * first tool call that a hook sees records where it works. Until then, and for
 * one without a worktree, nobody knows (catch-up-helpers.ts).
 */
export const agentPlaced = (input: HookInput): void => {
  const { id, agentId } = input.session;
  if (input.host !== "claude_code" || !id || !agentId) return;
  if (fs.existsSync(activityFile(process.env, id, besideOf(agentId, PLACED)))) return;
  const agent = whenAnswered(() => agentAt(input, agentId));
  if (!agent) return;
  if (agent.worktree) recordHelperStarted(input.cwd, agent);
  notePlaced(id, agentId);
};

export const agentStopped = (input: HookInput, helper: string): void => {
  const agent = agentAt(input, helper);
  if (agent) recordHelperStopped(input.cwd, agent);
};

const agentsIn = (session: string): string[] => {
  try {
    return fs
      .readdirSync(activityDir(process.env, session))
      .flatMap((name) => (name.startsWith("a-") ? [name.slice(2)] : []));
  } catch {
    // It has no agents.
    return [];
  }
};

/** The agents of `session` that a host process at work, or one that is gone, left without a last word. */
const unsettled = (session: string) =>
  agentsIn(session).flatMap((agent) => {
    const sign = signOf(process.env, session, agent);
    return !sign || sign.state === "idle" ? [] : [{ agent, sign }];
  });

/** Those that a live process says it runs. */
export const agentsAtWork = (session: string): string[] =>
  unsettled(session).flatMap(({ agent, sign }) =>
    sign.state === "busy" && sign.pid !== null ? [agent] : [],
  );

/**
 * Whoever still says busy was stopped without a word when its host process is
 * gone, or when this one does not name it in `working` at the end of the lead's
 * turn. What another process runs of the same session this one cannot know.
 */
const settle = (input: HookInput, working: readonly string[] | null): void => {
  const session = input.session.id;
  if (!session) return;
  // Nothing at all is at work: no agent that is done has left anything.
  if (working?.length === 0)
    for (const agent of agentsIn(session))
      if (agent.endsWith(besideOf("", MAYBE))) dropStamp(process.env, session, agent);
  for (const { agent, sign } of unsettled(session)) {
    if (sign.state === "busy") {
      if (!working || sign.pid === null || sign.pid !== hostPid("hook-process")) continue;
      if (working.includes(agent)) {
        stampActivity(process.env, { session, agent, busy: true, pid: sign.pid });
        continue;
      }
    }
    // Where git hangs it still says busy, so the next turn's end tries again.
    whenAnswered(() => {
      agentStopped(input, agent);
      stampActivity(process.env, { session, agent, busy: false, pid: 0 });
    });
  }
};

/** Where this host process notes the sessions it left; elsewhere no stamp names the process. */
const leftHere = (): string | null => {
  const pid = process.platform === "linux" ? hostPid("hook-process") : null;
  return pid === null ? null : leftDir(process.env, pid);
};

/** As `settle` says, also for the sessions that this process left. */
export const agentsLeft = (input: HookInput, working: readonly string[] | null): void => {
  settle(input, working);
  const dir = working && leftHere();
  if (!dir) return;
  try {
    for (const id of fs.readdirSync(dir)) {
      const file = path.join(dir, id);
      const transcriptPath = fs.readFileSync(file, "utf8") || null;
      settle({ ...input, transcriptPath, session: { ...input.session, id } }, working);
      if (!agentsAtWork(id).length) fs.rmSync(file, { force: true });
    }
  } catch {
    // It left none.
  }
};

/**
 * The host leaves a session. When it ends, its agents do too. After `/clear` or
 * `/resume` they go on (live on 2.1.358), in hooks that name the next session: so
 * the end of a turn there tells which of them still work.
 */
export const agentsOnEnd = (input: HookInput, isHostEnding: boolean): void => {
  const { id, agentId } = input.session;
  if (!id || agentId) return;
  if (isHostEnding) return agentsLeft(input, []);
  const dir = agentsAtWork(id).length ? leftHere() : null;
  if (!dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = path.basename(activityDir(process.env, id));
    fs.writeFileSync(path.join(dir, name), input.transcriptPath ?? "", { mode: 0o600 });
  } catch {
    // They show for up to half a day.
  }
};

/** An Agent call that Workit lets run. */
export const agentSpawned = (
  { cwd, host, session }: HookInput,
  { description, prompt }: Record<string, unknown>,
): void => {
  if (!helperWaits(cwd)) return;
  const worktree = promptWorktree(prompt);
  takeUpHelper(cwd, {
    host,
    lead: session.id,
    helper: null,
    title: typeof description === "string" ? description : null,
    branch: worktree && currentBranch(worktree),
    createdAt: Date.now(),
  });
};
