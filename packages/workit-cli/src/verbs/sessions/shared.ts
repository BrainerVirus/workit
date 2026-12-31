// What every `workit sessions` subcommand shares: open index.db, sync it from
// the hosts (a host that cannot be read is a warning on stderr and in the
// envelope, never a failure), and the one-line form of a session.
import { openIndexDb, type SessionHost } from "@workit-dev/core/src/store/index-db/schema";
import { matchPrefix, type SessionFilter } from "@workit-dev/core/src/store/index-db/query";
import {
  listSessions,
  syncIndex,
  type HostSync,
  type SessionSummary,
} from "@workit-dev/core/src/store/index-db/sync";
import type { ThreadsStore } from "@workit-dev/core/src/store/threads/store";
import { emit, fail, type Envelope, type Io } from "../../output";

/** The parsed `workit sessions` command line (one parser for every subcommand). */
export type SessionsArgs = {
  /** The words after the subcommand: show's id, search's query. */
  words: string[];
  /** How many sessions to print; 0 prints all. */
  limit: number;
  /** list, show, search: the filters; continue-in: `filter.host` is the target host. */
  filter: Omit<SessionFilter, "query" | "host"> & { host?: SessionHost };
  /** continue-in: print the command instead of running it. */
  print: boolean;
  /** show: all that was typed and answered. */
  isWords: boolean;
  /** forget: everything. */
  isAll: boolean;
  /** forget: delete, not only count. */
  isApplied: boolean;
};

export type Indexed = {
  store: ThreadsStore;
  sessions: SessionSummary[];
  sync: HostSync[];
  warnings: string[];
};

/** Syncs index.db, then hands every indexed session to `body`; exits unavailable when it cannot be opened. */
export const withIndex = (io: Io, body: (index: Indexed) => number): number => {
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
    return body({ store, sessions: listSessions(store), sync, warnings });
  } finally {
    store.close();
  }
};

/**
 * The one indexed session `prefix` names (an exact id, else a unique prefix),
 * or the exit code of the refusal emitted for none or several. `isWithWords`: see listSessions.
 */
export const findSession = (
  io: Io,
  prefix: string,
  isWithWords = false,
): { session: SessionSummary; warnings: string[] } | number => {
  let found: { session: SessionSummary; warnings: string[] } | undefined;
  const code = withIndex(io, ({ store, warnings }) => {
    const matched = matchPrefix(listSessions(store, isWithWords), prefix);
    if (matched.length === 0)
      return emit(
        io,
        fail("invalid_input", `no indexed session id starts with ${prefix}`, {
          unblock: "workit sessions list (or search) shows the indexed ids",
        }),
      );
    if (matched.length > 1) {
      const candidates = matched.map(({ host, id, updatedMs, cwd }) => ({
        host,
        id,
        updatedMs,
        cwd,
      }));
      return emit(
        io,
        fail(
          "invalid_input",
          `${prefix} matches ${matched.length} sessions: ${candidates.map((c) => `${c.host} ${c.id}`).join(", ")}`,
          { data: { candidates }, unblock: "give more of the id" },
        ),
      );
    }
    found = { session: matched[0], warnings };
    return 0;
  });
  return found ?? code;
};

/** The envelope with the sync warnings added when there are any. */
export const withWarnings = <T>(
  envelope: Envelope<T>,
  warnings: string[],
): Envelope<T> & { warnings?: string[] } =>
  warnings.length ? { ...envelope, warnings } : envelope;

export const timeOf = (ms: number | null): string =>
  ms === null ? "-" : new Date(ms).toISOString();

const line = (row: SessionSummary): string =>
  [
    timeOf(row.updatedMs),
    row.host,
    row.id,
    ...(row.lead ? [`lead ${row.lead}`] : []),
    row.model ?? "-",
    `${row.tokens.total} tokens`,
    row.cwd ?? "-",
  ].join("  ");

/** At most `limit` sessions (0: all), with the line saying how many were left out. */
export const limited = (
  sessions: SessionSummary[],
  limit: number,
): { sessions: SessionSummary[]; total: number } => ({
  sessions: limit === 0 ? sessions : sessions.slice(0, limit),
  total: sessions.length,
});

export const listLines = (
  data: { sessions: SessionSummary[]; total: number },
  empty: string,
): string[] => {
  if (!data.sessions.length) return [empty];
  const lines = data.sessions.map(line);
  return data.total > data.sessions.length
    ? [...lines, `${data.sessions.length} of ${data.total} sessions (--limit 0 lists all)`]
    : lines;
};
