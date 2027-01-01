// When a session last did something (#1545). On OpenCode one server runs all of
// them for weeks, and a session goes on after the server ended, so a process
// says nothing of a session there: what the host and Workit wrote down does.
import fs from "node:fs";
import path from "node:path";
import { codexDir, newestState } from "../store/index-db/codex";
import { opencodeDataDir } from "../store/index-db/opencode";
import { columnsOf, openReadOnly } from "../store/index-db/read-only";
import { missing } from "./claim";
import { leadOf, type LiveMarker } from "./live-session";
import { activityDir } from "./procs-stamp";
import { hostFamily } from "./workspaces";

/** The host's own times of `ids` in epoch ms; throws when its store is there and cannot be read. */
const hostTimes = (
  file: string | undefined,
  table: string,
  ids: readonly string[],
  timeOf: (columns: Set<string>) => string,
): number[] => {
  if (!file || !fs.existsSync(file)) return [];
  const db = openReadOnly(file);
  try {
    const columns = columnsOf(db, table);
    return ids.flatMap((id) =>
      db
        .all(`SELECT ${timeOf(columns)} AS at FROM ${table} WHERE id = $id`, { id })
        .flatMap(({ at }) => (at === null ? [] : [Number(at)])),
    );
  } finally {
    db.close();
  }
};

/** The times of the stamps that the hooks leave (procs-activity.ts). */
const stampTimes = (env: NodeJS.ProcessEnv, session: string): number[] => {
  const dir = activityDir(env, session);
  try {
    return fs.readdirSync(dir).map((name) => fs.statSync(path.join(dir, name)).mtimeMs);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
};

/** When `session` was last at work, by its host's own word and Workit's; null when neither says, or one cannot be read. */
export const lastActiveAt = (
  env: NodeJS.ProcessEnv,
  session: string,
  host: string,
  markers: readonly LiveMarker[],
): number | null => {
  const ids = [...new Set([session, leadOf(session), ...session.split(":").slice(1)])];
  try {
    const family = hostFamily(host);
    const own =
      family === "opencode"
        ? hostTimes(
            path.join(opencodeDataDir(env), "opencode.db"),
            "session_v2",
            ids,
            () => "time_updated",
          )
        : family === "codex"
          ? hostTimes(newestState(codexDir(env)), "threads", ids, (columns) =>
              columns.has("updated_at_ms") ? "updated_at_ms" : "updated_at * 1000",
            )
          : [];
    const said = markers.flatMap(({ heartbeatAt, endedAt }) => [
      Date.parse(heartbeatAt),
      ...(endedAt ? [Date.parse(endedAt)] : []),
    ]);
    const times = [...own, ...said, ...stampTimes(env, session)].filter(Number.isFinite);
    return times.length ? Math.max(...times) : null;
  } catch {
    return null;
  }
};
