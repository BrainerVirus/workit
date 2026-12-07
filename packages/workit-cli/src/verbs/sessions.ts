// `workit sessions list` (#1047, docs/specs/index-db.md): syncs the per-user
// session index (`<state>/index.db`) from the hosts' own stores (Claude Code
// transcripts, Codex and OpenCode SQLite, read-only), then lists the most
// recently updated sessions (20 unless --limit; 0 lists all): host, id, lead,
// updated, model, tokens, cwd.
import { openIndexDb } from "@workit-dev/core/src/store/index-db/schema";
import {
  listSessions,
  syncIndex,
  type SessionSummary,
} from "@workit-dev/core/src/store/index-db/sync";
import { emit, fail, ok, type Io } from "../output";

const USAGE = "workit sessions list [--limit <n>]";
const DEFAULT_LIMIT = 20;

/** `--limit <n>` / `--limit=<n>` (0 = all), or the bad word. */
const parseArgs = (argv: string[]): { limit: number } | { bad: string } => {
  let limit = DEFAULT_LIMIT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") continue;
    const value = arg === "--limit" ? argv[++i] : arg.startsWith("--limit=") ? arg.slice(8) : null;
    if (value === null) return { bad: `unknown argument ${arg}` };
    if (value === undefined || !/^\d+$/u.test(value))
      return { bad: `--limit takes a whole number (0 lists all), got ${value ?? "nothing"}` };
    limit = Number(value);
  }
  return { limit };
};

const line = (row: SessionSummary): string =>
  [
    row.updatedMs === null ? "-" : new Date(row.updatedMs).toISOString(),
    row.host,
    row.id,
    ...(row.lead ? [`lead ${row.lead}`] : []),
    row.model ?? "-",
    `${row.tokens.total} tokens`,
    row.cwd ?? "-",
  ].join("  ");

const list = (argv: string[], io: Io): number => {
  const args = parseArgs(argv);
  if ("bad" in args) return emit(io, fail("invalid_input", `${args.bad}: ${USAGE}`));
  let store;
  try {
    store = openIndexDb(io.env);
  } catch (error) {
    return emit(io, fail("unavailable", (error as Error).message));
  }
  try {
    const sync = syncIndex(store, io.env);
    const warnings = sync.flatMap((host) => (host.warning ? [host.warning] : []));
    for (const warning of warnings) io.stderr(`workit: warning: ${warning}\n`);
    const all = listSessions(store);
    const sessions = args.limit === 0 ? all : all.slice(0, args.limit);
    const envelope = {
      ...ok({ sessions, total: all.length, sync }),
      ...(warnings.length ? { warnings } : {}),
    };
    return emit(io, envelope, (data) => {
      if (!data.sessions.length) return ["no host sessions found"];
      const lines = data.sessions.map(line);
      return data.total > data.sessions.length
        ? [...lines, `${data.sessions.length} of ${data.total} sessions (--limit 0 lists all)`]
        : lines;
    });
  } finally {
    store.close();
  }
};

export async function run(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "list") return list(rest, io);
  return emit(
    io,
    fail("invalid_input", `unknown sessions subcommand ${sub ?? "(none)"}`, { unblock: USAGE }),
  );
}
