// #1057 step 10: picking indexed sessions for `workit sessions show` and
// `search` (prefix match, filters) and the title read lazily from the host's
// own store at display time, never from index.db.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  filterSessions,
  matchPrefix,
  sessionTitle,
} from "@/packages/workit-core/src/store/index-db/query";
import type { SessionSummary } from "@/packages/workit-core/src/store/index-db/sync";

const FIXTURES = path.resolve(import.meta.dir, "../../../fixtures/index-db");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tmp = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-index-query-"));
  dirs.push(root);
  return root;
};

const session = (over: Partial<SessionSummary>): SessionSummary => ({
  host: "claude-code",
  id: "x",
  lead: null,
  subagent: false,
  startedMs: null,
  updatedMs: null,
  model: null,
  cwd: null,
  branch: null,
  tokens: {
    input: null,
    output: null,
    reasoning: null,
    cacheRead: null,
    cacheWrite: null,
    total: 0,
  },
  costMicro: null,
  toolCalls: null,
  workitCalls: null,
  hookDenials: null,
  refusals: null,
  handoffs: null,
  refusalCodes: {},
  ...over,
});

const SESSIONS = [
  session({
    id: "abc-1",
    host: "claude-code",
    cwd: "/home/dev/proj",
    branch: "feature/login",
    model: "claude-opus-5-5",
    updatedMs: Date.parse("2026-12-05T00:00:00Z"),
  }),
  session({
    id: "abd-2",
    host: "codex",
    cwd: "/home/dev/proj/sub",
    branch: "main",
    model: "gpt-6",
    updatedMs: Date.parse("2026-12-06T00:00:00Z"),
  }),
  session({
    id: "zzz-3",
    host: "claude-code",
    cwd: "/home/dev/project-two",
    branch: "main",
    model: "claude-sonnet-5",
    updatedMs: Date.parse("2026-11-01T00:00:00Z"),
  }),
];

test("Given a unique prefix, an exact id among longer ones, an ambiguous prefix and no match, Then matchPrefix returns the one session, the exact one, every candidate, or none", () => {
  expect(matchPrefix(SESSIONS, "abc").map((s) => s.id)).toEqual(["abc-1"]);
  expect(matchPrefix(SESSIONS, "ab").map((s) => s.id)).toEqual(["abc-1", "abd-2"]);
  expect(matchPrefix(SESSIONS, "nope")).toEqual([]);
  const exact = [session({ id: "ab" }), ...SESSIONS];
  expect(matchPrefix(exact, "ab").map((s) => s.id)).toEqual(["ab"]);
});

test("Given a query, host, repo and since, Then filterSessions keeps the sessions matching every one, the query on id, cwd, branch or model, case-insensitive", () => {
  const ids = (filter: Parameters<typeof filterSessions>[1]) =>
    filterSessions(SESSIONS, filter).map((s) => s.id);
  expect(ids({})).toEqual(["abc-1", "abd-2", "zzz-3"]);
  expect(ids({ query: "LOGIN" })).toEqual(["abc-1"]);
  expect(ids({ query: "sonnet" })).toEqual(["zzz-3"]);
  expect(ids({ query: "abd" })).toEqual(["abd-2"]);
  expect(ids({ query: "main", host: "claude-code" })).toEqual(["zzz-3"]);
  // --repo is the directory and everything under it, never a sibling with the same prefix.
  expect(ids({ repo: "/home/dev/proj" })).toEqual(["abc-1", "abd-2"]);
  expect(ids({ repo: "/home/dev/proj/" })).toEqual(["abc-1", "abd-2"]);
  expect(ids({ sinceMs: Date.parse("2026-12-01T00:00:00Z") })).toEqual(["abc-1", "abd-2"]);
  expect(ids({ query: "main", sinceMs: Date.parse("2026-12-01T00:00:00Z") })).toEqual(["abd-2"]);
});

test("Given a Claude Code transcript with an ai-title then a custom title, Then sessionTitle reads the latest custom title; with only ai-titles, the latest of those; with none, null", () => {
  const root = tmp();
  const project = path.join(root, "projects", "-home-dev-proj");
  mkdirSync(path.join(project, "lead", "subagents"), { recursive: true });
  const line = (value: object) => `${JSON.stringify(value)}\n`;
  writeFileSync(
    path.join(project, "s1.jsonl"),
    line({ type: "user", message: { content: "hello" } }) +
      line({ type: "ai-title", aiTitle: "First guess", sessionId: "s1" }) +
      line({ type: "custom-title", customTitle: "Named by me", sessionId: "s1" }) +
      line({ type: "ai-title", aiTitle: "Later guess", sessionId: "s1" }),
  );
  writeFileSync(
    path.join(project, "s2.jsonl"),
    line({ type: "ai-title", aiTitle: "Old", sessionId: "s2" }) +
      line({ type: "ai-title", aiTitle: "New", sessionId: "s2" }),
  );
  writeFileSync(path.join(project, "lead", "subagents", "agent-1.jsonl"), line({ type: "user" }));
  const env = { HOME: root, WORKIT_CLAUDE_PROJECTS_DIR: path.join(root, "projects") };
  expect(sessionTitle(env, "claude-code", "s1")).toBe("Named by me");
  expect(sessionTitle(env, "claude-code", "s2")).toBe("New");
  expect(sessionTitle(env, "claude-code", "agent-1")).toBeNull();
  expect(sessionTitle(env, "claude-code", "missing")).toBeNull();
});

test("Given Codex and OpenCode stores, Then sessionTitle reads the thread or session title from them read-only, and null for an unknown id or a missing store", () => {
  const root = tmp();
  const build = (file: string, sql: string) => {
    mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    db.exec(sql);
    db.close();
  };
  build(
    path.join(root, "codex", "state_5.sqlite"),
    readFileSync(path.join(FIXTURES, "codex-state.sql"), "utf8"),
  );
  build(
    path.join(root, "opencode", "opencode.db"),
    readFileSync(path.join(FIXTURES, "opencode.sql"), "utf8"),
  );
  const env = {
    HOME: root,
    WORKIT_CODEX_DIR: path.join(root, "codex"),
    WORKIT_OPENCODE_DATA_DIR: path.join(root, "opencode"),
  };
  expect(sessionTitle(env, "codex", "019a0000-0000-7000-8000-000000000002")).toBe("hello");
  expect(sessionTitle(env, "opencode", "ses_child")).toBe("child");
  expect(sessionTitle(env, "opencode", "ses_none")).toBeNull();
  expect(
    sessionTitle({ HOME: root, WORKIT_CODEX_DIR: path.join(root, "none") }, "codex", "x"),
  ).toBeNull();
  expect(sessionTitle(env, "unknown", "x")).toBeNull();
});
