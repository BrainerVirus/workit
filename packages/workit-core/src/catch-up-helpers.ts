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
const helperIn = ({ actor: { session, agentId }, helper }: StoredRow): string | null => {
  if (!session) return null;
  if (session.includes(":")) return session;
  const agent = str(helper) ?? agentId;
  return agent ? `${session}:${agent}` : null;
};

type Sign = {
  /** `lost`: its host process ended in the middle of the run, so no event told of it. */
  state: "busy" | "idle" | "lost";
  /** The host process that runs it; null when it is not known. */
  pid: number | null;
  /** When its host last said so (epoch ms). */
  at: number;
  /** That process is alive, and its start time says that it is the same one. */
  isProven: boolean;
};

const isAlive = (pid: number, start: string): boolean => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  // Off Linux the start time costs a `ps`, or there is none: there a live pid is enough.
  return process.platform !== "linux" || processStartOf(pid) === start;
};

/** What the host last said of a helper (core/procs-activity.ts); null when it left no word. */
export const signOf = (env: NodeJS.ProcessEnv, lead: string, agent: string): Sign | null => {
  try {
    const stamp = fs.readFileSync(activityFile(env, lead, agent), "utf8");
    const [, state, host, start, at] = /^(busy|idle) (\d+|-) (.+) (\d+)\n$/u.exec(stamp) ?? [];
    if (!state) return null;
    const pid = host === "-" ? null : Number(host);
    const isLost = state === "busy" && pid !== null && !isAlive(pid, start);
    return {
      state: isLost ? "lost" : (state as "busy" | "idle"),
      pid,
      at: Number(at),
      isProven: !isLost && pid !== null && process.platform === "linux",
    };
  } catch {
    return null;
  }
};

/** What a stopped command still writes comes within this time. */
const TAIL_MS = 5_000;

/** A pid without a proof may belong to another process by now: so long, a night's run, it is believed. */
const UNPROVEN_MS = 12 * 60 * 60_000;

type Step = {
  branch: string;
  at: number;
  /** It came after the last stop of its helper; `isCut`: from a command that was cut off. */
  isLate: boolean;
  isCut: boolean;
};
type Helper = {
  steps: Step[];
  /** The branch of its worktree, where its host named one. */
  home: string | null;
  /** When it was last stopped or failed; null once it is at work again. */
  stopped: number | null;
};

/**
 * When somebody last was at work on each branch, and which helper was the
 * newest. One that is busy in a live host is at work `now`, however long its
 * command takes. Work that still runs never vanishes: a stop ends the steps of the
 * helper that was stopped, what the lead noted for it on the branch it was on,
 * and those of a helper that its host says was done there by then. Never a
 * lead's own work, nor a helper of which nothing is known. In doubt it shows.
 */
export const handsOn = (
  rows: readonly StoredRow[],
  env: NodeJS.ProcessEnv,
  /** `booted`: no process is older (epoch ms). */
  { now, booted }: { now: number; booted: number },
): ((branch: string) => { last: number; helper: string | null }) => {
  const helpers = new Map<string, Helper>();
  /** The lead's own work, and what it noted for a helper. */
  const work = new Map<string, number>();
  const notes = new Map<string, number>();
  const ended = new Map<string, number>();
  const placeOf = ({ home, steps }: Helper): string | null => home ?? steps.at(-1)?.branch ?? null;
  const end = (branch: string | null, at: number): void => {
    if (branch) ended.set(branch, Math.max(at, ended.get(branch) ?? 0));
  };
  for (const row of rows) {
    const { type, branch } = row;
    const at = Date.parse(row.at);
    if (branch && type === "fanout.worktree.created") {
      // A piece that begins anew has nobody from before.
      notes.set(branch, at);
      work.delete(branch);
      ended.delete(branch);
      for (const helper of helpers.values())
        helper.steps = helper.steps.filter((step) => step.branch !== branch);
      continue;
    }
    const id = helperIn(row);
    if (id === null) {
      if (branch) work.set(branch, at);
      continue;
    }
    const helper = helpers.get(id) ?? { steps: [], home: null, stopped: null };
    helpers.set(id, helper);
    if (type === HELPER_FAILED || type === HELPER_STOPPED) {
      helper.home = branch ?? helper.home;
      helper.stopped = at;
      for (const step of helper.steps) step.isLate = false;
      end(placeOf(helper), at);
      continue;
    }
    const by = row.by as { agentId?: unknown } | undefined;
    if (type === HELPER_TAKEN_UP && by?.agentId !== row.actor.agentId) {
      // Another one is there now.
      if (branch) notes.set(branch, at);
      continue;
    }
    if (type === HELPER_STARTED || type === HELPER_TAKEN_UP) {
      helper.stopped = null;
      helper.home = branch ?? helper.home;
    }
    const there = branch ?? (type === HELPER_STARTED ? placeOf(helper) : null);
    if (there)
      helper.steps.push({
        branch: there,
        at,
        isLate: helper.stopped !== null,
        isCut: row.result === "interrupted",
      });
  }
  const signs = new Map<string, Sign | null>();
  for (const [id, helper] of helpers) {
    const [lead, agent] = id.split(":");
    const sign = helper.steps.length ? signOf(env, lead, agent) : null;
    signs.set(id, sign);
    if (sign?.state === "lost") end(placeOf(helper), Math.max(sign.at, helper.steps.at(-1)!.at));
  }
  const isInHost = ({ pid, at, isProven }: Sign): boolean =>
    isProven || (pid !== null && at > booted && now - at <= UNPROVEN_MS);
  return (branch) => {
    const over = ended.get(branch) ?? 0;
    /** `isNow`: whatever its newest sign, it is at work. */
    const found: { helper: string | null; at: number; isNow?: boolean }[] = [];
    const note = notes.get(branch) ?? 0;
    if (note > over) found.push({ helper: null, at: note });
    found.push({ helper: null, at: work.get(branch) ?? 0 });
    for (const [id, { steps, stopped }] of helpers) {
      const sign = signs.get(id);
      const own = steps.filter((step) => step.branch === branch);
      if (!own.length || sign?.state === "lost") continue;
      const isBusy = sign?.state === "busy" && sign.at > (stopped ?? 0);
      if (isBusy) {
        found.push({
          helper: id,
          at: Math.max(sign.at, own.at(-1)!.at),
          isNow: isInHost(sign),
        });
        continue;
      }
      const isDone = sign?.state === "idle";
      const counted = own.findLast(({ at, isLate, isCut }) =>
        stopped === null
          ? !isDone || at > over
          : isLate && !isCut && !(isDone && at <= stopped + TAIL_MS),
      );
      if (counted) found.push({ helper: id, at: counted.at });
    }
    found.sort((a, b) => Number(a.isNow ?? false) - Number(b.isNow ?? false) || a.at - b.at);
    const newest = found.at(-1);
    return {
      last: newest?.isNow ? now : (newest?.at ?? 0),
      helper: found.findLast(({ helper }) => helper !== null)?.helper ?? null,
    };
  };
};
