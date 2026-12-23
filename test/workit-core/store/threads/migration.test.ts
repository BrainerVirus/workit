// threads.db v2 (docs/specs/threads.md#v2): a v1 file a released Workit wrote
// migrates in place, keeping its process rows, and stays open to older builds.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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

test("Given a v1 threads.db with a process row, When this build opens it, Then it is at v2 with the row kept and v1 builds still allowed", () => {
  const state = mkdtempSync(path.join(os.tmpdir(), "wk-threads-v2-"));
  dirs.push(state);
  v1File(state);
  const store = openThreadsStore({ env: { WORKIT_STATE_DIR: state } });
  try {
    expect(store.db.get("SELECT value FROM meta WHERE key = 'schema_version'")?.value).toBe("2");
    // v2 only adds tables, so an older build that knows v1 keeps opening the file.
    expect(store.db.get("SELECT value FROM meta WHERE key = 'compat_version'")?.value).toBe("1");
    expect(store.db.get("SELECT cmd FROM procs WHERE id = 'p1'")?.cmd).toBe("bun dev");
  } finally {
    store.close();
  }
});
