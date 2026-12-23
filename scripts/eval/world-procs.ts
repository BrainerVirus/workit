// What a bench world started outlives its host: `workit run --bg` detaches a
// server into its own process group, so killing the host's group misses it,
// and deleting the world deletes the only registry that names it. A world's
// registered processes are stopped before it is removed.
import { lstatSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import {
  liveProcs,
  procsDeps,
  readExtra,
  settleProcs,
  stopViaSupervisor,
  supervisorAlive,
  type ProcExtra,
  type ProcRow,
} from "../../packages/workit-core/src/core/procs";
import { procTree, stopGroup } from "../../packages/workit-core/src/core/proc-tree";
import { openThreadsStore, THREADS_DB } from "../../packages/workit-core/src/store/threads/store";

const STOP_GRACE_MS = 2_000;
/** How long a supervisor may take to register its server, or to end after it. */
const SETTLE_MS = 5_000;

type Registry = { env: NodeJS.ProcessEnv; ids: string[]; hasDb: boolean };

/**
 * The registry of the world at `dir`, or null when it has none or any part of
 * it is a link (a hard one too): that could be another registry, the account's
 * own included. Every read of the registry and every signal starts here, each
 * time anew, since a process of the world can plant a link meanwhile.
 */
const ownRegistry = (dir: string): Registry | null => {
  const state = path.join(dir, "state");
  const rows = path.join(state, "procs", "rows");
  const db = path.join(state, THREADS_DB);
  const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });
  const dirOrNone = (file: string) => stat(file)?.isDirectory() ?? true;
  const fileOrNone = (file: string) => {
    const found = stat(file);
    return !found || (found.isFile() && found.nlink <= 1);
  };
  if (!stat(state) || ![dir, state, path.dirname(rows), rows].every(dirOrNone)) return null;
  const names = stat(rows) ? readdirSync(rows) : [];
  const files = [db, `${db}-wal`, `${db}-shm`, ...names.map((name) => path.join(rows, name))];
  if (!files.every(fileOrNone)) return null;
  return {
    env: { WORKIT_STATE_DIR: state },
    ids: names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)),
    hasDb: stat(db) !== undefined,
  };
};

const extraOf = (dir: string, id: string): ProcExtra | null => {
  const registry = ownRegistry(dir);
  return registry && readExtra(registry.env, id);
};

/** Ids of the starts whose supervisor still runs or is about to. */
const pendingStarts = (dir: string): string[] => {
  const registry = ownRegistry(dir);
  if (!registry) return [];
  return registry.ids.filter((id) => {
    const extra = readExtra(registry.env, id);
    return (
      (extra?.state === "starting" && extra.supervisorPid === null) ||
      supervisorAlive(registry.env, id)
    );
  });
};

/** Stop one row; why it could not be, or null (also when the registry became a link). */
const stopRow = async (dir: string, row: ProcRow): Promise<string | null> => {
  const registry = ownRegistry(dir);
  if (!registry) return null;
  const containers = row.kind === "docker" ? readExtra(registry.env, row.id)?.containers : [];
  if (containers?.length) {
    const run = procsDeps.docker(["stop", ...containers]);
    if (run.status !== 0) return `docker stop failed: ${run.stderr.trim()}`;
  }
  const stopped =
    procTree.platform === "win32"
      ? await stopViaSupervisor(registry.env, row, "eval world removed", STOP_GRACE_MS)
      : await stopGroup({ ...row, group: row.kind !== "browser" }, STOP_GRACE_MS);
  return stopped.outcome === "refused" ? stopped.detail : null;
};

/**
 * Stop every process registered in the world at `dir`, kept ones too, and
 * wait for their supervisors, which write to the world until they end.
 * Returns what could not be stopped. The ledger gets no row: it goes with the
 * world. A registry with a link in it is not read, and nothing is stopped.
 */
const stopWorldProcs = async (dir: string): Promise<string[]> => {
  const failed = new Map<string, string>();
  const stopRegistered = async (): Promise<void> => {
    const registry = ownRegistry(dir);
    if (!registry?.hasDb) return;
    const store = openThreadsStore({ env: registry.env });
    try {
      // A world's scan can register a browser of a session outside it: not ours to stop.
      const ours = liveProcs(store).filter(
        (row) => row.kind !== "browser" || row.cwd.startsWith(dir + path.sep),
      );
      for (const row of settleProcs(store, registry.env, ours)) {
        if (failed.has(row.id)) continue;
        const why = await stopRow(dir, row);
        if (why) failed.set(row.id, `${row.id} (${row.cmd}): ${why}`);
      }
    } finally {
      store.close();
    }
  };
  const deadline = Date.now() + SETTLE_MS;
  await stopRegistered();
  // A start in flight registers its server a moment later.
  while (pendingStarts(dir).length > 0 && Date.now() < deadline) {
    await procTree.sleep(100);
    await stopRegistered();
  }
  for (const id of pendingStarts(dir)) {
    const pid = extraOf(dir, id)?.supervisorPid;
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
