// `workit sessions list` (#1047, docs/specs/index-db.md): syncs the per-user
// session index (`<state>/index.db`) from the hosts' own stores (Claude Code
// transcripts, Codex and OpenCode SQLite, read-only), then lists every
// session: host, id, lead, updated, model, tokens, cwd.
import { openIndexDb } from "@workit-dev/core/src/store/index-db/schema";
import {
  listSessions,
  syncIndex,
  type SessionSummary,
} from "@workit-dev/core/src/store/index-db/sync";
import { emit, fail, ok, type Io } from "../output";

const USAGE = "workit sessions list";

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
  const unknown = argv.find((arg) => arg !== "--json");
  if (unknown) return emit(io, fail("invalid_input", `unknown argument ${unknown}: ${USAGE}`));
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
    const envelope = {
      ...ok({ sessions: listSessions(store), sync }),
      ...(warnings.length ? { warnings } : {}),
    };
    return emit(io, envelope, (data) =>
      data.sessions.length ? data.sessions.map(line) : ["no host sessions found"],
    );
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
