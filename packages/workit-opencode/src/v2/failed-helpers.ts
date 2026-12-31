// A child session that is at work, was stopped or whose run failed, and what
// takes it up again, for the catch-up (core hooks/helper-runs.ts and
// helper-failed.ts). `session.execution.failed` is an error alone: a stop by the
// person or the lead, also a removed session, is `interrupted` (opencode 2.6.7).
// A server that ends sends neither: the catch-up sees that by its stamps. The
// lead hears of all of it from the host, so nothing is sent here.
import type { Context } from "@opencode/plugin/promise/plugin";
import { TaskStore } from "@workit-dev/core/src/core";
import { refRanOn, roleRan } from "@workit-dev/core/src/core/ran-on";
import { currentBranch } from "@workit-dev/core/src/git/rev";
import {
  helperWaits,
  recordHelperFailed,
  takeUpHelper,
} from "@workit-dev/core/src/hooks/helper-failed";
import { recordHelperStarted, recordHelperStopped } from "@workit-dev/core/src/hooks/helper-runs";
import { sameWorkspace } from "../shared/session";
import { launchTarget, worktreeOf } from "./launch-match";
import { launchPrompt } from "./spawn-model";
import { childOf } from "./worktree-holds";

type HostEvent = { type: string; created?: unknown; data?: unknown };
const WATCHED: ReadonlySet<string> = new Set([
  "session.execution.failed",
  "session.execution.interrupted",
  "session.execution.started",
  "session.step.started",
  "session.deleted",
]);
type Data = { sessionID?: unknown; error?: { type?: unknown; message?: unknown } };

/** The worktree that its host names for a helper, and the branch there; a detached one has none. */
type Place = { worktree: string | null; branch: string | null };
const NOWHERE: Place = { worktree: null, branch: null };
/** With the lead at the top of the helper. */
type Known = Place & { lead: string };

const promptOf = (ctx: Context, id: string): Promise<string | null> =>
  launchPrompt({ messages: async (sessionID) => await ctx.session.context({ sessionID }) }, id);

/** The worktree of a child: its worker's, else the one its first prompt names. */
const placeOf = async (
  ctx: Context,
  root: string,
  id: string,
  said?: string | null,
): Promise<Place> => {
  const listed = new TaskStore(root).listTasks();
  const row = (listed.ok ? listed.data : [])
    .flatMap(({ workers }) => workers)
    .find((entry) => childOf(entry) === id);
  let worktree = row ? worktreeOf(row) : null;
  if (worktree === null) {
    const prompt = said === undefined ? await promptOf(ctx, id) : said;
    worktree = launchTarget(root, { prompt }).target?.worktree ?? null;
  }
  return { worktree, branch: worktree && currentBranch(worktree) };
};

