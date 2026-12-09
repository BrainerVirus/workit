// The `session_links` and `time_entries` tables (docs/specs/threads.md#v2):
// which issue a host session worked on, and the time logged for it. Both are
// authoritative (a person confirmed them), so they live in threads.db, not in
// the rebuildable index.db.
import { HOSTS, type HostName } from "../index-db/schema";
import type { ThreadsStore } from "./store";

export type LinkSource = "manual" | "branch";
const SOURCES: readonly LinkSource[] = ["manual", "branch"];

export type SessionKey = { host: HostName; session: string };
export type SessionLink = SessionKey & { issue: string; source: LinkSource; linkedMs: number };
export type TimeEntry = SessionKey & {
  issue: string;
  minutes: number;
  dayMs: number;
  remoteId: string | null;
  loggedMs: number;
};

const hostId = (host: HostName): number => HOSTS.indexOf(host) + 1;

/** Links the session to `issue`, replacing an earlier link. */
export const linkSession = (store: ThreadsStore, link: SessionLink): void => {
  store.write((db) =>
    db.run(
      "INSERT INTO session_links (host, session, issue, source, linked_ms) " +
        "VALUES ($host, $session, $issue, $source, $linked) " +
        "ON CONFLICT (host, session) DO UPDATE SET issue = excluded.issue, " +
        "source = excluded.source, linked_ms = excluded.linked_ms",
      {
        host: hostId(link.host),
        session: link.session,
        issue: link.issue,
        source: SOURCES.indexOf(link.source) + 1,
        linked: link.linkedMs,
      },
    ),
  );
};

export const sessionLink = (store: ThreadsStore, key: SessionKey): SessionLink | null => {
  const row = store.db.get(
    "SELECT issue, source, linked_ms FROM session_links WHERE host = $host AND session = $session",
    { host: hostId(key.host), session: key.session },
  );
  if (!row) return null;
  return {
    ...key,
    issue: String(row.issue),
    source: SOURCES[Number(row.source) - 1],
    linkedMs: Number(row.linked_ms),
  };
};

/** The time already logged for the session on `issue`, or null. */
export const loggedTime = (
  store: ThreadsStore,
  key: SessionKey & { issue: string },
): TimeEntry | null => {
  const row = store.db.get(
    "SELECT minutes, day_ms, remote_id, logged_ms FROM time_entries " +
      "WHERE host = $host AND session = $session AND issue = $issue",
    { host: hostId(key.host), session: key.session, issue: key.issue },
  );
  if (!row) return null;
  return {
    ...key,
    minutes: Number(row.minutes),
    dayMs: Number(row.day_ms),
    remoteId: row.remote_id === null ? null : String(row.remote_id),
    loggedMs: Number(row.logged_ms),
  };
};

/** Records a logged entry; the first one for the session and issue wins. */
export const recordLogged = (store: ThreadsStore, entry: TimeEntry): void => {
  store.write((db) =>
    db.run(
      "INSERT INTO time_entries (host, session, issue, minutes, day_ms, remote_id, logged_ms) " +
        "VALUES ($host, $session, $issue, $minutes, $day, $remote, $logged) " +
        "ON CONFLICT (host, session, issue) DO NOTHING",
      {
        host: hostId(entry.host),
        session: entry.session,
        issue: entry.issue,
        minutes: entry.minutes,
        day: entry.dayMs,
        remote: entry.remoteId,
        logged: entry.loggedMs,
      },
    ),
  );
};
