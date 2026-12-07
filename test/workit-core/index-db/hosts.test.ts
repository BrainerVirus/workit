// #1047 step 0: the OpenCode and Codex readers of index.db
// (docs/specs/index-db.md). Each fixture DB is built from the SQL under
// test/fixtures/index-db and must come out of a sync byte for byte unchanged.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { indexDbFile, openIndexDb } from "@/packages/workit-core/src/store/index-db/schema";
import {
  listSessions,
  syncIndex,
  type SessionSummary,
} from "@/packages/workit-core/src/store/index-db/sync";

const FIXTURES = path.resolve(import.meta.dir, "../../fixtures/index-db");
const CANARY = "WORKIT-CANARY-7f3a9c";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-index-hosts-"));
  dirs.push(root);
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    WORKIT_STATE_DIR: path.join(root, "state"),
    WORKIT_CLAUDE_PROJECTS_DIR: path.join(root, "no-claude"),
    WORKIT_CODEX_DIR: path.join(root, "codex"),
    WORKIT_OPENCODE_DATA_DIR: path.join(root, "opencode"),
  };
  return { root, env };
};

/** Builds `file` from a fixture SQL script, in WAL mode like the hosts' own files. */
const build = (file: string, sql: string): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(sql);
  db.close();
};

const sync = (env: NodeJS.ProcessEnv) => {
  const store = openIndexDb(env);
  try {
    return { hosts: syncIndex(store, env), sessions: listSessions(store) };
  } finally {
    store.close();
  }
};

const byId = (sessions: SessionSummary[], id: string): SessionSummary | undefined =>
  sessions.find((session) => session.id === id);

const fingerprint = (file: string) => ({
  sha: createHash("sha256").update(readFileSync(file)).digest("hex"),
  mtimeMs: statSync(file).mtimeMs,
  size: statSync(file).size,
});

test("Given a fixture OpenCode DB, When it is indexed, Then its bytes and mtime are unchanged and session_v2 tokens and cost appear, the child linked to its lead", () => {
  const { env } = setup();
  const file = path.join(env.WORKIT_OPENCODE_DATA_DIR ?? "", "opencode.db");
  build(file, readFileSync(path.join(FIXTURES, "opencode.sql"), "utf8"));
  const before = fingerprint(file);

  const { hosts, sessions } = sync(env);
  expect(fingerprint(file)).toEqual(before);
  expect(hosts.find((host) => host.host === "opencode")).toEqual({
    host: "opencode",
    found: true,
    read: 2,
  });
  expect(byId(sessions, "ses_lead")).toMatchObject({
    host: "opencode",
    lead: null,
    subagent: false,
    model: "opus",
    cwd: "/home/dev/proj",
    startedMs: 1796000000000,
    updatedMs: 1796000900000,
    costMicro: 1_250_000,
    tokens: {
      input: 1000,
      output: 2000,
      reasoning: 300,
      cacheRead: 40000,
      cacheWrite: 5000,
      total: 48300,
    },
  });
  expect(byId(sessions, "ses_child")).toMatchObject({
    lead: "ses_lead",
    subagent: true,
    model: "sonnet",
    costMicro: 500_000,
  });

  // The watermark: a second sync reads only the rows at or after the newest time_updated.
  const again = sync(env);
  expect(again.hosts.find((host) => host.host === "opencode")?.read).toBe(1);
  expect(fingerprint(file)).toEqual(before);
  expect(readFileSync(indexDbFile(env)).includes(CANARY)).toBe(false);
});

test("Given a fixture Codex state_5.sqlite without some optional columns, When it is indexed, Then tokens_used and model appear, the missing columns read null, and an older state file is ignored", () => {
  const { env } = setup();
  const dir = env.WORKIT_CODEX_DIR ?? "";
  build(
    path.join(dir, "state_5.sqlite"),
    readFileSync(path.join(FIXTURES, "codex-state.sql"), "utf8"),
  );
  build(
    path.join(dir, "state_3.sqlite"),
    "CREATE TABLE threads (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, tokens_used INTEGER); INSERT INTO threads VALUES ('old-thread', 1796000000, 1);",
  );
  const before = fingerprint(path.join(dir, "state_5.sqlite"));

  const { hosts, sessions } = sync(env);
  expect(hosts.find((host) => host.host === "codex")).toEqual({
    host: "codex",
    found: true,
    read: 2,
  });
  expect(byId(sessions, "old-thread")).toBeUndefined();
  expect(byId(sessions, "019a0000-0000-7000-8000-000000000001")).toMatchObject({
    host: "codex",
    model: "gpt-6.2-sol",
    cwd: "/home/dev/proj",
    branch: null,
    startedMs: 1796000000000,
    updatedMs: 1796000600000,
    costMicro: null,
    toolCalls: null,
    tokens: { input: null, output: null, total: 12345 },
  });
  expect(byId(sessions, "019a0000-0000-7000-8000-000000000002")).toMatchObject({
    model: null,
    tokens: { total: 678 },
  });
  expect(fingerprint(path.join(dir, "state_5.sqlite"))).toEqual(before);
  expect(readFileSync(indexDbFile(env)).includes(CANARY)).toBe(false);
});

test("Given a Codex state file with no usable threads table, When the index syncs, Then Codex is skipped with a warning and the other hosts still sync", () => {
  const { env } = setup();
  build(path.join(env.WORKIT_CODEX_DIR ?? "", "state_9.sqlite"), "CREATE TABLE other (x INTEGER);");
  build(
    path.join(env.WORKIT_OPENCODE_DATA_DIR ?? "", "opencode.db"),
    readFileSync(path.join(FIXTURES, "opencode.sql"), "utf8"),
  );
  const { hosts, sessions } = sync(env);
  expect(hosts.find((host) => host.host === "codex")?.warning).toContain("no threads table");
  expect(sessions.map((session) => session.host)).toEqual(["opencode", "opencode"]);
});
