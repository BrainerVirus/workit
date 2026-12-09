// OpenCode: the numeric columns of `session_v2` in its live database, opened
// read-only. Never a write, a VACUUM, or a scan of `part`/`session_part` (the
// file runs to many GB). Incremental on `time_updated`.
import fs from "node:fs";
import path from "node:path";
import { userHome } from "../../core/workit-paths.mjs";
import type { ThreadsStore } from "../threads/store";
import { columnsOf, openReadOnly } from "./read-only";
import { readMark, sessionRow, writeMark } from "./schema";
import type { HostSync } from "./sync";

/** `WORKIT_OPENCODE_DATA_DIR`, else OpenCode's XDG data dir (`opencode debug paths` prints it). */
export const opencodeDataDir = (env: NodeJS.ProcessEnv): string => {
  if (env.WORKIT_OPENCODE_DATA_DIR) return env.WORKIT_OPENCODE_DATA_DIR;
  const xdg = env.XDG_DATA_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(userHome(env), ".local", "share");
  return path.join(base, "opencode");
};

const NUMBERS = [
  "cost",
  "tokens_input",
  "tokens_output",
  "tokens_reasoning",
  "tokens_cache_read",
  "tokens_cache_write",
  "time_created",
];

const count = (value: unknown): number => (value === null ? 0 : Number(value));

/** The model id from OpenCode's `{"id": …, "providerID": …}` JSON, or the raw value. */
const modelId = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const text = String(value);
  try {
    const parsed = JSON.parse(text) as { id?: unknown };
    return typeof parsed.id === "string" ? parsed.id : null;
  } catch {
    return text;
  }
};

export const syncOpencode = (store: ThreadsStore, env: NodeJS.ProcessEnv): HostSync => {
  const file = path.join(opencodeDataDir(env), "opencode.db");
  if (!fs.existsSync(file)) return { host: "opencode", found: false, read: 0 };
  const source = openReadOnly(file);
  try {
    const columns = columnsOf(source, "session_v2");
    if (!columns.has("id") || !columns.has("time_updated"))
      return {
        host: "opencode",
        found: true,
        read: 0,
        warning: `${file}: no session_v2 table with id and time_updated; OpenCode skipped`,
      };
    const pick = (name: string): string => (columns.has(name) ? name : `NULL AS ${name}`);
    const since = readMark(store.db, "opencode");
    const rows = source.all(
      `SELECT id, time_updated, ${["parent_id", "directory", "model", ...NUMBERS].map(pick).join(", ")} ` +
        "FROM session_v2 WHERE time_updated >= $since",
      { since },
    );
    store.write((db) => {
      let mark = since;
      for (const row of rows) {
        const id = sessionRow(db, "opencode", String(row.id));
        const lead =
          row.parent_id === null ? null : sessionRow(db, "opencode", String(row.parent_id));
        const tokens = {
          input: count(row.tokens_input),
          output: count(row.tokens_output),
          reasoning: count(row.tokens_reasoning),
          cacheRead: count(row.tokens_cache_read),
          cacheWrite: count(row.tokens_cache_write),
        };
        const updated = Number(row.time_updated);
        db.run(
          `UPDATE sessions SET lead_id = $lead, is_subagent = $sub, started_ms = $started,
             updated_ms = $updated, model = $model, cwd = $cwd,
             input_tokens = $input, output_tokens = $output, reasoning_tokens = $reasoning,
             cache_read_tokens = $cacheRead, cache_write_tokens = $cacheWrite,
             total_tokens = $total, cost_micro = $cost WHERE id = $id`,
          {
            id,
            lead,
            sub: lead === null ? 0 : 1,
            started: row.time_created === null ? null : Number(row.time_created),
            updated,
            model: modelId(row.model),
            cwd: row.directory === null ? null : String(row.directory),
            ...tokens,
            total:
              tokens.input +
              tokens.output +
              tokens.reasoning +
              tokens.cacheRead +
              tokens.cacheWrite,
            cost: row.cost === null ? null : Math.round(Number(row.cost) * 1_000_000),
          },
        );
        if (updated > mark) mark = updated;
      }
      writeMark(db, "opencode", mark);
    });
    return { host: "opencode", found: true, read: rows.length };
  } finally {
    source.close();
  }
};
