// The detached supervisor `workit run --bg` starts (#328). It runs in its own
// session and process group (setsid through a detached spawn), so the agent's
// shell returning never takes it down. It:
//   - charges the server against the heavy budget of its own checkout (the
//     sources the caller resolved, never a module-level budget), refusing at
//     once when it does not fit or the machine is under critical pressure;
//   - starts the command in a process group of its own, logging to
//     `<state>/procs/logs/<id>.log`, and records the row in the threads store;
//   - for docker, records the containers this start made (core/procs-docker.ts)
//     until the stack is up, so a stop touches exactly those;
//   - samples the group's RSS every `sampleMs`, keeps the row and the budget
//     charge current, and writes one notice past the ceiling;
//   - ends the row when the command exits on its own.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { personEnv } from "@workit-dev/core/src/core/compiled";
import {
  admit,
  hostShape,
  leaseDir,
  resolveResourceSettings,
  withGate,
  type Admission,
  type Budget,
  type ResourceSource,
} from "@workit-dev/core/src/core/resources";
import {
  awaitStackStop,
  claimStart,
  dropStart,
  endProc,
  openProcs,
  procsDeps,
  procLogFile,
  readExtra,
  recordContainers,
  stopRequestFile,
  updateExtra,
  writeRssNotice,
  type ProcKind,
  type StopRequest,
} from "@workit-dev/core/src/core/procs";
import {
  beginDocker,
  labelled,
  resolveDocker,
  startMode,
} from "@workit-dev/core/src/core/procs-docker";
import { readProc, upsertProc } from "@workit-dev/core/src/store/threads/procs";
import { unwatchRow } from "@workit-dev/core/src/core/procs-idle";
import { groupRss, procTree, STOP_GRACE_MS, stopGroup } from "@workit-dev/core/src/core/proc-tree";

/** The env var carrying the spec to a supervisor process. */
export const SUPERVISE_ENV = "WORKIT_PROC_SPEC";

export type SupervisorSpec = {
  id: string;
  argv: string[];
  cwd: string;
  name: string;
  kind: ProcKind;
  port: number | null;
  session: string | null;
  lead: string | null;
  host: string | null;
  hostPid: number | null;
  repo: string | null;
  branch: string | null;
  /** Skip the budget (`--no-lease --reason`, recorded by the caller). */
  noLease: boolean;
  /** The caller's checkout's resource sources (workspaces.json, .workit/checks.json). */
  sources: ResourceSource[];
  /** What the server is charged before its first sample. */
  expectedRssBytes: number;
  /** How often RSS is sampled. */
  sampleMs: number;
  /** The RSS past which the owner gets a notice; null: the budget's per-check memoryMax. */
  ceilingBytes: number | null;
  /** The stack of a row that exists is started again (`stackRow`): its containers stay on the row. */
  refresh?: boolean;
};

/**
 * The budget of the caller's checkout, with the real pressure gate. Passing
 * the host keeps the resolution pure: nothing carries over to another checkout.
 */
export const checkoutBudget = (sources: ResourceSource[]): Budget =>
  withGate(resolveResourceSettings(sources, hostShape()).budget);

/** Why a start gave up: its row was ended before its command was registered. */
const STOPPED_EARLY = "it was stopped before its command was up";

/** How often the supervisor looks for a stop request. */
const STOP_POLL_MS = 200;

/** The pending stop request for `id`, removed as it is read; null when there is none. */
function takeStopRequest(env: NodeJS.ProcessEnv, id: string): StopRequest | null {
  const file = stopRequestFile(env, id);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
    fs.rmSync(file, { force: true });
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(text) as Partial<StopRequest>;
    return value?.version === 1 && typeof value.graceMs === "number"
      ? (value as StopRequest)
      : null;
  } catch {
    return null;
  }
}

/**
 * End the child this supervisor holds and its tree. POSIX: its process group,
 * SIGTERM then SIGKILL after the grace, each after the start-time check.
 * Windows: `taskkill /T` on the child, then `/T /F` after the grace; the
 * supervisor holds the child's handle, so its pid cannot have been reused.
 */
