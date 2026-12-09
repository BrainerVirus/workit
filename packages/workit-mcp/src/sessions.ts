// Read-only `sessions_list` and `sessions_show` MCP tools (#1057 step 10):
// tier-2 hosts (Codex) reach the per-user session index without a
// shell. They sync index.db from the hosts' own stores (read-only) and return
// the rows `workit sessions list|show --json` return; they never resume,
// continue or ask, which start a host and stay CLI verbs.
import path from "node:path";
import type { Result } from "@workit-dev/core/src/core/task-contract";
import {
  filterSessions,
  matchPrefix,
  sessionTitle,
  type SessionFilter,
} from "@workit-dev/core/src/store/index-db/query";
import {
  isSessionHost,
  openIndexDb,
  SESSION_HOSTS,
} from "@workit-dev/core/src/store/index-db/schema";
import {
  listSessions,
  syncIndex,
  type SessionSummary,
} from "@workit-dev/core/src/store/index-db/sync";

export const SESSION_TOOLS = [
  {
    name: "sessions_list",
    description:
      "List host sessions (Claude Code, Codex, OpenCode) from Workit's per-user index, newest first: host, id, lead, times, model, tokens, cwd. Read-only; the same rows as `workit sessions list --json`.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 0,
          description: "How many sessions; 0 lists all (default 20).",
        },
        host: { type: "string", enum: [...SESSION_HOSTS] },
        repo: {
          type: "string",
          description: "Keep sessions whose cwd is this directory or under it.",
        },
        since: {
          type: "string",
          description: "Keep sessions updated from this UTC day on (YYYY-MM-DD).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sessions_show",
    description:
      "One host session in full by id or unique prefix, with its title read from the host's store. Read-only; the same session as `workit sessions show <id> --json`.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", minLength: 1 } },
      required: ["id"],
      additionalProperties: false,
    },
  },
] as const;

export type SessionTool = (typeof SESSION_TOOLS)[number]["name"];

export const isSessionTool = (name: string): name is SessionTool =>
  SESSION_TOOLS.some((tool) => tool.name === name);

const DEFAULT_LIMIT = 20;

const bad = (error: string): Result<never> => ({
  ok: false,
  schemaVersion: 1,
  code: "invalid_input",
  error,
  details: {},
});

const done = <T>(data: T): Result<T> => ({
  ok: true,
  schemaVersion: 1,
  revision: null,
  workspaceRevision: null,
  data,
});

/** The tool's arguments as a filter and limit, or the reason they are not one. */
const listArgs = (
  input: Record<string, unknown>,
  root: string,
): { filter: SessionFilter; limit: number } | { bad: string } => {
  const { limit = DEFAULT_LIMIT, host, repo, since } = input;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0)
    return { bad: "limit takes a whole number (0 lists all)" };
  const filter: SessionFilter = {};
  if (host !== undefined) {
    if (typeof host !== "string" || !isSessionHost(host))
      return { bad: `host takes one of ${SESSION_HOSTS.join(", ")}` };
    filter.host = host;
  }
  if (repo !== undefined) {
    if (typeof repo !== "string" || !repo) return { bad: "repo takes a directory" };
    filter.repo = path.resolve(root, repo);
  }
  if (since !== undefined) {
    const ms =
      typeof since === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(since)
        ? Date.parse(`${since}T00:00:00Z`)
        : Number.NaN;
    if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== since)
      return { bad: "since takes a date as YYYY-MM-DD (UTC)" };
    filter.sinceMs = ms;
  }
  return { filter, limit };
};

/** Syncs index.db and hands its sessions to `body`; sync warnings ride in the data. */
const withSessions = <T>(
  env: NodeJS.ProcessEnv,
  body: (sessions: SessionSummary[], warnings: string[]) => Result<T>,
): Result<T> => {
  const store = openIndexDb(env);
  try {
    const warnings = syncIndex(store, env).flatMap((host) => (host.warning ? [host.warning] : []));
    return body(listSessions(store), warnings);
  } finally {
    store.close();
  }
};

const withWarnings = <T extends object>(data: T, warnings: string[]): T =>
  warnings.length ? { ...data, warnings } : data;

/** Runs one session tool; throws only when index.db cannot be opened or synced. */
export const runSessionTool = (
  name: SessionTool,
  input: unknown,
  root: string,
  env: NodeJS.ProcessEnv,
): Result<unknown> => {
  const args = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  if (name === "sessions_list") {
    const parsed = listArgs(args, root);
    if ("bad" in parsed) return bad(parsed.bad);
    return withSessions(env, (sessions, warnings) => {
      const kept = filterSessions(sessions, parsed.filter);
      const shown = parsed.limit === 0 ? kept : kept.slice(0, parsed.limit);
      return done(withWarnings({ sessions: shown, total: kept.length }, warnings));
    });
  }
  const { id } = args;
  if (typeof id !== "string" || !id) return bad("id takes a session id or prefix");
  return withSessions(env, (sessions, warnings) => {
    const found = matchPrefix(sessions, id);
    if (found.length === 0) return bad(`no indexed session id starts with ${id}`);
    if (found.length > 1)
      return bad(
        `${id} matches ${found.length} sessions: ${found.map((s) => `${s.host} ${s.id}`).join(", ")}`,
      );
    const [session] = found;
    return done(
      withWarnings(
        { session: { ...session, title: sessionTitle(env, session.host, session.id) } },
        warnings,
      ),
    );
  });
};
