// What a session does, for the idle rule (core/procs-idle.ts): one small file
// per agent of a session family, `<state>/procs/idle/sessions/<lead>/<agent>`,
// that says `busy` while a run is in progress and `idle` after it. A file per
// agent needs no lock: a stamp is one short read or write. Only a change is
// ever read from the time in it, so a clock that jumps means nothing.
//
// A hook writes it on every event, so this module stays free of SQLite.
import fs from "node:fs";
import path from "node:path";
import { leadOf } from "./live-session";
import { processStartOf } from "./store-lock";
import { stateDir } from "./workit-paths.mjs";

export const idleDir = (env: NodeJS.ProcessEnv): string =>
  path.join(stateDir(env), "procs", "idle");

/** A name that is safe in a shell glob and never hidden; two that fold together only look busier. */
const safeName = (value: string): string =>
  value.replace(/[^A-Za-z0-9_@+-]/gu, "-").slice(0, 120) || "none";

/** Where the family of `session` (its lead and the lead's agents) leaves its stamps. */
export const activityDir = (env: NodeJS.ProcessEnv, session: string): string =>
  path.join(idleDir(env), "sessions", safeName(leadOf(session)));

const activityFile = (env: NodeJS.ProcessEnv, session: string, agent: string | null): string =>
  path.join(activityDir(env, session), agent ? `a-${safeName(agent)}` : "lead");

/** Whether the stamp says idle, so the next tool call begins a run nobody announced (a lead that woke by itself). */
export function stampedIdle(
  env: NodeJS.ProcessEnv,
  session: string,
  agent: string | null,
): boolean {
  try {
    return fs.readFileSync(activityFile(env, session, agent), "utf8").startsWith("idle");
  } catch {
    return false;
  }
}

export type Activity = {
  session: string;
  /** The subagent or child session; null for the lead itself. */
  agent: string | null;
  /** A run is in progress. */
  busy: boolean;
  /**
   * The host process that runs it (null: it cannot be told); a busy stamp of a
   * dead one does not count. A function when it takes a look at the process
   * table: then a busy stamp under a minute old stands as it is.
   */
  pid: number | (() => number | null);
};

const starts = new Map<number, string | null>();
const startOf = (pid: number): string | null => {
  if (!starts.has(pid)) starts.set(pid, processStartOf(pid));
  return starts.get(pid) ?? null;
};

/** A run's hooks, each a new process, then cost one small read. */
const FRESH_MS = 60_000;
const freshlyBusy = (file: string): boolean => {
  try {
    const [state, , , at] = fs.readFileSync(file, "utf8").split(" ");
    const age = Date.now() - Number(at);
    return state === "busy" && age >= 0 && age < FRESH_MS;
  } catch {
    return false;
  }
};

/** Write one stamp. Never throws: a session that cannot be stamped keeps its servers. */
export function stampActivity(env: NodeJS.ProcessEnv, at: Activity): void {
  try {
    const file = activityFile(env, at.session, at.agent);
    if (at.busy && typeof at.pid === "function" && freshlyBusy(file)) return;
    const pid = !at.busy ? null : typeof at.pid === "function" ? at.pid() : at.pid;
    const start = pid === null ? null : startOf(pid);
    const host = start === null ? "- -" : `${pid} ${start}`;
    const line = `${at.busy ? "busy" : "idle"} ${host} ${Date.now()}\n`;
    try {
      fs.writeFileSync(file, line, { mode: 0o600 });
    } catch {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, line, { mode: 0o600 });
    }
  } catch {
    // Nothing to say it to.
  }
}

/** What ran for `agent` is over and leaves no stamp: a background command, not an agent that may go on. */
export function dropStamp(env: NodeJS.ProcessEnv, session: string, agent: string): void {
  try {
    fs.rmSync(activityFile(env, session, agent), { force: true });
  } catch {
    // It stays busy until the host process ends.
  }
}

/** A host process started this session (again): what its earlier agents left counts no more. */
export function forgetActivity(env: NodeJS.ProcessEnv, session: string): void {
  try {
    fs.rmSync(activityDir(env, session), { recursive: true, force: true });
  } catch {
    // The stamps stay, and with them the servers.
  }
}
