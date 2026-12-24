// What runs right now, for `workit catch-up`: the checks that hold a lease
// (catch-up-checks.ts) and the registered background commands of this
// repository. The CLI only: the registry is in SQLite, where a busy one may be
// waited for, and no hook may. Read-only: a dead one is left out here and ended
// by `workit ps` or `lock status`.
import fs from "node:fs";
import {
  orNone,
  runningChecks,
  sameRepository,
  type RunningItem,
  type RunningReader,
} from "./catch-up-checks";
import { liveProcs, openProcs, procName, rowRunning } from "./core/procs";
import { threadsDbFile } from "./store/threads/store";

export const runningNow: RunningReader = (cwd, env) => {
  const here = sameRepository(cwd);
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
  return [...runningChecks(cwd, env), ...processes];
};
