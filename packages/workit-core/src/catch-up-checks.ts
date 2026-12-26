// What a catch-up shows as running (docs/specs/catch-up.md), and the reader the
// hooks use: the checks that hold a lease. Plain files and no process of its
// own, since a prompt waits for it; the CLI adds the registered background
// commands, which are in SQLite (catch-up-running.ts).
import fs from "node:fs";
import {
  admittedHolders,
  leaseDir,
  liveHolders,
  slotFreeCheck,
  type LeaseProbe,
} from "./core/resources";
import { processStartOf } from "./core/store-lock";
import { currentBranch } from "./git/rev";
import { storeRoot } from "./ledger";

export type RunningItem = {
  kind: "check" | "process" | "work";
  /** The check's name, the command's name, or the slice. */
  name: string;
  branch: string | null;
  session: string | null;
  /** The session of the helper that works on it, by its newest step there. */
  helper?: string;
  since: string;
  /** The pid, the registry id or the worktree: what a command takes. */
  ref: string;
  cwd: string;
};

/** Reads what runs now in the repository of `cwd`. */
export type RunningReader = (cwd: string, env: NodeJS.ProcessEnv) => RunningItem[];

/** More lease slots than any machine is set to. */
const SLOTS = 64;

/** Nothing here may break the rest of the catch-up: what cannot be read is not shown. */
export const orNone = <T>(read: () => T[]): T[] => {
  try {
    return read();
  } catch {
    return [];
  }
};

/** Whether a directory belongs to the repository of `cwd`. */
export const sameRepository = (cwd: string): ((dir: string) => boolean) => {
  const root = storeRoot(cwd);
  return (dir) => {
    const other = root.ok && fs.existsSync(dir) ? storeRoot(dir) : null;
    return root.ok && other?.ok === true && other.value.root === root.value.root;
  };
};

/** Off Linux a process's start time costs a `ps`: there a live pid is enough. */
const PROBE: LeaseProbe = {
  start: (pid) => (process.platform === "linux" ? processStartOf(pid) : null),
};

export const runningChecks: RunningReader = (cwd, env) => {
  const here = sameRepository(cwd);
  return orNone(() => {
    const dir = leaseDir(env);
    return [
      ...[...liveHolders(dir, SLOTS, PROBE).values()].filter((holder) => !holder.kind),
      ...admittedHolders(dir, PROBE).flatMap(({ record, stale }) =>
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
              ref: String(holder.pid),
              cwd: holder.cwd,
            },
          ]
        : [],
    );
  });
};
