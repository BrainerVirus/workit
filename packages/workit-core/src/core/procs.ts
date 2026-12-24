// The process registry (#328): long-running processes an agent started through
// `workit run --bg` (dev servers, `docker compose up`), recorded in the threads
// store (docs/specs/threads.md) with their owner, so the session that started
// one stops it at the end of its work and nobody else's process is touched.
//
// Rules (wave 9 decider rulings 1, 3, 4, A, B, C):
//   - a stop only signals a process whose leader start time still matches
//     (checked before SIGTERM and again before SIGKILL);
//   - an orphan needs proof its owner is gone: the recorded host pid is gone or
//     its start time changed; a row with no host pid is listed, never stopped;
//     a server's session can come back (OpenCode restarts), so its server also
//     has to be idle (core/procs-idle.ts) before a sweep stops it;
//   - a server or stack nobody uses, of a session that does nothing, is
//     reported or stopped by the same idle rule (`stopIdle`);
//   - a row started outside any agent session, or marked keep, is stopped only
//     by naming its id (`workit stop <id>`);
//   - a docker row's containers go with it (core/procs-docker.ts): `compose
//     down` when the start created the whole stack, else only its own ones;
//     never -v;
//   - an agent acts only on rows its own session family owns;
//   - unregistered processes are never touched.
//
// Automation browsers (ruling 5, core/browsers.ts) join as `browser` rows: a
// stop or orphan reap first scans the process table and registers each one
// whose owner is proved, so the same rules then stop it. One no session owns
// is reported, never registered or stopped.
//
// The v1 `procs` table has no column for a few facts (the host pid's start
// time, container ids, the name, the start state): each row keeps them in a
// small JSON file beside the logs, `<state>/procs/rows/<id>.json`.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appendObserved, type LedgerActor } from "../ledger";
import { openThreadsStore, type ThreadsStore } from "../store/threads/store";
import {
  readProc,
  upsertProc,
  type ProcKind,
  type ProcPatch,
  type ProcRow,
} from "../store/threads/procs";
import { scanBrowsers, type FoundBrowser } from "./browsers";
import { leadOf } from "./live-session";
import {
  parseDocker,
  describeDocker,
  runningMembers,
  sampleDocker,
  stackKey,
  stillThere,
  stopDocker,
  type DockerRunner,
  type DockerStart,
} from "./procs-docker";
import {
  groupAlive,
  identity,
  pidAlive,
  procTree,
  STOP_GRACE_MS,
  stopGroup,
  type GroupStop,
} from "./proc-tree";
import {
  blindPlan,
  endWatch,
  ensureWatcher,
  firstReport,
  idleMode,
  idleStates,
  lookAgain,
  pruneActivity,
  serverPlan,
  stackPlan,
  unwatchRow,
  watchedRows,
  watchRow,
  type IdleMode,
  type IdlePlan,
  type IdleState,
} from "./procs-idle";
import { stateDir, userHome } from "./workit-paths.mjs";
import { workspaceCleanup } from "./workspaces";

export type { ProcRow, ProcKind };

/** The name a start gets without --name: one dev server per repo and name. */
export const DEFAULT_PROC_NAME = "dev";

export const procsDir = (env: NodeJS.ProcessEnv): string => path.join(stateDir(env), "procs");
export const procLogFile = (env: NodeJS.ProcessEnv, id: string): string =>
  path.join(procsDir(env), "logs", `${id}.log`);
const extraFile = (env: NodeJS.ProcessEnv, id: string): string =>
  path.join(procsDir(env), "rows", `${id}.json`);
/** The stop channel: a request the row's supervisor polls for and acts on. */
export const stopRequestFile = (env: NodeJS.ProcessEnv, id: string): string =>
  path.join(procsDir(env), "rows", `${id}.stop`);
const sessionFileName = (session: string): string =>
  `${session.replace(/[^A-Za-z0-9_.@+-]/gu, "-").slice(0, 120) || "none"}.json`;
export const noticeFile = (env: NodeJS.ProcessEnv, session: string | null): string =>
  path.join(procsDir(env), "notices", sessionFileName(session ?? "terminal"));

/** A new registry id: short, sortable by start, safe in a path. */
export const newProcId = (now = Date.now()): string =>
  `p${now.toString(36)}${randomBytes(2).toString("hex")}`;

// ---------------------------------------------------------------------------
// per-row facts the v1 table has no column for

export type ProcState = "starting" | "refused" | "running" | "exited" | "failed";

export type ProcExtra = {
  version: 1;
  name: string;
  state: ProcState;
  /** The command as started, for `workit run --bg --restart <id>`. */
  argv: string[] | null;
  /** The host pid's start time, so a reused host pid does not keep the owner alive (ruling B). */
  hostPidStart: string | null;
  /** The `workit run --bg` that reserved the row, and its start time: the row is live before its command is. */
  starterPid: number | null;
  starterStart: string | null;
  /** The supervisor that runs the command and samples its memory. */
  supervisorPid: number | null;
  /** The supervisor's start time, so a reused supervisor pid is never taken for it. */
  supervisorStart: string | null;
  /** The signal the supervisor's own stop ended its child with (the stop channel). */
  stopSignal: "SIGTERM" | "SIGKILL" | null;
  /** Containers this start created; null when docker could not be asked before it. */
  containers: string[] | null;
  /** How the containers were started, and what it found there; null in a row from before #1248. */
  docker: DockerStart | null;
  /** Why the last stop left the containers there. */
  retry: string | null;
  /** The process taking the stack down now: a start of the same stack waits for it. */
  stopping: { pid: number; start: string | null } | null;
  /** The command's exit code once it ended on its own. */
  exitCode: number | null;
  /** A refusal or failure line, and its unblock. */
  message: string | null;
  unblock: string | null;
  /** True once the RSS notice for this process was written. */
  noticed: boolean;
  /** The other sessions `workit run --bg` handed this server to (their leads, or TERMINAL). */
  users: string[];
};
/** A person's shell as a user of a server: it leaves no stamps, so the server is never due. */
const TERMINAL = "terminal";

const blankExtra = (name: string): ProcExtra => ({
  version: 1,
  name,
  state: "starting",
  argv: null,
  hostPidStart: null,
  starterPid: null,
  starterStart: null,
  supervisorPid: null,
  supervisorStart: null,
  stopSignal: null,
  containers: [],
  docker: null,
  retry: null,
  stopping: null,
  exitCode: null,
  message: null,
  unblock: null,
  noticed: false,
  users: [],
});

