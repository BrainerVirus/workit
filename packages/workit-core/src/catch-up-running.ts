// What runs right now, for the catch-up (docs/specs/catch-up.md): the checks
// that hold a lease and the registered background commands of this repository.
// Read-only: a dead one is left out here and ended by `workit ps` or `lock status`.
import fs from "node:fs";
import { ledgerDurations } from "./core/heavy-eta";
import { liveProcs, openProcs, procName, rowRunning } from "./core/procs";
import { admittedHolders, leaseDir, liveHolders, slotFreeCheck } from "./core/resources";
import { currentBranch } from "./git/rev";
import { storeRoot } from "./ledger";
import { threadsDbFile } from "./store/threads/store";

export type RunningItem = {
  kind: "check" | "process" | "work";
  /** The check's name, the command's name, or the slice. */
  name: string;
  branch: string | null;
  session: string | null;
  since: string;
  /** How long it took the last times. */
  usualMs: number | null;
  /** The pid, the registry id or the worktree: what a command takes. */
  ref: string;
  cwd: string;
};

/** More lease slots than any machine is set to. */
const SLOTS = 64;

/** Nothing here may break the rest of the catch-up: what cannot be read is not shown. */
const orNone = <T>(read: () => T[]): T[] => {
  try {
    return read();
  } catch {
    return [];
  }
};

export const runningNow = (cwd: string, env: NodeJS.ProcessEnv): RunningItem[] => {
  const root = storeRoot(cwd);
  if (!root.ok) return [];
  const here = (dir: string): boolean => {
    const other = fs.existsSync(dir) ? storeRoot(dir) : null;
    return other?.ok === true && other.value.root === root.value.root;
  };
  const checks = orNone(() => {
    const dir = leaseDir(env);
    const usual = ledgerDurations();
    return [
      ...[...liveHolders(dir, SLOTS).values()].filter((holder) => !holder.kind),
      ...admittedHolders(dir).flatMap(({ record, stale }) =>
        !stale && slotFreeCheck(record) ? [record] : [],
      ),
    ].flatMap((holder): RunningItem[] =>
      here(holder.cwd)
        ? [
            {
              kind: "check",
              name: holder.check,
              branch: currentBranch(holder.cwd),
              session: holder.session,
              since: holder.startedAt,
              usualMs: usual(holder),
              ref: String(holder.pid),
              cwd: holder.cwd,
            },
          ]
        : [],
    );
  });
  const processes = orNone(() => {
    if (!fs.existsSync(threadsDbFile(env))) return [];
    const store = openProcs(env);
    try {
      return liveProcs(store).flatMap((row): RunningItem[] =>
        // A browser belongs to a tool, not to the work.
        row.kind !== "browser" && here(row.cwd) && rowRunning(env, row) === "running"
          ? [
              {
                kind: "process",
                name: procName(env, row),
                branch: row.branch,
                session: row.lead ?? row.session,
                since: row.startedAt,
                usualMs: null,
                ref: row.id,
                cwd: row.cwd,
              },
            ]
          : [],
      );
    } finally {
      store.close();
    }
  });
  return [...checks, ...processes];
};
