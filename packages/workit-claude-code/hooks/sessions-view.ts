// What the Workit sessions pane draws, read from `workit sessions list --json`,
// and what the mod decides about a typed message (docs/specs/requests.md).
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

/** The variables that say where Workit's config is, as core/workit-paths.mjs reads them. */
export type ConfigEnv = Partial<
  Record<
    "WORKIT_CONFIG" | "WORKIT_CONFIG_DIR" | "XDG_CONFIG_HOME" | "HOME" | "USERPROFILE" | "APPDATA",
    string
  >
>;

/** Workit's config.json; null where no variable tells. A test holds it equal to the core's own. */
export const configFile = (env: ConfigEnv): string | null => {
  const named = env.WORKIT_CONFIG || env.WORKIT_CONFIG_DIR;
  if (named) return `${named}/config.json`;
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && /^(?:\/|[A-Za-z]:[\\/])/u.test(xdg)) return `${xdg}/workit/config.json`;
  // Only Windows sets it.
  if (env.APPDATA) return `${env.APPDATA}/workit/config.json`;
  const home = env.HOME || env.USERPROFILE;
  return home ? `${home}/.config/workit/config.json` : null;
};

/** Whether the config turns `requests` on. */
export const takesRequests = (config: string): boolean => {
  try {
    return (JSON.parse(config) as { requests?: unknown } | null)?.requests === "silent";
  } catch {
    return false;
  }
};

/** Whether the person typed it, here or on their phone: no command, program, schedule or other session. */
export const typedHere = (prompt: {
  origin?: { kind: string };
  command?: unknown;
  isMeta?: boolean;
}): boolean =>
  (prompt.origin?.kind === "composer" || prompt.origin?.kind === "bridge") &&
  !prompt.command &&
  !prompt.isMeta;

/** The agent's last words before the person's message `prompt`; empty when that is not found. */
export const answerBefore = (
  messages: readonly { role: string; text: string }[],
  prompt: string,
): string => {
  const at = messages.findLastIndex(
    ({ role, text: said }) => role === "user" && said.trim() !== "" && prompt.includes(said.trim()),
  );
  // Not in the transcript yet: it waits behind the run.
  const before = at < 0 ? messages : messages.slice(0, at);
  return before.findLast(({ role, text: said }) => role === "assistant" && said.trim())?.text ?? "";
};

/** Why the small model gave no answer, in the words of core's `takeRequests`. */
export const failureOf = (result: { reason: string; status?: number | null }): string => {
  if (result.status === 429 || result.status === 529) return "limit";
  return /time/iu.test(result.reason) ? "slow" : "error";
};
