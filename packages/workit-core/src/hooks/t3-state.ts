// Read-only, fail-open projection reader for T3 Code's local SQLite state
// (`~/.t3/userdata/statev2.sqlite`). Used by the Antigravity/T3 hook adapter
// and teardown to observe T3-owned thread lineage, active cross-provider
// delegates (`delegate_task`), and closed/archived threads without ever
// writing to T3 Code's database.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { columnsOf, openReadOnly } from "../store/index-db/read-only";

export type T3ThreadLineage = {
  threadId: string;
  isSubagent: boolean;
  parentThreadId: string | null;
  rootThreadId: string | null;
  worktreePath: string | null;
  role: string | null;
  closed: boolean;
};

const TERMINAL_SUBAGENT_STATUSES = new Set([
  "completed",
  "cancelled",
  "canceled",
  "failed",
  "interrupted",
  "rolled_back",
]);

/** Path to T3 Code's local `statev2.sqlite`, or null when unavailable. */
export const t3StateDbPath = (env: NodeJS.ProcessEnv = process.env): string | null => {
  const explicit = env.T3_USERDATA_DIR?.trim();
  // Tests never silently read the developer's real ~/.t3 store unless they point T3_USERDATA_DIR.
  if (!explicit && env.WORKIT_TEST_RUN !== undefined) return null;
  const home = env.HOME?.trim() || os.homedir();
  const base = explicit || (home ? path.join(home, ".t3", "userdata") : "");
  if (!base) return null;
  const dbPath = path.join(base, "statev2.sqlite");
  return fs.existsSync(dbPath) ? dbPath : null;
};

const parseJsonObject = (raw: unknown): Record<string, unknown> | null => {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const nonEmptyStr = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const roleFromSubagentPayload = (payload: Record<string, unknown> | null): string | null => {
  if (!payload) return null;
  const direct = nonEmptyStr(payload.role) ?? nonEmptyStr(payload.agentType);
  if (direct) return direct;
  const delegated =
    payload.delegatedFrom && typeof payload.delegatedFrom === "object"
      ? (payload.delegatedFrom as Record<string, unknown>)
      : null;
  return nonEmptyStr(delegated?.role);
};

/**
 * Reads lineage and closed state for `threadId` from T3 Code's projection
 * table. Returns null when T3 state is absent, unreadable, or lacks the row.
 */
export const readT3ThreadLineage = (
  threadId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): T3ThreadLineage | null => {
  const id = nonEmptyStr(threadId);
  if (!id) return null;
  const file = t3StateDbPath(env);
  if (!file) return null;
  try {
    const db = openReadOnly(file);
    try {
      const cols = columnsOf(db, "orchestration_v2_projection_threads");
      if (!cols.has("thread_id") || !cols.has("payload_json")) return null;
      const rows = db.all(
        "SELECT thread_id, archived_at, deleted_at, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = $id LIMIT 1",
        { id },
      );
      const row = rows[0];
      if (!row) return null;
      const payload = parseJsonObject(row.payload_json);
      const lineage =
        payload?.lineage && typeof payload.lineage === "object"
          ? (payload.lineage as Record<string, unknown>)
          : null;
      const delegated =
        payload?.delegatedFrom && typeof payload.delegatedFrom === "object"
          ? (payload.delegatedFrom as Record<string, unknown>)
          : null;
      const relationship = nonEmptyStr(lineage?.relationshipToParent);
      const parentThreadId =
        nonEmptyStr(lineage?.parentThreadId) ?? nonEmptyStr(delegated?.parentThreadId);
      const rootThreadId = nonEmptyStr(lineage?.rootThreadId) ?? parentThreadId;
      const isSubagent = relationship === "subagent" || delegated !== null;
      let role = roleFromSubagentPayload(payload);
      if (
        !role &&
        isSubagent &&
        columnsOf(db, "orchestration_v2_projection_subagents").has("child_thread_id")
      ) {
        const subRow = db.all(
          "SELECT payload_json FROM orchestration_v2_projection_subagents WHERE child_thread_id = $id LIMIT 1",
          { id },
        )[0];
        role = roleFromSubagentPayload(parseJsonObject(subRow?.payload_json));
      }
      return {
        threadId: id,
        isSubagent,
        parentThreadId,
        rootThreadId,
        worktreePath: nonEmptyStr(payload?.worktreePath),
        role,
        closed: row.deleted_at !== null || row.archived_at !== null,
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
};

/**
 * Lists non-terminal delegated/native subagent IDs currently running under
 * `threadId` in T3 Code. Used by the Stop hook so Workit waits while children
 * (including cross-provider delegates) are still active.
 */
export const listT3ActiveSubagents = (
  threadId: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] => {
  const id = nonEmptyStr(threadId);
  if (!id) return [];
  const file = t3StateDbPath(env);
  if (!file) return [];
  try {
    const db = openReadOnly(file);
    try {
      const cols = columnsOf(db, "orchestration_v2_projection_subagents");
      if (!cols.has("thread_id") || !cols.has("subagent_id") || !cols.has("status")) return [];
      const rows = db.all(
        "SELECT subagent_id, child_thread_id, status FROM orchestration_v2_projection_subagents WHERE thread_id = $id",
        { id },
      );
      const active: string[] = [];
      for (const row of rows) {
        const status = String(row.status ?? "").toLowerCase();
        if (!status || TERMINAL_SUBAGENT_STATUSES.has(status)) continue;
        const label = nonEmptyStr(row.child_thread_id) ?? nonEmptyStr(row.subagent_id);
        if (label) active.push(label);
      }
      return active;
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
};