export function readExtra(env: NodeJS.ProcessEnv, id: string): ProcExtra | null {
  try {
    const value = JSON.parse(fs.readFileSync(extraFile(env, id), "utf8")) as Partial<ProcExtra>;
    if (value?.version !== 1 || typeof value.name !== "string") return null;
    return { ...blankExtra(value.name), ...value };
  } catch {
    return null;
  }
}

const writeJson = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
};

/** Merge `patch` into a row's facts (created with `name` when missing). */
export function updateExtra(
  env: NodeJS.ProcessEnv,
  id: string,
  patch: Partial<ProcExtra> & { name?: string },
): ProcExtra {
  const next = { ...(readExtra(env, id) ?? blankExtra(patch.name ?? DEFAULT_PROC_NAME)), ...patch };
  writeJson(extraFile(env, id), next);
  return next;
}

// ---------------------------------------------------------------------------
// reading

export const openProcs = (env: NodeJS.ProcessEnv): ThreadsStore => openThreadsStore({ env });

export const procName = (env: NodeJS.ProcessEnv, row: ProcRow): string =>
  readExtra(env, row.id)?.name ?? DEFAULT_PROC_NAME;

/** Rows still running (not ended), oldest first. */
export function liveProcs(store: ThreadsStore): ProcRow[] {
  return store.db
    .all("SELECT id FROM procs WHERE ended_at IS NULL ORDER BY started_at, id")
    .flatMap((row) => {
      const found = readProc(store, String(row.id));
      return found ? [found] : [];
    });
}

/** Every row, newest first, bounded. */
export function recentProcs(store: ThreadsStore, limit = 50): ProcRow[] {
  return store.db
    .all("SELECT id FROM procs ORDER BY started_at DESC, id DESC LIMIT $limit", { limit })
    .flatMap((row) => {
      const found = readProc(store, String(row.id));
      return found ? [found] : [];
    });
}

/**
 * End the row `id` with `reason`. `overwrite` (a stop) replaces the reason the
 * supervisor may have written a moment before, when the signal ended its child.
 */
export const endProc = (
  store: ThreadsStore,
  id: string,
  reason: string,
  now = Date.now(),
  overwrite = false,
) =>
  upsertProc(store, id, (current) =>
    current && (current.endedAt === null || overwrite)
      ? { endedAt: current.endedAt ?? new Date(now).toISOString(), endReason: reason }
      : {},
  );

/** How long a start may take where a pid's start time cannot be read (Windows), so a reused pid never holds a name. */
const START_HOLD_MS = 60_000;

/** Whether a row with no process yet is a start in progress: its starter or its supervisor still runs. */
function starting(env: NodeJS.ProcessEnv, row: ProcRow): boolean {
  const extra = readExtra(env, row.id);
  if (extra?.state !== "starting") return false;
  const recent = Date.now() - Date.parse(row.startedAt) < START_HOLD_MS;
  return [
    [extra.starterPid, extra.starterStart] as const,
    [extra.supervisorPid, extra.supervisorStart] as const,
  ].some(([pid, start]) => {
    if (pid === null) return false;
    const who = identity(pid, start);
    return who === "same" || (who === "unknown" && recent);
  });
}

/**
 * Is the row's process still there? A docker row with containers counts as
 * running while they may be (only `workit stop` ends it). A row whose leader
 * pid now belongs to another process is not.
 */
export function rowRunning(env: NodeJS.ProcessEnv, row: ProcRow): "running" | "gone" | "reused" {
  if (row.kind === "docker") {
    const extra = readExtra(env, row.id);
    // Its record is open: containers may be there that nobody has written down yet.
    const open =
      extra?.docker?.settled === false &&
      (extra.docker.before !== null || supervisorAlive(env, row.id));
    if (open || (extra?.containers ?? [null]).length || extra?.docker?.uses.length)
      return "running";
  }
  if (row.pid === null)
    return (row.pgid !== null && groupAlive(row.pgid)) || starting(env, row) ? "running" : "gone";
  const who = identity(row.pid, row.pidStart);
  if (who === "reused") return "reused";
  if (who === "gone") return row.pgid !== null && groupAlive(row.pgid) ? "running" : "gone";
  return "running";
}

/** End rows whose process is gone; returns the rows still running. */
export function settleProcs(
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  rows: ProcRow[] = liveProcs(store),
): ProcRow[] {
  return rows.flatMap((row) => {
    if (rowRunning(env, row) === "running") return [row];
    // Looked at again under the write lock: a start may have registered its process meanwhile.
    const settled = upsertProc(store, row.id, (current) => {
      const state = current && current.endedAt === null ? rowRunning(env, current) : "running";
      if (state === "running") return {};
      return {
        endedAt: new Date().toISOString(),
        endReason: state === "reused" ? "found gone (pid reused)" : "found gone",
      };
    });
    if (settled.endedAt !== null) unwatchRow(env, row.id);
    return settled.endedAt === null ? [settled] : [];
  });
}

