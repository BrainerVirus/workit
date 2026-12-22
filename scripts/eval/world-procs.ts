// What a bench world started outlives its host: `workit run --bg` detaches a
// server into its own process group, so killing the host's group misses it,
// and deleting the world deletes the only registry that names it. A world's
// registered processes are stopped before it is removed.
import { lstatSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  liveProcs,
  procsDeps,
  procsDir,
  readExtra,
  settleProcs,
  stopViaSupervisor,
  supervisorAlive,
  type ProcRow,
} from "../../packages/workit-core/src/core/procs";
import { procTree, stopGroup } from "../../packages/workit-core/src/core/proc-tree";
import { openThreadsStore, THREADS_DB } from "../../packages/workit-core/src/store/threads/store";

const STOP_GRACE_MS = 2_000;
/** How long a supervisor may take to register its server, or to end after it. */
const SETTLE_MS = 5_000;

const isDir = (file: string): boolean =>
  lstatSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** Ids of the starts whose supervisor still runs or is about to. */
const pendingStarts = (env: NodeJS.ProcessEnv): string[] => {
  const rows = path.join(procsDir(env), "rows");
  if (!isDir(rows)) return [];
  return readdirSync(rows)
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .filter((id) => {
      const extra = readExtra(env, id);
      return (
        (extra?.state === "starting" && extra.supervisorPid === null) || supervisorAlive(env, id)
      );
    });
};

/** Stop one row; why it could not be, or null. */
const stopRow = async (env: NodeJS.ProcessEnv, row: ProcRow): Promise<string | null> => {
  const containers = row.kind === "docker" ? readExtra(env, row.id)?.containers : [];
  if (containers?.length) {
    const run = procsDeps.docker(["stop", ...containers]);
    if (run.status !== 0) return `docker stop failed: ${run.stderr.trim()}`;
  }
  const stopped =
    procTree.platform === "win32"
      ? await stopViaSupervisor(env, row, "eval world removed", STOP_GRACE_MS)
      : await stopGroup({ ...row, group: row.kind !== "browser" }, STOP_GRACE_MS);
  return stopped.outcome === "refused" ? stopped.detail : null;
};

/**
 * Stop every process registered in the world at `dir`, kept ones too, and
 * wait for their supervisors, which write to the world until they end.
 * Returns what could not be stopped. The ledger gets no row: it goes with the
 * world.
 */
const stopWorldProcs = async (dir: string): Promise<string[]> => {
  const state = path.join(dir, "state");
  // Never through a link: it could name the account's own registry.
  if (!isDir(state)) return [];
  const env = { WORKIT_STATE_DIR: state };
  const failed = new Map<string, string>();
  const stopRegistered = async (): Promise<void> => {
    if (!lstatSync(path.join(state, THREADS_DB), { throwIfNoEntry: false })) return;
    const store = openThreadsStore({ env });
    try {
      // A world's scan can register a browser of a session outside it: not ours to stop.
      const ours = liveProcs(store).filter(
        (row) => row.kind !== "browser" || row.cwd.startsWith(dir + path.sep),
      );
      for (const row of settleProcs(store, env, ours)) {
        if (failed.has(row.id)) continue;
        const why = await stopRow(env, row);
        if (why) failed.set(row.id, `${row.id} (${row.cmd}): ${why}`);
      }
    } finally {
      store.close();
    }
  };
  const deadline = Date.now() + SETTLE_MS;
  await stopRegistered();
  // A start in flight registers its server a moment later.
  while (pendingStarts(env).length > 0 && Date.now() < deadline) {
    await procTree.sleep(100);
    await stopRegistered();
  }
  for (const id of pendingStarts(env)) {
    const pid = readExtra(env, id)?.supervisorPid;
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch {
      // It ended meanwhile.
    }
  }
  return [...failed.values()];
};

/**
 * Stop what the world at `dir` started, then delete it. A process that will
 * not stop keeps the world, whose registry is what names it: the next bench
 * start tries again. Throws with the reason.
 */
export const removeWorld = async (dir: string): Promise<void> => {
  const failed = await stopWorldProcs(dir);
  if (failed.length > 0) throw new Error(`still running: ${failed.join("; ")}`);
  rmSync(dir, { recursive: true, force: true });
};
