// What a session does, for the idle rule (core/procs-idle.ts): one small file
// per agent of a session family, `<state>/procs/idle/sessions/<lead>/<agent>`,
// that says `busy` while a run is in progress and `idle` after it. A file per
// agent needs no lock and no read: a stamp is one short write. Only a change is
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

export type Activity = {
  session: string;
  /** The subagent or child session; null for the lead itself. */
  agent: string | null;
  /** A run is in progress. */
  busy: boolean;
  /** The host process that runs it; null when it cannot be told. A busy stamp of a dead one does not count. */
  pid: number | null;
};

const starts = new Map<number, string | null>();
const startOf = (pid: number): string | null => {
  if (!starts.has(pid)) starts.set(pid, processStartOf(pid));
  return starts.get(pid) ?? null;
};

/** Write one stamp. Never throws: a session that cannot be stamped keeps its servers. */
export function stampActivity(env: NodeJS.ProcessEnv, at: Activity): void {
  try {
    const dir = activityDir(env, at.session);
    const file = path.join(dir, at.agent ? `a-${safeName(at.agent)}` : "lead");
    const start = at.busy && at.pid !== null ? startOf(at.pid) : null;
    const host = start === null ? "- -" : `${at.pid} ${start}`;
    const line = `${at.busy ? "busy" : "idle"} ${host} ${Date.now()}\n`;
    try {
      fs.writeFileSync(file, line, { mode: 0o600 });
    } catch {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, line, { mode: 0o600 });
    }
  } catch {
    // Nothing to say it to.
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