/** `leadOf`: the session at the top of a child's family. */
export const createFailedHelpers = (
  ctx: Context,
  root: string,
  leadOf: (sessionID: string) => Promise<string>,
) => {
  /**
   * Sessions that were looked at since they last began: a failure that comes later is none that they
   * were made for. With what is known of a helper, since one that is removed cannot be asked any more.
   */
  const looked = new Map<string, Known | null>();
  /** Runs whose start did not tell the worktree, or where git hung: their next step is looked at. */
  const early = new Map<string, Known | null>();
  /** Helpers that were stopped: their next start is told, whether their worktree is known or not. */
  const stopped = new Set<string>();
  let last: Promise<boolean> = Promise.resolve(false);

  const childAt = async (sessionID: string) => {
    const { parentID, title, location, time, agent, model } = await ctx.session.get({ sessionID });
    if (!sameWorkspace(root, location.directory)) return null;
    return {
      isChild: Boolean(parentID),
      title: title || null,
      created: time.created,
      busy: time.busy,
      agent,
      model,
    };
  };
  const timeOf = ({ created }: HostEvent): number =>
    typeof created === "number" ? created : Date.now();
  /** The next run is looked at anew: then the helper goes on. Whether a row was written. */
  const onStopped = async (id: string, event: HostEvent): Promise<boolean> => {
    let known: Known | null | undefined = looked.get(id) ?? early.get(id) ?? undefined;
    if (looked.get(id) === null) return false;
    looked.delete(id);
    early.delete(id);
    if (known === undefined) {
      const child = await childAt(id);
      known = child?.isChild
        ? // Without its branch, where git hangs, the steps it had there say it.
          { lead: await leadOf(id), ...(await placeOf(ctx, root, id).catch(() => NOWHERE)) }
        : null;
    }
    if (!known) return false;
    stopped.add(id);
    return recordHelperStopped(root, {
      host: "opencode",
      helper: id,
      ...known,
      once: timeOf(event),
    });
  };
  const onFailed = async (id: string, event: HostEvent, error: Data["error"]): Promise<void> => {
    const child = await childAt(id);
    if (!child?.isChild) return;
    looked.delete(id);
    recordHelperFailed(root, {
      host: "opencode",
      lead: await leadOf(id),
      helper: id,
      title: child.title,
      branch: (await placeOf(ctx, root, id)).branch,
      at: timeOf(event),
      error: typeof error?.message === "string" ? error.message : "",
    });
  };
  const takeUpOwn = async (id: string): Promise<void> => {
    if (!helperWaits(root)) return;
    const lead = await leadOf(id);
    takeUpHelper(root, { host: "opencode", lead, helper: id, title: null, branch: null });
  };
  /**
   * The first look at a run. Its first step comes only with the model's first words, so the start is
   * looked at too, where a new session may not have the prompt yet that names its worktree.
   */
  const onRun = async (id: string, isStep: boolean): Promise<boolean> => {
    if (looked.has(id)) return false;
    // Any other step asks the host nothing.
    if (isStep && !early.has(id) && !helperWaits(root)) return false;
    if (!early.has(id)) early.set(id, null);
    const child = await childAt(id);
    if (!child?.isChild) {
      early.delete(id);
      looked.set(id, null);
      return false;
    }
    const prompt = await promptOf(ctx, id);
    const known = { lead: await leadOf(id), ...(await placeOf(ctx, root, id, prompt)) };
    early.set(id, known);
    const isAgain = stopped.delete(id);
    if (!isStep && !isAgain && known.worktree === null) return false;
    early.delete(id);
    looked.set(id, known);
    const run = { host: "opencode" as const, helper: id, ...known };
    if (helperWaits(root))
      takeUpHelper(root, { ...run, title: child.title, createdAt: child.created });
    // Without a worktree of its own its steps say where it works.
    if (known.worktree === null && !isAgain) return true;
    const ran = { ...roleRan(child.agent, prompt), ...refRanOn(child.model) };
    return recordHelperStarted(root, { ...run, ran, once: child.busy, began: child.busy });
  };
  const handle = async (event: HostEvent, wasLimit: Promise<boolean>): Promise<boolean> => {
    const { sessionID, error } = (event.data ?? {}) as Data;
    if (typeof sessionID !== "string") return false;
    switch (event.type) {
      case "session.execution.interrupted":
        return onStopped(sessionID, event);
      case "session.execution.failed":
        if (error?.type === "aborted") return onStopped(sessionID, event);
        // A usage limit has its own note and mark (spawn-model.ts).
        if (!(await wasLimit)) await onFailed(sessionID, event, error);
        return false;
      case "session.execution.started":
        await takeUpOwn(sessionID);
        return onRun(sessionID, false);
      case "session.step.started":
        return onRun(sessionID, true);
      default:
        looked.delete(sessionID);
        early.delete(sessionID);
        stopped.delete(sessionID);
        return false;
    }
  };
  return {
    /**
     * One after the other: a start right after a failure has to find it. Whether another number of
     * helpers is at work after it. Never throws.
     */
    onEvent: (event: HostEvent, wasLimit: Promise<boolean>): Promise<boolean> => {
      if (!WATCHED.has(event.type)) return Promise.resolve(false);
      last = last.then(() => handle(event, wasLimit)).catch(() => false);
      return last;
    },
  };
};
