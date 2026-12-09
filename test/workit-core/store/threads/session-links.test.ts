// threads.db v2 (docs/specs/threads.md#v2): a v1 file a released Workit wrote
// migrates in place, keeping its process rows, and gains the session link
// and time entry tables.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  linkSession,
  loggedTime,
  recordLogged,
  sessionLink,
} from "@/packages/workit-core/src/store/threads/session-links";
import { openThreadsStore } from "@/packages/workit-core/src/store/threads/store";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A threads.db as Workit's v1 left it, with one process row. */
const v1File = (state: string): void => {
  const file = path.join(state, "threads.db");
  const db = new Database(file, { create: true });
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE procs (id TEXT PRIMARY KEY, session TEXT, lead TEXT, host TEXT, host_pid INTEGER,
      repo TEXT, cwd TEXT NOT NULL, branch TEXT, pgid INTEGER, pid INTEGER, pid_start TEXT,
      cmd TEXT NOT NULL, kind TEXT NOT NULL, port INTEGER, started_at TEXT NOT NULL, rss INTEGER,
      rss_at TEXT, keep INTEGER NOT NULL DEFAULT 0, keep_ref TEXT, ended_at TEXT, end_reason TEXT);
    INSERT INTO meta VALUES ('schema_version', '1');
    INSERT INTO procs (id, cwd, cmd, kind, started_at) VALUES ('p1', '/w', 'bun dev', 'server', '2026-12-01T00:00:00Z');`);
  db.close();
  chmodSync(file, 0o600);
};

test("Given a v1 threads.db with a process row, When this build opens it, Then it is at v2 with the row kept, and links replace while the first logged entry wins", () => {
  const state = mkdtempSync(path.join(os.tmpdir(), "wk-threads-v2-"));
  dirs.push(state);
  v1File(state);
  const store = openThreadsStore({ env: { WORKIT_STATE_DIR: state } });
  try {
    expect(store.db.get("SELECT value FROM meta WHERE key = 'schema_version'")?.value).toBe("2");
    // v2 only adds tables, so an older build that knows v1 keeps opening the file.
    expect(store.db.get("SELECT value FROM meta WHERE key = 'compat_version'")?.value).toBe("1");
    expect(store.db.get("SELECT cmd FROM procs WHERE id = 'p1'")?.cmd).toBe("bun dev");

    const key = { host: "claude-code" as const, session: "s1" };
    expect(sessionLink(store, key)).toBeNull();
    linkSession(store, { ...key, issue: "APP-123", source: "branch", linkedMs: 1 });
    linkSession(store, { ...key, issue: "OPS-7", source: "manual", linkedMs: 2 });
    expect(sessionLink(store, key)).toEqual({
      ...key,
      issue: "OPS-7",
      source: "manual",
      linkedMs: 2,
    });
    expect(sessionLink(store, { host: "codex", session: "s1" })).toBeNull();

    const entry = { ...key, issue: "OPS-7", minutes: 8, dayMs: 0, remoteId: "4-21", loggedMs: 3 };
    recordLogged(store, entry);
    recordLogged(store, { ...entry, minutes: 99, remoteId: "4-22" });
    expect(loggedTime(store, { ...key, issue: "OPS-7" })).toEqual(entry);
    expect(loggedTime(store, { ...key, issue: "APP-123" })).toBeNull();
  } finally {
    store.close();
  }
});