const inside = (child: string, parent: string): boolean => {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** Live rows started in `dir` or below it (ruling 1: the delivery end's listing). */
export const processesWithin = (store: ThreadsStore, dir: string): ProcRow[] =>
  liveProcs(store).filter((row) => inside(row.cwd, dir));

/** Thrown out of the reserving transaction: the name is taken. */
class NameTaken extends Error {
  constructor(readonly row: ProcRow) {
    super(`${row.id} already runs`);
  }
}

/**
 * Take the name `extra.name` in `row.repo` for the start `id`, before anything
 * is spawned: one transaction looks for a live server of that repo and name
 * and, when there is none, inserts the row. Returns the live one (nothing
 * reserved), or null once the name is ours. The row has no pid until its
 * supervisor starts the command, and is live only while this process or that
 * supervisor runs, so a start that dies holds nothing.
 */
export function reserveServer(
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  id: string,
  row: ProcPatch & Pick<ProcRow, "repo" | "cwd" | "cmd" | "kind">,
  extra: Partial<ProcExtra> & { name: string },
): ProcRow | null {
  const holders = () =>
    liveProcs(store).filter(
      (held) =>
        held.repo === row.repo && held.kind !== "docker" && procName(env, held) === extra.name,
    );
  // Dead rows end first, in their own transactions.
  const live = settleProcs(store, env, holders())[0];
  if (live) return live;
  try {
    upsertProc(store, id, () => {
      const [held] = holders();
      // Taken since the look above; one that died since is ended by the next look.
      if (held) throw new NameTaken(held);
      updateExtra(env, id, {
        ...extra,
        state: "starting",
        starterPid: process.pid,
        starterStart: procTree.start(process.pid),
      });
      return { ...row, startedAt: new Date().toISOString() };
    });
    return null;
  } catch (error) {
    if (error instanceof NameTaken) return error.row;
    throw error;
  }
}

/**
 * The live row of the stack that `argv` starts again (`up -d` after a changed
 * file) in the same place by the same session family, its earlier command
 * ended; that row is refreshed instead of a second one. Null: a new row.
 */
export function stackRow(
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  argv: string[],
  cwd: string,
  session: string | null,
): ProcRow | null {
  const start = describeDocker(argv, env);
  const key = start && stackKey(start, cwd);
  if (!key) return null;
  return (
    liveProcs(store).find((row) => {
      if (row.kind !== "docker" || !(session ? ownsRow(session, row) : isTerminalRow(row)))
        return false;
      const extra = readExtra(env, row.id);
      return (
        !!extra?.docker &&
        (extra.exitCode !== null || !supervisorAlive(env, row.id)) &&
        stackKey(extra.docker, row.cwd) === key
      );
    }) ?? null
  );
}

/** `session` (null: a terminal) was handed the running server `row` of somebody else: it uses it too. */
export function shareRow(
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  row: ProcRow,
  session: string | null,
): void {
  if (session !== null && ownsRow(session, row)) return;
  store.write(() => {
    const users = readExtra(env, row.id)?.users ?? [];
    updateExtra(env, row.id, {
      users: [...new Set([...users, session === null ? TERMINAL : leadOf(session)])],
    });
  });
}

/** The leads of the sessions that use `row`: its own first. */
const usersOf = (env: NodeJS.ProcessEnv, row: ProcRow): string[] => [
  leadOf(row.session ?? row.id),
  ...(readExtra(env, row.id)?.users ?? []),
];

/** Another live docker row of `project`: `match` says which. */
const otherStart = (
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  id: string,
  match: (row: ProcRow, extra: ProcExtra) => boolean,
): ProcRow | undefined =>
  liveProcs(store).find((row) => {
    if (row.kind !== "docker" || row.id === id) return false;
    const extra = readExtra(env, row.id);
    return !!extra && match(row, extra);
  });

/**
 * Wait until no other row's stop is taking `project` down (its process gone
 * counts as done), so a start never loses containers to a `down` that began
 * before it. The start has written its own record by then, and a stop looks
 * for one after it wrote `stopping`: one of the two always sees the other.
 */
export async function awaitStackStop(
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  id: string,
  project: string | null,
): Promise<void> {
  if (project === null) return;
  const deadline = procTree.now() + procsDeps.dockerMs;
  while (
    procTree.now() < deadline &&
    otherStart(
      store,
      env,
      id,
      (_, extra) =>
        extra.docker?.project === project &&
        extra.stopping !== null &&
        ["same", "unknown"].includes(identity(extra.stopping.pid, extra.stopping.start)),
    )
  )
    await procTree.sleep(200);
}

/**
 * Look at the containers of the open row `id` and write them down. One that
 * took the place of another row's container (this start recreated it) goes to
 * that row: starting a stack again does not take it from whoever made it.
 * False when docker could not be asked.
 */
export function recordContainers(
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  at: { id: string; cwd: string; last?: boolean; timeoutMs?: number },
): boolean {
  const extra = readExtra(env, at.id);
  if (!extra?.docker) return true;
  const seen = sampleDocker(procsDeps.docker, extra.docker, extra.containers ?? [], { ...at, env });
  if (!seen) return false;
  store.write(() => {
    updateExtra(env, at.id, { containers: seen.containers, docker: seen.start });
    for (const { from, to } of seen.replaced) {
      const maker = otherStart(
        store,
        env,
        at.id,
        (_, other) => !!other.docker && from.every((id) => other.containers?.includes(id)),
      );
      const known = maker && readExtra(env, maker.id)?.containers;
      if (known) updateExtra(env, maker.id, { containers: [...new Set([...known, ...to])] });
    }
  });
  return true;
}

/**
 * The supervisor takes over the start `id`, in one transaction with the look
 * of any other start: false when its reservation was ended meanwhile (stopped,
 * or its starter died and another start took the name).
 */
export const claimStart = (store: ThreadsStore, env: NodeJS.ProcessEnv, id: string): boolean =>
  store.write(() => {
    const row = readProc(store, id);
    if (row && row.endedAt !== null) return false;
    updateExtra(env, id, {
      supervisorPid: process.pid,
      supervisorStart: procTree.start(process.pid),
    });
    return true;
  });

/** End the reservation `id` of a start that failed; a row whose command runs is left alone. */
export const dropStart = (store: ThreadsStore, id: string, reason: string): void => {
  if (!readProc(store, id)) return;
  upsertProc(store, id, (current) =>
    current?.endedAt === null && current.pid === null
      ? { endedAt: new Date().toISOString(), endReason: reason }
      : {},
  );
};

/** A compose `up` and a `run` of docker, podman or nerdctl start containers. */
export const procKind = (argv: readonly string[]): ProcKind =>
  parseDocker(argv) ? "docker" : "server";

// ---------------------------------------------------------------------------
// ownership

/** orphanReason's answer for a row with no host pid to check. */
export const UNKNOWN_OWNER = "unknown";

/**
 * Why `row`'s owner is gone, or null while it lives (ruling B). Never by
 * heartbeat age: only the recorded host pid gone or now another process.
 * `unknown` when there is no host pid to check (Windows, a row from a shell
 * with no host): such a row is listed, never stopped automatically.
 */
export function orphanReason(env: NodeJS.ProcessEnv, row: ProcRow): string | null {
  if (row.hostPid === null) return UNKNOWN_OWNER;
  if (!pidAlive(row.hostPid)) return `its owner's host process ${row.hostPid} is gone`;
  const recorded = readExtra(env, row.id)?.hostPidStart ?? null;
  if (recorded === null) return null;
  const now = procTree.start(row.hostPid);
  if (now !== null && now !== recorded)
    return `its owner's host pid ${row.hostPid} now belongs to another process`;
  return null;
}

/**
 * Why a sweep names a docker row, or null. It never takes containers down: a
 * host that is gone, or a stop left undone, does not prove that the session
 * will not come back.
 */
function dockerOrphan(env: NodeJS.ProcessEnv, row: ProcRow): string | null {
  const retry = readExtra(env, row.id)?.retry;
  if (retry) return `its stop was not done (${retry}): \`workit stop ${row.id}\` tries again`;
  const gone = orphanReason(env, row);
  if (gone === null) return null;
  const host = gone === UNKNOWN_OWNER ? "its owner's host pid is unknown" : gone;
  return `${host}, but its session can come back, so its containers stay: \`workit stop ${row.id}\` stops them`;
}

const stackNote = (env: NodeJS.ProcessEnv, row: ProcRow): string | null =>
  row.kind !== "docker" ||
  (orphanReason(env, row) === UNKNOWN_OWNER && !readExtra(env, row.id)?.retry)
    ? null
    : dockerOrphan(env, row);

const span = (seconds: number): string => {
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};
const unusedFor = (state: IdleState): string =>
  `nobody used it for ${span(state.unused)} and its session did nothing for ${span(state.idle)}`;

/** What the idle rule sees of a row: due, or why it cannot tell. */
function idleNote(env: NodeJS.ProcessEnv, row: ProcRow): string | null {
  const mode = idleMode(env);
  if (mode === "off" || !idleKind(row) || row.keep) return null;
  const blind = (why: string) =>
    `cannot tell whether it is used (${why}), so it is never stopped as idle`;
  if (procTree.platform !== "linux") return blind("Workit sees that on Linux only");
  const state = idleStates(env)?.get(row.id);
  if (state?.blind) return blind(state.blind);
  if (!state?.due) return null;
  return `${unusedFor(state)}: ${mode === "on" ? "it is about to be stopped" : "it would have been stopped"}, \`workit stop ${row.id}\``;
}

/** What `workit ps` adds to a session's row: a stack nothing will stop by itself, and the idle rule's word. */
export const dockerNote = (env: NodeJS.ProcessEnv, row: ProcRow): string | null =>
  row.endedAt !== null || isTerminalRow(row)
    ? null
    : [stackNote(env, row), idleNote(env, row)].filter(Boolean).join("; ") || null;

/** A row started with no agent session (a plain terminal): only `workit stop <id>` stops it. */
export const isTerminalRow = (row: ProcRow): boolean => row.host === null;

/** Does `caller` (an agent session) own `row`: the same session, or the same lead? */
export const ownsRow = (caller: string, row: ProcRow): boolean =>
  row.session === caller ||
  (row.lead ?? (row.session ? leadOf(row.session) : null)) === leadOf(caller);

// ---------------------------------------------------------------------------
// automation browsers

/** The name a browser row gets. */
export const BROWSER_PROC_NAME = "browser";

/**
 * Where a browser row lives: its own cwd when that is in its owner's checkout,
 * else the owner's checkout (so the stop's ledger row lands in that repo),
 * else its own cwd or the home dir.
 */
const browserCwd = (browser: FoundBrowser, env: NodeJS.ProcessEnv): string => {
  const checkout = browser.owner?.checkout ?? null;
  if (browser.cwd && checkout && inside(browser.cwd, checkout)) return browser.cwd;
  return checkout ?? browser.cwd ?? userHome(env);
};

/**
 * Register every automation browser whose owner is proved (a row of kind
 * `browser`, once per process) and return the ones no session owns: those
 * are reported, never stopped.
 */
export function adoptBrowsers(
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  now = Date.now(),
): SkippedProc[] {
  const scan = scanBrowsers(env);
  const known = new Set(
    liveProcs(store)
      .filter((row) => row.kind === "browser")
      .map((row) => `${row.pid}\0${row.pidStart}`),
  );
  const unowned: SkippedProc[] = [];
  for (const browser of scan.browsers) {
    const { owner } = browser;
    if (!owner) {
      unowned.push({
        id: `pid:${browser.pid}`,
        cmd: browser.cmd,
        reason:
          "an automation browser no session is proved to own (by its environment or its host process): reported, never stopped",
      });
      continue;
    }
    const pidStart = procTree.start(browser.pid);
    if (known.has(`${browser.pid}\0${pidStart}`)) continue;
    const id = newProcId(now);
    updateExtra(env, id, {
      name: BROWSER_PROC_NAME,
      state: "running",
      hostPidStart: owner.hostPidStart,
    });
    upsertProc(store, id, () => ({
      session: owner.session,
      lead: owner.session ? leadOf(owner.session) : null,
      host: owner.host,
      hostPid: owner.hostPid,
      cwd: browserCwd(browser, env),
      pgid: browser.pgid,
      pid: browser.pid,
      pidStart,
      cmd: browser.cmd,
      kind: "browser",
      port: browser.port,
      startedAt: new Date(now).toISOString(),
    }));
    known.add(`${browser.pid}\0${pidStart}`);
  }
  return unowned;
}

// ---------------------------------------------------------------------------
// stopping

export type StopContext = {
  env: NodeJS.ProcessEnv;
  actor: LedgerActor;
  /** An agent session acting: rows another session family owns are skipped (ruling A). Null: a person at a terminal. */
  caller: string | null;
  graceMs?: number;
  store?: ThreadsStore;
  now?: () => number;
  /** Rows the same call stops too: they do not keep each other's containers. */
  together?: ReadonlySet<string>;
};

export type StoppedProc = {
  id: string;
  cmd: string;
  cwd: string;
  /** `cancelled`: it was still starting, and its command does not run on. */
  outcome: "stopped" | "cancelled" | "gone" | "reused";
  signal: "SIGTERM" | "SIGKILL" | null;
  containers: string[];
  /** Docker rows: why the stack was not taken down, or what stays. */
  notes: string[];
  /** The ledger row, or why it was not written. */
  recorded: { id: string } | { error: string };
};

export type SkippedProc = {
  id: string;
  cmd: string;
  reason: string;
  /** Left on purpose (another session uses it): no failure. */
  left?: true;
};

export type StopReport = {
  stopped: StoppedProc[];
  skipped: SkippedProc[];
  failed: SkippedProc[];
};

/** How the registry runs docker; tests swap it for a fake. */
export const procsDeps = {
  docker: ((args, { command = "docker", cwd, env, timeoutMs } = {}) => {
    const run = spawnSync(command, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: timeoutMs ?? 60_000,
      // A client that hangs may ignore SIGTERM too, and spawnSync waits for its exit.
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    return {
      status: run.error ? null : run.status,
      stdout: run.stdout ?? "",
      stderr: run.stderr || (run.error?.message ?? ""),
      timedOut: !!run.error && "code" in run.error && run.error.code === "ETIMEDOUT",
    };
  }) as DockerRunner,
  /** How long all docker calls of one stop may take together. */
  dockerMs: 60_000,
  graceMs: STOP_GRACE_MS,
  /**
   * How a stop reaches the process: `auto` signals the group itself on POSIX
   * and asks the supervisor on Windows (ruling C); `supervisor` always asks the
   * supervisor (tests drive the Windows path on any platform with it).
   */
  stopVia: "auto" as "auto" | "supervisor",
  /** How long a stop waits for the supervisor's answer past the grace. */
  answerMs: 5_000,
};

export type StopRequest = { version: 1; reason: string; graceMs: number; at: string };

/** Whether the row's supervisor still runs: its pid alive and, where readable, the same start time. */
export function supervisorAlive(env: NodeJS.ProcessEnv, id: string): boolean {
  const extra = readExtra(env, id);
  if (!extra?.supervisorPid) return false;
  const who = identity(extra.supervisorPid, extra.supervisorStart);
  return who === "same" || who === "unknown";
}

/**
 * Stop through the supervisor that holds the child (ruling C; the only stop
 * on Windows): write a stop request it polls for, and wait for the row's
 * process to end. With the supervisor gone the stop is report-only: nothing
 * is signalled, so a pid another process took is never touched.
 */
export async function stopViaSupervisor(
  env: NodeJS.ProcessEnv,
  row: ProcRow,
  reason: string,
  graceMs: number,
): Promise<GroupStop> {
  if (!supervisorAlive(env, row.id))
    return {
      outcome: "refused",
      detail:
        "its supervisor is gone, so Workit cannot prove which process is its child: report only, nothing signalled",
    };
  const request: StopRequest = { version: 1, reason, graceMs, at: new Date().toISOString() };
  writeJson(stopRequestFile(env, row.id), request);
  const deadline = procTree.now() + graceMs + procsDeps.answerMs;
  while (procTree.now() < deadline) {
    const extra = readExtra(env, row.id);
    if (extra?.state === "exited" || extra?.state === "failed")
      return extra.stopSignal
        ? { outcome: "stopped", signal: extra.stopSignal }
        : { outcome: "gone" };
    if (!supervisorAlive(env, row.id)) break;
    await procTree.sleep(100);
  }
  try {
    fs.rmSync(stopRequestFile(env, row.id), { force: true });
  } catch {
    // the supervisor took it meanwhile
  }
  const extra = readExtra(env, row.id);
  if (extra?.state === "exited")
    return extra.stopSignal
      ? { outcome: "stopped", signal: extra.stopSignal }
      : { outcome: "gone" };
  return {
    outcome: "refused",
    detail: supervisorAlive(env, row.id)
      ? `its supervisor did not confirm the stop within ${Math.round((graceMs + procsDeps.answerMs) / 1000)} s`
      : "its supervisor ended without confirming the stop: report only",
  };
}

/** Run `fn` on the context's store, or on one opened (and closed once `fn` settles) for it. */
const withStore = async <T>(
  context: Pick<StopContext, "store" | "env">,
  fn: (store: ThreadsStore) => Promise<T>,
): Promise<T> => {
  if (context.store) return fn(context.store);
  const store = openProcs(context.env);
  try {
    return await fn(store);
  } finally {
    store.close();
  }
};

/** Wait until the supervisor of the ended start `id` has seen that and ended a command it had spawned. */
async function startEnded(env: NodeJS.ProcessEnv, id: string, graceMs: number): Promise<void> {
  const deadline = procTree.now() + graceMs + procsDeps.answerMs;
  while (
    procTree.now() < deadline &&
    readExtra(env, id)?.state === "starting" &&
    supervisorAlive(env, id)
  )
    await procTree.sleep(50);
}

/**
 * End the client of a docker row at once. No SIGTERM: on one, an attached
 * `compose up` stops the whole project, also what ran before it. Its
 * containers are stopped by the registry afterwards.
 */
function killClient(row: ProcRow): GroupStop {
  const who = row.pid === null ? "gone" : identity(row.pid, row.pidStart);
  if (who === "reused") return { outcome: "reused" };
  if (row.pgid === null || (who === "gone" && !groupAlive(row.pgid))) return { outcome: "gone" };
  try {
    procTree.kill(-row.pgid, "SIGKILL");
    return { outcome: "stopped", signal: "SIGKILL" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return { outcome: "gone" };
    return { outcome: "refused", detail: (error as Error).message };
  }
}

/** The other live start that uses what `row` made, or is starting the same stack now; null when none does. */
function usedBy(
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  row: ProcRow,
  made: readonly string[],
  project: string | null,
  together: ReadonlySet<string> | undefined,
): string | null {
  let how = "";
  const other = otherStart(store, env, row.id, (candidate, extra) => {
    if (together?.has(candidate.id)) return false;
    const { docker } = extra;
    if ([...(extra.containers ?? []), ...(docker?.uses ?? [])].some((id) => made.includes(id)))
      how = "uses its containers";
    else if (
      project !== null &&
      docker?.project === project &&
      !docker.settled &&
      supervisorAlive(env, candidate.id)
    )
      how = "is starting the same stack";
    else return false;
    return true;
  });
  return other
    ? `${other.id} of ${other.session ? `session ${other.session}` : "a terminal"} ${how}, so they stay`
    : null;
}

/** Take away the containers of a docker row whose client has ended. */
function stopContainers(
  store: ThreadsStore,
  row: ProcRow,
  env: NodeJS.ProcessEnv,
  together: ReadonlySet<string> | undefined,
): { failed: string | null; left?: true; notes: string[]; containers: string[] } {
  const deadline = Date.now() + procsDeps.dockerMs;
  const unasked = "docker could not be asked for its containers";
  const notes: string[] = [];
  let extra = readExtra(env, row.id);
  if (extra?.docker && !extra.docker.settled && extra.docker.before) {
    // Only while its supervisor runs: what appeared since is somebody else's.
    if (supervisorAlive(env, row.id)) {
      const at = { id: row.id, cwd: row.cwd, last: true, timeoutMs: procsDeps.dockerMs };
      if (!recordContainers(store, env, at)) return { failed: unasked, notes, containers: [] };
      extra = readExtra(env, row.id);
    } else
      notes.push(
        `its start was cut off before its containers were written down: look for others with \`docker ps -a${extra.docker.project ? ` --filter label=com.docker.compose.project=${extra.docker.project}` : ""}\``,
      );
  }
  const containers = extra?.containers ?? null;
  if (containers === null) {
    const why =
      "docker could not be asked at its start: its containers are not known, none touched";
    return { failed: null, notes: [why], containers: [] };
  }
  // A row from before #1248 has only ids that ran after its start: stopped, never removed.
  const start = extra?.docker ?? {
    engine: ["docker"],
    compose: null,
    env: {},
    project: null,
    before: null,
    uses: [],
    networks: [],
    volumes: [],
    settled: true,
    ports: [],
  };
  if (!containers.length && !start.uses.length && !start.networks.length)
    return { failed: null, notes, containers };
  updateExtra(env, row.id, {
    stopping: { pid: process.pid, start: procTree.start(process.pid) },
  });
  try {
    const user = usedBy(store, env, row, containers, start.project, together);
    if (user && containers.length) return { failed: user, left: true, notes, containers };
    const done = stopDocker(procsDeps.docker, start, containers, {
      cwd: row.cwd,
      env,
      timeoutMs: Math.max(1, deadline - Date.now()),
      remove: !!extra?.docker,
    });
    if (extra?.docker) updateExtra(env, row.id, { docker: { ...start, volumes: done.volumes } });
    return { failed: done.failed, notes: [...notes, ...done.notes], containers };
  } finally {
    updateExtra(env, row.id, { stopping: null });
  }
}

/** Stop one row (no ownership or keep check: the caller made it) and record proc.stopped. */
export async function stopProc(
  store: ThreadsStore,
  read: ProcRow,
  reason: string,
  context: StopContext,
): Promise<StoppedProc | SkippedProc> {
  let row = read;
  let cancelled = false;
  if (row.pid === null && row.pgid === null && row.kind !== "docker") {
    // Still starting when it was read. In one transaction: end it while it has
    // no process, or see the one its supervisor registered meanwhile.
    row = upsertProc(store, row.id, (current) =>
      current?.endedAt === null && current.pid === null
        ? { endedAt: new Date(context.now?.() ?? Date.now()).toISOString(), endReason: reason }
        : {},
    );
    cancelled = row.pid === null;
    if (cancelled) await startEnded(context.env, row.id, context.graceMs ?? procsDeps.graceMs);
  }
  const extra = readExtra(context.env, row.id);
  const docker = row.kind === "docker";
  // `docker run` passes SIGTERM on to its own container only; compose to the whole project.
  const atOnce = docker && (extra?.containers !== null || !!extra.docker?.compose);
  const graceMs = atOnce ? 0 : (context.graceMs ?? procsDeps.graceMs);
  // A browser has no supervisor: it is signalled itself (its group only when it leads one).
  const viaSupervisor =
    (procsDeps.stopVia === "supervisor" || procTree.platform === "win32") &&
    row.kind !== "browser" &&
    // A detached start (`up -d`): its command ended on its own, and its supervisor with it.
    !(docker && extra?.exitCode != null) &&
    (row.pid !== null || row.pgid !== null);
  const result = viaSupervisor
    ? await stopViaSupervisor(context.env, row, reason, graceMs)
    : atOnce
      ? killClient(row)
      : await stopGroup(
          {
            pid: row.pid,
            pgid: row.pgid,
            pidStart: row.pidStart,
            group: row.kind !== "browser" || row.pgid !== null,
          },
          graceMs,
        );
  const { failed, left, notes, containers } = docker
    ? stopContainers(store, row, context.env, context.together)
    : { failed: null, left: undefined, notes: [], containers: [] };
  if (failed !== null) {
    // The row stays, listed with its `workit stop <id>`.
    if (reason !== "restart") updateExtra(context.env, row.id, { retry: failed });
    return {
      id: row.id,
      cmd: row.cmd,
      reason: [failed, ...notes].join("; "),
      ...(left ? { left } : {}),
    };
  }
  if (result.outcome === "refused") {
    // Its containers are gone: from here only its client keeps the row.
    if (docker) updateExtra(context.env, row.id, { containers: [], docker: null });
    return { id: row.id, cmd: row.cmd, reason: result.detail };
  }
  const signal = result.outcome === "stopped" ? result.signal : null;
  const outcome = cancelled ? "cancelled" : result.outcome;
  const endReason =
    result.outcome === "reused" ? `${reason} (pid reused: nothing signalled)` : reason;
  endProc(store, row.id, endReason, context.now?.() ?? Date.now(), true);
  unwatchRow(context.env, row.id);
  const row2 = appendObserved(row.cwd, {
    type: "proc.stopped",
    actor: context.actor,
    proc: row.id,
    cmd: row.cmd,
    kind: row.kind,
    pid: row.pid,
    owner: row.session,
    reason,
    outcome,
    signal,
    containers,
    ...(notes.length ? { notes } : {}),
  });
  return {
    id: row.id,
    cmd: row.cmd,
    cwd: row.cwd,
    outcome,
    signal,
    containers,
    notes,
    recorded: row2.ok ? { id: String(row2.value.id) } : { error: row2.error },
  };
}

export type StopFilter = {
  /** Rows named by id: stopped even when kept or started from a terminal (rulings 1 and 3). */
  ids?: readonly string[];
  /** Rows of this session and its workers. */
  session?: string;
  /** Rows started in this directory or below it. */
  within?: string;
  /** Rows started in these directories (nested worktrees) are left out. */
  except?: readonly string[];
};

const isStopped = (value: StoppedProc | SkippedProc): value is StoppedProc => "outcome" in value;

/** Why the workspace keeps `row` running (`cleanup: keep`), or null; one read per cwd. */
const workspaceKeeps = (): ((row: ProcRow) => string | null) => {
  const seen = new Map<string, string | null>();
  return (row) => {
    if (!seen.has(row.cwd)) {
      const setting = workspaceCleanup(row.cwd);
      seen.set(
        row.cwd,
        setting.mode === "keep"
          ? `kept: workspace cleanup keep${setting.from ? ` (${setting.from})` : ""}${setting.invalid === undefined ? "" : `, read from the unknown value ${JSON.stringify(setting.invalid)}`}`
          : null,
      );
    }
    return seen.get(row.cwd) ?? null;
  };
};

/**
 * Split the live rows a filter by session or directory selects into the ones
 * `caller` may stop and the ones it leaves running, saying why: kept by a
 * decision or by workspace `cleanup: keep`, started outside an agent session,
 * or owned by another session family.
 */
function selectForStop(
  live: ProcRow[],
  filter: Omit<StopFilter, "ids">,
  caller: string | null,
): { rows: ProcRow[]; skipped: SkippedProc[] } {
  const skipped: SkippedProc[] = [];
  const kept = workspaceKeeps();
  const rows = live
    .filter(
      (row) =>
        (filter.session === undefined ||
          row.session === filter.session ||
          row.lead === leadOf(filter.session)) &&
        (filter.within === undefined || inside(row.cwd, filter.within)) &&
        !filter.except?.some((dir) => inside(row.cwd, dir)),
    )
    .filter((row) => {
      const skip = (reason: string): false => {
        skipped.push({ id: row.id, cmd: row.cmd, reason });
        return false;
      };
      if (row.keep)
        return skip(
          `kept${row.keepRef ? ` (${row.keepRef})` : ""}: only \`workit stop ${row.id}\` stops it`,
        );
      if (isTerminalRow(row))
        return skip(`started outside an agent session: only \`workit stop ${row.id}\` stops it`);
      const workspace = kept(row);
      if (workspace) return skip(`${workspace}: only \`workit stop ${row.id}\` stops it`);
      if (caller !== null && !ownsRow(caller, row))
        return skip(
          `owned by session ${row.session ?? "(none)"}, not this one: its owner or a person stops it`,
        );
      return true;
    });
  return { rows, skipped };
}

/**
 * The registered processes running in `dir` or below it that a stop by the
 * context's caller would leave running, with why. Nothing is stopped; the
 * delivery end keeps a worktree any of these runs in (ruling 1).
 */
export function heldWithin(
  dir: string,
  context: Pick<StopContext, "env" | "caller" | "store"> & { except?: readonly string[] },
): SkippedProc[] {
  const read = (store: ThreadsStore) =>
    selectForStop(
      settleProcs(store, context.env),
      { within: dir, except: context.except },
      context.caller,
    ).skipped;
  if (context.store) return read(context.store);
  const store = openProcs(context.env);
  try {
    return read(store);
  } finally {
    store.close();
  }
}

/**
 * Stop the registered processes `filter` selects, recording each stop.
 * A filter by session or directory skips kept rows (by a decision or by
 * workspace `cleanup: keep`) and rows started outside an agent session,
 * saying why; ids name rows to stop regardless. An agent caller never stops
 * another session family's row.
 */
export async function stopProcesses(
  filter: StopFilter,
  reason: string,
  context: StopContext,
): Promise<StopReport> {
  const report: StopReport = { stopped: [], skipped: [], failed: [] };
  return withStore(context, async (store) => {
    if (!filter.ids?.length) adoptBrowsers(store, context.env, context.now?.());
    const live = settleProcs(store, context.env);
    let rows: ProcRow[];
    if (filter.ids?.length) {
      rows = [];
      for (const id of filter.ids) {
        const row = live.find((candidate) => candidate.id === id);
        if (!row) {
          const ended = readProc(store, id);
          report.skipped.push({
            id,
            cmd: ended?.cmd ?? "",
            reason: ended
              ? `already ended ${ended.endedAt} (${ended.endReason ?? "no reason"})`
              : "no such registered process",
          });
        } else if (context.caller !== null && !ownsRow(context.caller, row))
          report.skipped.push({
            id: row.id,
            cmd: row.cmd,
            reason: `owned by session ${row.session ?? "(none)"}, not this one: its owner or a person stops it`,
          });
        else rows.push(row);
      }
    } else {
      const selected = selectForStop(live, filter, context.caller);
      rows = selected.rows;
      report.skipped.push(...selected.skipped);
    }
    const together = new Set(rows.map((row) => row.id));
    for (const row of rows) {
      const outcome = await stopProc(store, row, reason, { ...context, together });
      if (isStopped(outcome)) report.stopped.push(outcome);
      else report[outcome.left ? "skipped" : "failed"].push(outcome);
    }
    return report;
  });
}

// ---------------------------------------------------------------------------
// the idle rule

/** The rows the idle rule is about: servers and stacks, no browser. */
const idleKind = (row: ProcRow): boolean => row.kind !== "browser";

function idlePlan(env: NodeJS.ProcessEnv, row: ProcRow): IdlePlan {
  if (row.session === null) return blindPlan("its session is not known");
  if (row.kind !== "docker") return serverPlan(row.pgid);
  const extra = readExtra(env, row.id);
  if (!extra?.docker || !extra.containers)
    return blindPlan("its containers are not known", extra?.state === "starting");
  if (!extra.docker.settled) return blindPlan("it is still starting", true);
  const ids = [...extra.containers, ...extra.docker.uses];
  const members = runningMembers(procsDeps.docker, extra.docker, ids, env);
  return members ? stackPlan(members) : blindPlan("docker could not be asked", true);
}

/**
 * Bring what the watcher looks at up to date with the live rows, and start it
 * when there is something to watch. Kept rows and rows from a terminal are not
 * watched: the rule never stops them.
 */
export function watchIdle(store: ThreadsStore, env: NodeJS.ProcessEnv): void {
  if (procTree.platform !== "linux") return;
  if (idleMode(env) === "off") return endWatch(env);
  const kept = workspaceKeeps();
  const live = settleProcs(store, env).filter((row) => idleKind(row) && !isTerminalRow(row));
  const rows = live.filter((row) => !row.keep && kept(row) === null);
  for (const id of watchedRows(env)) if (!rows.some((row) => row.id === id)) unwatchRow(env, id);
  for (const row of rows)
    watchRow(env, row.id, {
      sessions: usersOf(env, row),
      log: row.kind === "docker" ? null : procLogFile(env, row.id),
      plan: idlePlan(env, row),
    });
  pruneActivity(
    env,
    live.flatMap((row) => usersOf(env, row)),
  );
  ensureWatcher(env);
}

/** The rows that are due, read again now: a row whose ports changed starts its count again. */
function dueNow(store: ThreadsStore, env: NodeJS.ProcessEnv): Map<string, IdleState> {
  const seen = idleStates(env);
  if (![...(seen?.values() ?? [])].some((state) => state.due)) return new Map();
  watchIdle(store, env);
  return new Map([...lookAgain(env)].filter(([id, state]) => state.due && seen?.get(id)?.due));
}

export type IdleReport = StopReport & {
  mode: IdleMode;
  /** Rows that are due: stopped when the mode is `on`, else only named. */
  due: Array<{ id: string; cmd: string; reason: string }>;
};

/**
 * What the watcher runs once a row is due or changed: look again, then stop it
 * (`idleServers: on`) or only say so (`report`), and tell its session.
 */
export async function stopIdle(context: StopContext): Promise<IdleReport> {
  const { env } = context;
  const mode = idleMode(env);
  const report: IdleReport = { mode, due: [], stopped: [], skipped: [], failed: [] };
  return withStore(context, async (store) => {
    const due = dueNow(store, env);
    // Nothing was due: what changed is read all the same.
    if (!due.size) watchIdle(store, env);
    const rows = liveProcs(store).filter((row) => due.has(row.id));
    for (const row of rows)
      report.due.push({ id: row.id, cmd: row.cmd, reason: unusedFor(due.get(row.id)!) });
    if (!rows.length || mode === "off") return report;
    if (mode === "report") {
      for (const row of rows) {
        const state = due.get(row.id)!;
        if (firstReport(env, state))
          writeIdleNotice(
            env,
            row,
            `${unusedFor(state)}. Workit left it running. Not needed any more: \`workit stop ${row.id}\`.`,
          );
      }
      return report;
    }
    const done = await stopProcesses({ ids: rows.map((row) => row.id) }, "idle", {
      ...context,
      caller: null,
      store,
    });
    for (const row of rows)
      if (done.stopped.some((entry) => entry.id === row.id))
        writeIdleNotice(
          env,
          row,
          `stopped, because ${unusedFor(due.get(row.id)!)}. Start it again: \`workit run --bg --restart ${row.id}\`.`,
        );
    return { ...report, ...done };
  });
}

export type OrphanReport = StopReport & {
  /** Rows whose owner is gone (stopped too when applied). */
  orphans: Array<{ id: string; cmd: string; reason: string }>;
  /** Rows with no host pid to prove anything, servers whose session can come back, and automation browsers no session owns (`pid:<pid>`): listed, never stopped. */
  unknown: SkippedProc[];
  apply: boolean;
};

/** Docker answers, and nothing the row made or used is there any more: only the row is left. */
function containersGone(env: NodeJS.ProcessEnv, row: ProcRow): boolean {
  const { docker, containers, retry } = readExtra(env, row.id) ?? {};
  // A stop left undone may still have a network to remove and volumes to name.
  if (!docker?.settled || !containers || retry) return false;
  const ids = [...containers, ...docker.uses];
  return stillThere(procsDeps.docker, docker, ids, env)?.length === 0;
}

/**
 * Find registered processes whose owner is gone (ruling B) and, with
 * `apply`, stop them with reason `orphan`; containers are only listed
 * (`dockerOrphan`), and so is a server until it is idle too: its host may have
 * restarted, with its session about to go on. Kept rows (by a decision or by
 * workspace `cleanup: keep`) and rows started outside an agent session are
 * reported and left running.
 */
export async function reapOrphans(
  context: StopContext & { apply?: boolean; reason?: string },
): Promise<OrphanReport> {
  const apply = context.apply ?? true;
  const report: OrphanReport = {
    stopped: [],
    skipped: [],
    failed: [],
    orphans: [],
    unknown: [],
    apply,
  };
  return withStore(context, async (store) => {
    report.unknown.push(...adoptBrowsers(store, context.env, context.now?.()));
    const kept = workspaceKeeps();
    const due = dueNow(store, context.env);
    // After a restart of the machine or an upgrade, the rows have no watcher yet.
    if (apply) watchIdle(store, context.env);
    for (const row of settleProcs(store, context.env)) {
      if (isTerminalRow(row)) {
        report.skipped.push({
          id: row.id,
          cmd: row.cmd,
          reason: `started outside an agent session: only \`workit stop ${row.id}\` stops it`,
        });
        continue;
      }
      if (row.kind === "docker") {
        const listed = dockerOrphan(context.env, row);
        if (listed === null) continue;
        if (apply && containersGone(context.env, row)) {
          endProc(store, row.id, "found gone: its containers were removed");
          unwatchRow(context.env, row.id);
        } else report.unknown.push({ id: row.id, cmd: row.cmd, reason: listed });
        continue;
      }
      const why = orphanReason(context.env, row);
      if (why === null) continue;
      if (why === UNKNOWN_OWNER) {
        report.unknown.push({
          id: row.id,
          cmd: row.cmd,
          reason: "its owner's host pid is unknown: listed, never stopped automatically",
        });
        continue;
      }
      if (row.keep) {
        report.skipped.push({
          id: row.id,
          cmd: row.cmd,
          reason: `orphan, but kept${row.keepRef ? ` (${row.keepRef})` : ""}`,
        });
        continue;
      }
      const workspace = kept(row);
      if (workspace) {
        report.skipped.push({ id: row.id, cmd: row.cmd, reason: `orphan, but ${workspace}` });
        continue;
      }
      if (idleKind(row) && !due.has(row.id)) {
        report.unknown.push({
          id: row.id,
          cmd: row.cmd,
          reason: `${why}, but its session can come back: it stays until nobody used it for 2 hours, or \`workit stop ${row.id}\``,
        });
        continue;
      }
      report.orphans.push({ id: row.id, cmd: row.cmd, reason: why });
      if (!apply) continue;
      const outcome = await stopProc(store, row, `${context.reason ?? "orphan"}: ${why}`, {
        ...context,
        caller: null,
      });
      if (isStopped(outcome)) report.stopped.push(outcome);
      else report.failed.push(outcome);
    }
    return report;
  });
}

/** Mark a row kept (cleanup leaves it running); `ref` names the ledger decision. */
export const keepProc = (store: ThreadsStore, id: string, ref: string | null): ProcRow =>
  upsertProc(store, id, () => ({ keep: true, keepRef: ref }));

/**
 * Lift a keep that decision `ref` put on a row (its decision was superseded);
 * a row kept by another decision, or gone, is left as it is. True when lifted.
 */
export function unkeepProc(store: ThreadsStore, id: string, ref: string): boolean {
  const row = readProc(store, id);
  if (!row?.keep || row.keepRef !== ref) return false;
  upsertProc(store, id, () => ({ keep: false, keepRef: null }));
  return true;
}

// ---------------------------------------------------------------------------
// the RSS ceiling notice

/** The notices waiting in `file`. */
const readNotices = (file: string): Array<{ id: string; idle?: string }> => {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as { notices?: unknown };
    return Array.isArray(value.notices) ? value.notices : [];
  } catch {
    return [];
  }
};

/** Tell the sessions that use `row` what the idle rule did or would have done; the last word on a row stands. */
function writeIdleNotice(env: NodeJS.ProcessEnv, row: ProcRow, idle: string): void {
  const notice = { id: row.id, cmd: row.cmd, cwd: row.cwd, idle, at: new Date().toISOString() };
  for (const session of usersOf(env, row)) {
    const file = noticeFile(env, session);
    const others = readNotices(file).filter((other) => other.id !== row.id || !other.idle);
    writeJson(file, { version: 1, session, notices: [...others, notice] });
  }
}

export type RssNotice = {
  id: string;
  cmd: string;
  cwd: string;
  rssBytes: number;
  ceilingBytes: number;
  restart: string;
  at: string;
};

/**
 * Add `row` to its owner's notice file (`<state>/procs/notices/<session>.json`)
 * once: a process past the ceiling is named one time, with the restart command.
 * Returns false when it was already there.
 */
export function writeRssNotice(
  env: NodeJS.ProcessEnv,
  row: ProcRow,
  rssBytes: number,
  ceilingBytes: number,
  now = Date.now(),
): boolean {
  const file = noticeFile(env, row.session);
  const notices = readNotices(file);
  if (notices.some((notice) => notice.id === row.id && !notice.idle)) return false;
  const notice: RssNotice = {
    id: row.id,
    cmd: row.cmd,
    cwd: row.cwd,
    rssBytes,
    ceilingBytes,
    restart: `workit run --bg --restart ${row.id}`,
    at: new Date(now).toISOString(),
  };
  writeJson(file, { version: 1, session: row.session, notices: [...notices, notice] });
  return true;
}
