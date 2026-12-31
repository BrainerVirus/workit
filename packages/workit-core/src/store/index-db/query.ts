// Picking sessions out of the index for `workit sessions show` and `search`
// (docs/specs/index-db.md), and a session's title read lazily from the host's
// own store at display time. index.db never stores a title (the
// `sqlite-text-column` repo rule): it is read here, shown, and dropped.
import fs from "node:fs";
import path from "node:path";
import { claudeProjectsDir, transcripts } from "./claude-code";
import { codexDir, newestState } from "./codex";
import { opencodeDataDir } from "./opencode";
import { columnsOf, openReadOnly } from "./read-only";
import type { HostName } from "./schema";
import type { SessionSummary } from "./sync";

/** The session whose id is `prefix` exactly, else every session whose id starts with it. */
export const matchPrefix = (sessions: SessionSummary[], prefix: string): SessionSummary[] => {
  const exact = sessions.filter((session) => session.id === prefix);
  return exact.length ? exact : sessions.filter((session) => session.id.startsWith(prefix));
};

export type SessionFilter = {
  /** Case-insensitive substring of the id, cwd, branch or model. */
  query?: string;
  host?: HostName;
  /** A directory: sessions whose cwd is it or under it. */
  repo?: string;
  /** Sessions updated at or after this time. */
  sinceMs?: number;
};

export const under = (cwd: string | null, repo: string): boolean => {
  if (cwd === null) return false;
  const [at, dir] = [cwd, repo].map((each) => each.replaceAll("\\", "/"));
  const root = dir.replace(/\/+$/u, "");
  return at === root || at.startsWith(`${root}/`);
};

/** The sessions matching every field of `filter`, in their order. */
export const filterSessions = (
  sessions: SessionSummary[],
  filter: SessionFilter,
): SessionSummary[] => {
  const query = filter.query?.toLowerCase();
  return sessions.filter(
    (session) =>
      (filter.host === undefined || session.host === filter.host) &&
      (filter.repo === undefined || under(session.cwd, filter.repo)) &&
      (filter.sinceMs === undefined ||
        (session.updatedMs !== null && session.updatedMs >= filter.sinceMs)) &&
      (query === undefined ||
        [session.id, session.cwd, session.branch, session.model].some((field) =>
          field?.toLowerCase().includes(query),
        )),
  );
};

const TITLE_LINE = /^.*"type":"(?:custom-title|ai-title)".*$/gmu;

/** A person's `/rename` title wins over Claude Code's generated one; the latest of each. */
const claudeTitle = (env: NodeJS.ProcessEnv, id: string): string | null => {
  const found = transcripts(claudeProjectsDir(env)).find((t) => t.nativeId === id);
  if (found === undefined) return null;
  let custom: string | null = null;
  let generated: string | null = null;
  for (const [line] of fs.readFileSync(found.file, "utf8").matchAll(TITLE_LINE)) {
    try {
      const entry = JSON.parse(line) as { customTitle?: unknown; aiTitle?: unknown };
      if (typeof entry.customTitle === "string") custom = entry.customTitle;
      if (typeof entry.aiTitle === "string") generated = entry.aiTitle;
    } catch {
      // A torn or foreign line: keep the titles read so far.
    }
  }
  return custom ?? generated;
};

/** The first non-empty of `names` on the `table` row `id` in a host's SQLite store, read-only. */
const sqliteTitle = (
  file: string | undefined,
  table: string,
  names: string[],
  id: string,
): string | null => {
  if (file === undefined || !fs.existsSync(file)) return null;
  const db = openReadOnly(file);
  try {
    const columns = columnsOf(db, table);
    for (const name of names.filter((column) => columns.has(column))) {
      const value = db.all(`SELECT ${name} AS title FROM ${table} WHERE id = $id`, { id })[0]
        ?.title;
      if (typeof value === "string" && value.trim()) return value;
    }
    return null;
  } finally {
    db.close();
  }
};

/** The session's title from its host's store, or null when it has none or cannot be read. */
export const sessionTitle = (
  env: NodeJS.ProcessEnv,
  host: HostName | "unknown",
  id: string,
): string | null => {
  try {
    if (host === "claude-code") return claudeTitle(env, id);
    if (host === "codex")
      return sqliteTitle(newestState(codexDir(env)), "threads", ["name", "title"], id);
    if (host === "opencode")
      return sqliteTitle(
        path.join(opencodeDataDir(env), "opencode.db"),
        "session_v2",
        ["title"],
        id,
      );
    return null;
  } catch {
    return null;
  }
};
