// On-demand sync of every host reader into index.db, and the session list
// read back from it (docs/specs/index-db.md). No watcher: `workit sessions
// list` syncs first, so a second run reads only what changed.
import type { ThreadsStore } from "../threads/store";
import { syncClaudeCode } from "./claude-code";
import { syncCodex } from "./codex";
import { syncOpencode } from "./opencode";
import { hostName, REFUSAL_CODES, type HostName, type RefusalCode } from "./schema";
import { readIndexSettings } from "./settings";
import { keeper, type Keeper } from "./words";

/**
 * What one host's sync did: `read` counts bytes (Claude Code) or rows (Codex,
 * OpenCode); `disabled` when the person turned the host off (settings.ts).
 */
export type HostSync = {
  host: HostName;
  found: boolean;
  read: number;
  warning?: string;
  disabled?: true;
};

export type Run = {
  /** The retention cutoff; a reader may skip a source not written since. */
  sinceMs?: number;
  /** Whether to stop before the next transcript; the next sync goes on there. */
  isLate?: () => boolean;
  words: Keeper;
};
type Reader = (store: ThreadsStore, env: NodeJS.ProcessEnv, run: Run) => HostSync;
const READERS: readonly [HostName, Reader][] = [
  ["claude-code", syncClaudeCode],
  ["codex", syncCodex],
  ["opencode", syncOpencode],
];
/** The hosts syncIndex has a reader for: the sources a person can turn off. */
export const INDEXED_HOSTS: readonly HostName[] = READERS.map(([host]) => host);

/**
 * What the readers count and how. Bump it whenever a reader counts something
 * differently: the next sync reads every host store again from the start
 * instead of keeping old counts. 2: a hook-deny result is no longer also a
 * refusal. 3: a transcript OpenCode wrote is no longer a Claude Code session.
 * 4: two syncs at once no longer add the same part of a transcript twice; the
 * counts they doubled before are read again. 5: the words of Claude Code's sessions are kept.
 */
export const READER_VERSION = 5;

/**
 * Drops the watermarks when the rows were read by another reader version, so
 * every source still on disk is read again from the start (a Claude Code
 * session is reset before its re-read; Codex and OpenCode rows are
 * overwritten). A session whose transcript the host has since pruned keeps
 * its row: the index is the only record left of it.
 */
const resetStaleIndex = (store: ThreadsStore): void => {
  const found = store.db.get("SELECT value FROM meta WHERE key = 'reader_version'");
  if (found && Number(found.value) === READER_VERSION) return;
  store.write((db) => {
    for (const table of ["sources", "marks"]) db.exec(`DELETE FROM ${table}`);
    db.run(
      "INSERT INTO meta (key, value) VALUES ('reader_version', $version) " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      { version: String(READER_VERSION) },
    );
  });
};

const DAY_MS = 86_400_000;

/** Drops every session last updated before `cutoffMs`, with its refusal counts and source watermark. */
const pruneBefore = (store: ThreadsStore, cutoffMs: number): void => {
  const old = "SELECT id FROM sessions WHERE updated_ms < $cutoff";
  store.write((db) => {
    for (const table of ["session_refusals", "sources"])
      db.run(`DELETE FROM ${table} WHERE session_id IN (${old})`, { cutoff: cutoffMs });
    db.run(`UPDATE sessions SET lead_id = NULL WHERE lead_id IN (${old})`, { cutoff: cutoffMs });
    db.run("DELETE FROM sessions WHERE updated_ms < $cutoff", { cutoff: cutoffMs });
  });
};

/**
 * Syncs every enabled host, then drops the sessions older than the retention
 * (see settings.ts); a host whose store cannot be read is a warning, never a
 * failure, and a disabled host is not read at all.
 */
export const syncIndex = (
  store: ThreadsStore,
  env: NodeJS.ProcessEnv,
  isLate?: () => boolean,
): HostSync[] => {
  resetStaleIndex(store);
  const { disabledHosts, retentionDays } = readIndexSettings(store);
  const cutoffMs = retentionDays === null ? undefined : Date.now() - retentionDays * DAY_MS;
  const run = { sinceMs: cutoffMs, isLate, words: keeper(store, env) };
  const synced = READERS.map(([host, reader]): HostSync => {
    if (disabledHosts.includes(host)) return { host, found: false, read: 0, disabled: true };
    try {
      return reader(store, env, run);
    } catch (error) {
      return { host, found: true, read: 0, warning: `${host}: ${(error as Error).message}` };
    }
  });
  if (cutoffMs !== undefined) pruneBefore(store, cutoffMs);
  return synced;
};

export type SessionSummary = {
  host: HostName | "unknown";
  id: string;
  lead: string | null;
  subagent: boolean;
  startedMs: number | null;
  updatedMs: number | null;
  model: string | null;
  cwd: string | null;
  branch: string | null;
  tokens: {
    input: number | null;
    output: number | null;
    reasoning: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    total: number;
  };
  costMicro: number | null;
  toolCalls: number | null;
  workitCalls: number | null;
  hookDenials: number | null;
  refusals: number | null;
  /** Assistant text asking the person to run something themselves (Claude Code only). */
  handoffs: number | null;
  refusalCodes: Partial<Record<RefusalCode, number>>;
};

const num = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);
const str = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/**
 * Every indexed session, most recently updated first; `isWithWords`: also one no host has a store of any more,
 * of which only Workit's own records are kept.
 */
export const listSessions = (store: ThreadsStore, isWithWords = false): SessionSummary[] => {
  const codes = new Map<number, Partial<Record<RefusalCode, number>>>();
  for (const row of store.db.all("SELECT session_id, code, count FROM session_refusals")) {
    const code = REFUSAL_CODES[Number(row.code) - 1];
    if (code === undefined) continue;
    const forSession = codes.get(Number(row.session_id)) ?? {};
    forSession[code] = Number(row.count);
    codes.set(Number(row.session_id), forSession);
  }
  return store.db
    .all(
      `SELECT s.*, l.native_id AS lead_native FROM sessions s
         LEFT JOIN sessions l ON l.id = s.lead_id
       WHERE s.updated_ms IS NOT NULL ${isWithWords ? "OR s.id IN (SELECT owner FROM packs)" : ""}
       ORDER BY s.updated_ms DESC, s.id DESC`,
    )
    .map((row) => ({
      host: hostName(Number(row.host)),
      id: String(row.native_id),
      lead: str(row.lead_native),
      subagent: Number(row.is_subagent) === 1,
      startedMs: num(row.started_ms),
      updatedMs: num(row.updated_ms),
      model: str(row.model),
      cwd: str(row.cwd),
      branch: str(row.git_branch),
      tokens: {
        input: num(row.input_tokens),
        output: num(row.output_tokens),
        reasoning: num(row.reasoning_tokens),
        cacheRead: num(row.cache_read_tokens),
        cacheWrite: num(row.cache_write_tokens),
        total: Number(row.total_tokens),
      },
      costMicro: num(row.cost_micro),
      toolCalls: num(row.tool_calls),
      workitCalls: num(row.workit_calls),
      hookDenials: num(row.hook_denials),
      refusals: num(row.refusals),
      handoffs: num(row.handoffs),
      refusalCodes: codes.get(Number(row.id)) ?? {},
    }));
};