async function endChild(
  pid: number,
  pidStart: string | null,
  graceMs: number,
  exited: Promise<unknown>,
): Promise<"SIGTERM" | "SIGKILL" | null> {
  if (procTree.platform !== "win32") {
    const result = await stopGroup({ pid, pgid: pid, pidStart }, graceMs);
    return result.outcome === "stopped" ? result.signal : null;
  }
  const ended = exited.then(() => true);
  const within = (ms: number) =>
    Promise.race([ended, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
  spawnSync("taskkill", ["/T", "/PID", String(pid)], { windowsHide: true, timeout: 10_000 });
  if (await within(graceMs)) return "SIGTERM";
  spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, timeout: 10_000 });
  return "SIGKILL";
}

/** How often a docker start is looked at until its stack is up. */
const CONTAINER_POLL_MS = 2_000;

export async function supervise(spec: SupervisorSpec, env: NodeJS.ProcessEnv): Promise<number> {
  const store = openProcs(env);
  const childEnv = { ...personEnv(env) };
  delete childEnv[SUPERVISE_ENV];
  const budget = checkoutBudget(spec.sources);
  const ceiling = spec.ceilingBytes ?? budget.defaultBytes;
  const facts = () => ({
    session: spec.session,
    lead: spec.lead,
    host: spec.host,
    hostPid: spec.hostPid,
    repo: spec.repo,
    cwd: spec.cwd,
    branch: spec.branch,
    cmd: spec.argv.join(" "),
    kind: spec.kind,
    port: spec.port,
    startedAt: new Date().toISOString(),
  });
  let admission: Admission | null = null;
  try {
    if (!claimStart(store, env, spec.id)) {
      updateExtra(env, spec.id, { state: "failed", message: STOPPED_EARLY });
      return 1;
    }
    // A stack that already runs takes nothing new.
    if (!spec.noLease && !spec.refresh) {
      const admitted = admit({
        dir: leaseDir(env),
        kind: "server",
        label: `${spec.name}: ${spec.argv.join(" ")}`,
        rssBytes: spec.expectedRssBytes,
        cwd: spec.cwd,
        session: spec.session,
        ref: spec.id,
        budget,
        // The checkout's maxHold, as its checks' acquire uses (#926): never reap a slot-free check early.
        maxHoldMs: resolveResourceSettings(spec.sources, hostShape()).settings.maxHoldMs,
      });
      if (!admitted.ok) {
        updateExtra(env, spec.id, {
          state: "refused",
          message: admitted.line,
          unblock: admitted.unblock,
        });
        dropStart(store, spec.id, "refused");
        return 3;
      }
      admission = admitted.admission;
    }
    const docker = spec.kind === "docker";
    if (docker) {
      const known = spec.refresh ? readExtra(env, spec.id) : null;
      const containers = known?.containers ?? [];
      const start = resolveDocker(procsDeps.docker, spec.argv, childEnv, spec.cwd);
      if (start) {
        // Written before anything is read, so a stop of the same stack sees this start.
        const { uses = [], networks = [] } = known?.docker ?? {};
        updateExtra(env, spec.id, { docker: { ...start, uses, networks }, containers });
        if (!spec.refresh)
          upsertProc(store, spec.id, () => ({ ...facts(), pid: null, pgid: null }));
        await awaitStackStop(store, env, spec.id, start.project);
      }
      const begun =
        start &&
        beginDocker(procsDeps.docker, spec.argv, childEnv, {
          cwd: spec.cwd,
          containers,
          networks: known?.docker?.networks,
        });
      if (begun) updateExtra(env, spec.id, { docker: begun });
      else
        updateExtra(env, spec.id, {
          docker: known?.docker ?? null,
          containers: known?.containers ?? null,
        });
    }
    const argv = docker ? labelled(spec.argv, spec.id) : spec.argv;
    const logFile = procLogFile(env, spec.id);
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    const log = fs.openSync(logFile, "a", 0o600);
    const child = spawn(argv[0], argv.slice(1), {
      cwd: spec.cwd,
      env: childEnv,
      detached: true,
      stdio: ["ignore", log, log],
      windowsHide: true,
    });
    fs.closeSync(log);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    const failed = await new Promise<Error | null>((resolve) => {
      child.once("error", resolve);
      child.once("spawn", () => resolve(null));
    });
    if (failed || child.pid === undefined) {
      updateExtra(env, spec.id, {
        state: "failed",
        message: `could not start ${spec.argv[0]}: ${failed?.message ?? "no pid"}`,
      });
      dropStart(store, spec.id, "could not start");
      return 1;
    }
    const pid = child.pid;
    const registered = upsertProc(store, spec.id, () => ({
      ...facts(),
      pgid: process.platform === "win32" ? null : pid,
      pid,
      pidStart: procTree.start(pid),
    }));
    // Stopped between the claim and here: that stop found no process to signal.
    if (registered.endedAt !== null) {
      // No SIGTERM to a compose client: on one it stops the whole project, whoever made it.
      if (docker) child.kill("SIGKILL");
      else await endChild(pid, registered.pidStart, STOP_GRACE_MS, exited);
      updateExtra(env, spec.id, { state: "failed", message: STOPPED_EARLY });
      return 1;
    }
    updateExtra(env, spec.id, { state: "running" });

    const sampleContainers = (last = false) => {
      if (docker) recordContainers(store, childEnv, { id: spec.id, cwd: spec.cwd, last });
    };
    const sample = () => {
      const rss = groupRss(pid);
      if (rss === null) return;
      const row = upsertProc(store, spec.id, () => ({ rss, rssAt: new Date().toISOString() }));
      admission?.update(rss);
      if (rss > ceiling && !readExtra(env, spec.id)?.noticed && row.endedAt === null) {
        writeRssNotice(env, row, rss, ceiling);
        updateExtra(env, spec.id, { noticed: true });
      }
    };
    // A first sample soon after the start, then every sampleMs.
    const first = setTimeout(sample, Math.min(2_000, spec.sampleMs));
    const timer = setInterval(sample, spec.sampleMs);
    // One that detaches is looked at when its command ends: until then more may come.
    const look =
      docker && startMode(spec.argv) !== "detached"
        ? setInterval(sampleContainers, Math.min(CONTAINER_POLL_MS, spec.sampleMs))
        : undefined;
    // The stop channel (ruling C): `workit stop` asks here, where the child is held.
    const stop: { done: Promise<unknown> | null } = { done: null };
    const channel = setInterval(() => {
      if (stop.done) return;
      const request = takeStopRequest(env, spec.id);
      if (!request) return;
      stop.done = endChild(pid, procTree.start(pid), request.graceMs, exited).then((stopSignal) =>
        updateExtra(env, spec.id, { stopSignal }),
      );
    }, STOP_POLL_MS);
    const { code, signal } = await exited;
    clearTimeout(first);
    clearInterval(timer);
    clearInterval(look);
    clearInterval(channel);
    // A stop in progress finishes (its grace, its SIGKILL to what is left of the
    // group) and records its signal before the row reads as exited.
    if (stop.done) await stop.done;
    sampleContainers(true);
    // `docker run -d` exits at once and leaves its container, and a stack that was there
    // is in use: the row lives until `workit stop`. So does one docker could not be asked about.
    const { containers, docker: made } = readExtra(env, spec.id) ?? {};
    if (
      docker &&
      (!containers || containers.length > 0 || !made?.settled || made.uses.length > 0)
    ) {
      updateExtra(env, spec.id, { exitCode: code ?? 128 });
      return 0;
    }
    const row = readProc(store, spec.id);
    unwatchRow(env, spec.id);
    if (row && row.endedAt === null)
      endProc(store, spec.id, code !== null ? `exited ${code}` : `ended by ${signal}`);
    updateExtra(env, spec.id, { state: "exited", exitCode: code ?? 128 });
    return 0;
  } catch (error) {
    updateExtra(env, spec.id, { state: "failed", message: (error as Error).message });
    dropStart(store, spec.id, "the start failed");
    return 1;
  } finally {
    admission?.release();
    store.close();
  }
}
