// What the catch-up knows of helpers (docs/specs/catch-up.md): those whose run
// failed and that nobody took up since, and on which branches one is at work.
// hooks/helper-failed.ts and hooks/helper-runs.ts write the rows.
import fs from "node:fs";
import { activityFile } from "./core/procs-stamp";
import { processStartOf } from "./core/store-lock";
import { str, type StoredRow } from "./ledger";

export const HELPER_FAILED = "helper.failed";
/** Its `helpers` are the failed ones that it takes up. */
export const HELPER_TAKEN_UP = "helper.taken_up";
/** A helper is at work, for the first time or again after a stop. */
export const HELPER_STARTED = "helper.started";
/** It was stopped on purpose, or its host ended: no failure. */
export const HELPER_STOPPED = "helper.stopped";
/** These say how a helper stands; none of them is work. */
export const HELPER_NOTES: ReadonlySet<string> = new Set([
  HELPER_TAKEN_UP,
  HELPER_STARTED,
  HELPER_STOPPED,
]);
/**
 * A helper with no branch never lands, and a lead may do its work without a new
 * one: nothing would ever end such a failure. Three days last over a weekend.
 */
export const HELPER_FAILED_MS = 3 * 24 * 60 * 60_000;

/** The newest failure of each helper, oldest first. */
export const failedHelpers = (rows: readonly StoredRow[], now: number): StoredRow[] => {
  const open = new Map<string, StoredRow>();
  for (const row of rows) {
    const helper = row.type === HELPER_FAILED && str(row.helper);
    if (helper) {
      open.delete(helper);
      open.set(helper, row);
    } else if (row.type === HELPER_TAKEN_UP && Array.isArray(row.helpers))
      for (const each of row.helpers) open.delete(String(each));
  }
  return [...open.values()].filter((row) => now - Date.parse(row.at) <= HELPER_FAILED_MS);
};

/** `lead:helper`, as a helper's own rows name it; null for a row of the lead. */
const helperIn = ({ actor: { session, agentId } }: StoredRow): string | null => {
  if (!session) return null;
  if (session.includes(":")) return session;
  return agentId ? `${session}:${agentId}` : null;
};

type Sign = {
  /** `lost`: its host process ended in the middle of the run, so no event told of it. */
  state: "busy" | "idle" | "lost";
  /** When its host last said so (epoch ms). */
  at: number;
};

const isAlive = (pid: number, start: string): boolean => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  // Off Linux the start time costs a `ps`: there a live pid is enough.
  return process.platform !== "linux" || processStartOf(pid) === start;
};

/** What the host last said of a helper (core/procs-activity.ts); null when it left no word. */
const signOf = (env: NodeJS.ProcessEnv, helper: string): Sign | null => {
  const [lead, agent] = helper.split(":");
  try {
    const stamp = fs.readFileSync(activityFile(env, lead, agent), "utf8");
    const [, state, pid, start, at] = /^(busy|idle) (\S+) (.+) (\d+)\n$/u.exec(stamp) ?? [];
    if (!state) return null;
    const isLost = state === "busy" && pid !== "-" && !isAlive(Number(pid), start);
    return { state: isLost ? "lost" : (state as "busy" | "idle"), at: Number(at) };
  } catch {
    return null;
  }
};

/** The steps on a branch: each helper's newest, the lead's under null, and when a helper there was last stopped. */
type Hands = { steps: Map<string | null, number>; over: number };

/**
 * When somebody at work last had a step on each branch, and which helper made
 * the newest. A stop ends what came before it on its branch, but for the steps
 * of a helper that its host still shows at work there.
 */
export const handsOn = (
  rows: readonly StoredRow[],
  env: NodeJS.ProcessEnv,
): ((branch: string) => { last: number; helper: string | null }) => {
  const branches = new Map<string, Hands>();
  const stopped = new Set<string>();
  const handsOf = (branch: string): Hands => {
    const hands = branches.get(branch) ?? { steps: new Map(), over: 0 };
    branches.set(branch, hands);
    return hands;
  };
  for (const row of rows) {
    const helper = helperIn(row);
    const at = Date.parse(row.at);
    if (row.type === HELPER_FAILED || row.type === HELPER_STOPPED) {
      if (helper) stopped.add(helper);
      if (row.branch) handsOf(row.branch);
      for (const [branch, hands] of branches)
        if (branch === row.branch || (helper && hands.steps.has(helper))) hands.over = at;
      continue;
    }
    if (helper && (row.type === HELPER_STARTED || row.type === HELPER_TAKEN_UP))
      stopped.delete(helper);
    if (!row.branch) continue;
    // A piece that begins anew has nobody from before.
    if (row.type === "fanout.worktree.created") branches.delete(row.branch);
    // What a stopped one's last command still writes is no work.
    if (helper === null || !stopped.has(helper)) handsOf(row.branch).steps.set(helper, at);
  }
  return (branch) => {
    const { steps, over } = branches.get(branch) ?? {
      steps: new Map<string | null, number>(),
      over: 0,
    };
    let end = over;
    const there = [...steps].flatMap(([helper, at]) => {
      if (helper !== null && stopped.has(helper)) return [];
      const sign = helper === null ? null : signOf(env, helper);
      if (sign?.state !== "lost") return [{ helper, at, isBusy: sign?.state === "busy" }];
      end = Math.max(end, sign.at, at);
      return [];
    });
    const counted = there
      .filter(({ at, isBusy }) => isBusy || at > end)
      .toSorted((a, b) => a.at - b.at);
    return {
      last: counted.at(-1)?.at ?? 0,
      helper: counted.findLast(({ helper }) => helper !== null)?.helper ?? null,
    };
  };
};
