// That a helper is at work, and that it was stopped on purpose, for what the
// catch-up shows as running (docs/specs/catch-up.md): one ledger row each, read
// by catch-up-helpers.ts. A stop is no failure: that is helper-failed.ts.
import { HELPER_STARTED, HELPER_STOPPED } from "../catch-up-helpers";
import type { RanOn } from "../core/ran-on";
import { firstSighting } from "../core/model-fallback";
import { appendHookObserved } from "../ledger";
import { placeOf } from "./helper-failed";
import type { HookInput } from "./protocol";

type HelperRun = {
  host: HookInput["host"];
  /** The lead at the top, also of a helper's helper. */
  lead: string;
  helper: string;
  /** The branch of the worktree it works in; null for one without its own. */
  branch: string | null;
  /** That worktree; it may be detached, and then has no branch. */
  worktree?: string | null;
  /** What tells this start or stop from the next one, where several plugin instances see it. */
  once?: string | number;
  /** When the run began (epoch ms), where the host says it. */
  began?: number;
  /** Its role, tier, model and effort, as far as the host says them. */
  ran?: RanOn;
};

const record = (
  type: string,
  cwd: string,
  { host, lead, helper, branch, worktree, once, began, ran }: HelperRun,
): boolean => {
  try {
    const place = placeOf(cwd);
    if (!place) return false;
    if (once !== undefined && !firstSighting(`${type}:${host}:${helper}:${once}`)) return false;
    const actor = { host, session: lead, agentId: helper };
    const store = { root: place.store, shared: true };
    const row = { type, helper, branch, ...(worktree ? { worktree } : {}), actor, began, ...ran };
    return appendHookObserved(cwd, row, { store }).ok;
  } catch {
    // Fail open: what is not recorded shows for half an hour after its last step.
    return false;
  }
};

/** A helper is at work; without a branch, where it was before. Whether a row was written; never throws. */
export const recordHelperStarted = (cwd: string, run: HelperRun): boolean =>
  record(HELPER_STARTED, cwd, run);

/** A helper was stopped. Whether a row was written; never throws. */
export const recordHelperStopped = (cwd: string, run: HelperRun): boolean =>
  record(HELPER_STOPPED, cwd, run);
