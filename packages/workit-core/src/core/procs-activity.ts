// What a session does, for the idle rule (core/procs-idle.ts): one small file
// per agent of a session family, `<state>/procs/idle/sessions/<lead>/<agent>`,
// that says `busy` while a run is in progress and `idle` after it. A file per
// agent needs no lock: a stamp is one short read or write. Only a change is
// ever read from the time in it, so a clock that jumps means nothing.
//
// A hook writes it on every event, so this module stays free of SQLite.
import fs from "node:fs";
import path from "node:path";
import { activityDir, activityFile, besideOf, idleDir, WHOLE } from "./procs-stamp";
import { processStartOf } from "./store-lock";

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
    // Windows has no start time. The idle rule, which needs one for proof, is on Linux only.
    const isBare = start === null && pid !== null && process.platform !== "linux";
    const none = at.busy ? "- -" : `- ${WHOLE}`;
    const host = start !== null ? `${pid} ${start}` : isBare ? `${pid} -` : none;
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

/** `work` is over, and it is not known whose it was: whoever saw it begin is gone. */
export function dropBeside(env: NodeJS.ProcessEnv, work: string): void {
  try {
    const root = path.join(idleDir(env), "sessions");
    for (const session of fs.readdirSync(root))
      for (const name of fs.readdirSync(path.join(root, session)))
        if (name.endsWith(besideOf("", work)))
          fs.rmSync(path.join(root, session, name), { force: true });
  } catch {
    // It stays busy until the host process ends.
  }
}

/** A host process started this session (again): what its earlier agents left counts no more, but for those in `atWork`. */
export function forgetActivity(
  env: NodeJS.ProcessEnv,
  session: string,
  atWork: readonly string[],
): void {
  try {
    const dir = activityDir(env, session);
    const kept = new Set(atWork.map((agent) => path.basename(activityFile(env, session, agent))));
    if (!kept.size) fs.rmSync(dir, { recursive: true, force: true });
    else
      for (const name of fs.readdirSync(dir))
        if (!kept.has(name)) fs.rmSync(path.join(dir, name), { force: true });
  } catch {
    // The stamps stay, and with them the servers.
  }
}
