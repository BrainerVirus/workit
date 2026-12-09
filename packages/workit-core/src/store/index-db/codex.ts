// Codex: the `threads` table of the newest `state_<N>.sqlite` under the Codex
// home, read-only. Numbers only (tokens_used, model, created/updated, cwd,
// git branch); never a title, preview or first message, and never a rollout.
// Columns change between Codex versions: an absent optional one reads NULL.
import fs from "node:fs";
import path from "node:path";
import { userHome } from "../../core/workit-paths.mjs";
import type { ThreadsStore } from "../threads/store";
import { columnsOf, openReadOnly } from "./read-only";
import { readMark, sessionRow, writeMark } from "./schema";
import type { HostSync } from "./sync";

/** `WORKIT_CODEX_DIR`, else `CODEX_HOME`, else `~/.codex`. */
export const codexDir = (env: NodeJS.ProcessEnv): string =>
  env.WORKIT_CODEX_DIR || env.CODEX_HOME || path.join(userHome(env), ".codex");

/** The `state_<N>.sqlite` with the highest N, or undefined. */
export const newestState = (dir: string): string | undefined => {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  let best: { n: number; name: string } | undefined;
  for (const name of names) {
    const match = /^state_(\d+)\.sqlite$/u.exec(name);
    if (match && (best === undefined || Number(match[1]) > best.n))
      best = { n: Number(match[1]), name };
  }
  return best && path.join(dir, best.name);
};

const OPTIONAL = ["model", "cwd", "git_branch", "tokens_used", "created_at", "created_at_ms"];

export const syncCodex = (store: ThreadsStore, env: NodeJS.ProcessEnv): HostSync => {
  const file = newestState(codexDir(env));
  if (file === undefined) return { host: "codex", found: false, read: 0 };
  const source = openReadOnly(file);
  try {
    const columns = columnsOf(source, "threads");
    if (!columns.has("id") || !(columns.has("updated_at_ms") || columns.has("updated_at")))
      return {
        host: "codex",
        found: true,
        read: 0,
        warning: `${file}: no threads table with id and updated_at; Codex skipped`,
      };
    const pick = (name: string): string => (columns.has(name) ? name : `NULL AS ${name}`);
    const updated = columns.has("updated_at_ms") ? "updated_at_ms" : "updated_at * 1000";
    const since = readMark(store.db, "codex");
    const rows = source.all(
      `SELECT id, ${updated} AS updated_ms, ${OPTIONAL.map(pick).join(", ")} ` +
        `FROM threads WHERE ${updated} >= $since`,
      { since },
    );
    store.write((db) => {
      let mark = since;
      for (const row of rows) {
        const id = sessionRow(db, "codex", String(row.id));
        const updatedMs = Number(row.updated_ms);
        const started =
          row.created_at_ms !== null
            ? Number(row.created_at_ms)
            : row.created_at === null
              ? null
              : Number(row.created_at) * 1000;
        const tokens = row.tokens_used === null ? 0 : Number(row.tokens_used);
        db.run(
          `UPDATE sessions SET started_ms = $started, updated_ms = $updated, model = $model,
             cwd = $cwd, git_branch = $branch, total_tokens = $tokens WHERE id = $id`,
          {
            id,
            started,
            updated: updatedMs,
            model: row.model === null ? null : String(row.model),
            cwd: row.cwd === null ? null : String(row.cwd),
            branch: row.git_branch === null ? null : String(row.git_branch),
            tokens,
          },
        );
        if (updatedMs > mark) mark = updatedMs;
      }
      writeMark(db, "codex", mark);
    });
    return { host: "codex", found: true, read: rows.length };
  } finally {
    source.close();
  }
};
