// A child session whose run failed, and what takes it up again, for the
// catch-up (core hooks/helper-failed.ts). `session.execution.failed` is an error
// alone: a stop by the person, the lead or the host is `interrupted` (opencode
// 2.6.7). The lead hears of it from the host, as a background result with
// `state="error"`, so nothing is sent here.
import type { Context } from "@opencode/plugin/promise/plugin";
import { TaskStore } from "@workit-dev/core/src/core";
import { currentBranch } from "@workit-dev/core/src/git/rev";
import {
  helperWaits,
  recordHelperFailed,
  takeUpHelper,
} from "@workit-dev/core/src/hooks/helper-failed";
import { sameWorkspace } from "../shared/session";
import { launchTarget, worktreeOf } from "./launch-match";
import { launchPrompt } from "./spawn-model";
import { childOf } from "./worktree-holds";

type HostEvent = { type: string; created?: unknown; data?: unknown };
const WATCHED: ReadonlySet<string> = new Set([
  "session.execution.failed",
  "session.execution.started",
  "session.step.started",
  "session.deleted",
]);
type Data = { sessionID?: unknown; error?: { type?: unknown; message?: unknown } };

/** The worktree of a child: its worker's, else the one its first prompt names. */
const branchOf = async (ctx: Context, root: string, id: string): Promise<string | null> => {
  const listed = new TaskStore(root).listTasks();
  const row = (listed.ok ? listed.data : [])
    .flatMap(({ workers }) => workers)
    .find((entry) => childOf(entry) === id);
  let worktree = row ? worktreeOf(row) : null;
  if (worktree === null) {
    const messages = async (sessionID: string) => await ctx.session.context({ sessionID });
    const prompt = await launchPrompt({ messages }, id);
    worktree = launchTarget(root, { prompt }).target?.worktree ?? null;
  }
  return worktree && currentBranch(worktree);
};

/** `leadOf`: the session at the top of a child's family. */
export const createFailedHelpers = (
  ctx: Context,
  root: string,
  leadOf: (sessionID: string) => Promise<string>,
) => {
  /** Sessions that were looked at: a failure that comes later is none that they were made for. */
  const looked = new Set<string>();
  let last: Promise<void> = Promise.resolve();

  const childAt = async (sessionID: string) => {
    const { parentID, title, location, time } = await ctx.session.get({ sessionID });
    if (!sameWorkspace(root, location.directory)) return null;
    return { isChild: Boolean(parentID), title: title || null, created: time.created };
  };
  const onFailed = async (id: string, event: HostEvent, error: Data["error"]): Promise<void> => {
    if (error?.type === "aborted") return;
    const child = await childAt(id);
    if (!child?.isChild) return;
    recordHelperFailed(root, {
      host: "opencode",
      lead: await leadOf(id),
      helper: id,
      title: child.title,
      branch: await branchOf(ctx, root, id),
      at: typeof event.created === "number" ? event.created : Date.now(),
      error: typeof error?.message === "string" ? error.message : "",
    });
  };
  const onRun = async (id: string, isStep: boolean): Promise<void> => {
    if (!helperWaits(root)) return;
    if (!isStep) {
      const lead = await leadOf(id);
      return takeUpHelper(root, { host: "opencode", lead, helper: id, title: null, branch: null });
    }
    // From its first step on a new session has the prompt that names its worktree.
    if (looked.has(id)) return;
    const child = await childAt(id);
    if (child?.isChild)
      takeUpHelper(root, {
        host: "opencode",
        lead: await leadOf(id),
        helper: id,
        title: child.title,
        branch: await branchOf(ctx, root, id),
        createdAt: child.created,
      });
    looked.add(id);
  };
  const handle = async (event: HostEvent, wasLimit: Promise<boolean>): Promise<void> => {
    const { sessionID, error } = (event.data ?? {}) as Data;
    if (typeof sessionID !== "string") return;
    // A usage limit has its own note and mark (spawn-model.ts).
    if (event.type === "session.execution.failed") {
      if (!(await wasLimit)) await onFailed(sessionID, event, error);
    } else if (event.type === "session.execution.started") await onRun(sessionID, false);
    else if (event.type === "session.step.started") await onRun(sessionID, true);
    else if (event.type === "session.deleted") looked.delete(sessionID);
  };
  return {
    /** One after the other: a start right after a failure has to find it. Never throws. */
    onEvent: (event: HostEvent, wasLimit: Promise<boolean>): Promise<void> => {
      if (WATCHED.has(event.type)) last = last.then(() => handle(event, wasLimit)).catch(() => {});
      return last;
    },
  };
};
