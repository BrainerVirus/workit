// What the Workit sessions pane draws, read from `workit sessions list --json`.
// Plain TypeScript with no `claude-code` import, so the repo's tests load it.

import type { SessionRow, SessionsSnapshot } from "../types";

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const count = (value: unknown): number => (typeof value === "number" ? value : 0);

/** The rows `workit sessions list --json` printed, newest first; a CLI
 * failure becomes the error the pane shows in their place. */
export const parseSessions = (exitCode: number, stdout: string): SessionsSnapshot => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { rows: [], error: `workit sessions list exited ${exitCode} without JSON` };
  }
  const envelope = parsed as { ok?: unknown; error?: unknown; data?: { sessions?: unknown } };
  if (envelope.ok !== true)
    return { rows: [], error: text(envelope.error) ?? `workit sessions list exited ${exitCode}` };
  const sessions = Array.isArray(envelope.data?.sessions) ? envelope.data.sessions : [];
  const rows = sessions.map((raw: Record<string, unknown>) => ({
    host: text(raw.host) ?? "?",
    id: text(raw.id) ?? "?",
    isSubagent: raw.subagent === true,
    branch: text(raw.branch),
    model: text(raw.model),
    updatedMs: count(raw.updatedMs),
    toolCalls: count(raw.toolCalls),
  }));
  return { rows: rows.toSorted((a, b) => b.updatedMs - a.updatedMs), error: null };
};

const age = (ms: number): string => {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
};

/** One pane line: host, short id, branch, model, last activity and tool calls. */
export const sessionLine = (row: SessionRow, nowMs: number): string =>
  [
    `${row.isSubagent ? "  sub " : ""}${row.host}`,
    row.id.slice(0, 14),
    row.branch ?? "-",
    row.model ?? "-",
    `${age(nowMs - row.updatedMs)} ago`,
    `${row.toolCalls} calls`,
  ].join("  ");
