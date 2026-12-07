// `workit sessions list` (#1047 step 0): syncs index.db from the fixture
// host stores, then lists every session (docs/specs/index-db.md).
import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";

const FIXTURE = path.resolve(import.meta.dir, "../fixtures/index-db/claude-projects");
const LEAD = "11111111-1111-4111-8111-111111111111";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-sessions-"));
  dirs.push(root);
  cpSync(FIXTURE, path.join(root, "projects"), { recursive: true });
  return {
    root,
    env: {
      ...process.env,
      WORKIT_STATE_DIR: path.join(root, "state"),
      WORKIT_CLAUDE_PROJECTS_DIR: path.join(root, "projects"),
      WORKIT_CODEX_DIR: path.join(root, "no-codex"),
      WORKIT_OPENCODE_DATA_DIR: path.join(root, "no-opencode"),
    },
  };
};

const cli = async (root: string, env: NodeJS.ProcessEnv, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd: root,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

type Listed = { id: string; host: string; lead: string | null; tokens: { total: number } };

test("Given a fixture Claude Code projects dir, When `workit sessions list --json` runs, Then it lists both sessions and the subagent linked to its lead, newest first", async () => {
  const { root, env } = setup();
  const { code, stdout, stderr } = await cli(root, env, ["sessions", "list", "--json"]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  const envelope = JSON.parse(stdout) as {
    ok: boolean;
    data: { sessions: Listed[]; sync: { host: string; found: boolean }[] };
  };
  expect(envelope.ok).toBe(true);
  expect(
    envelope.data.sessions.map(({ id, lead, tokens }) => ({ id, lead, total: tokens.total })),
  ).toEqual([
    { id: "22222222-2222-4222-8222-222222222222", lead: null, total: 300 },
    { id: LEAD, lead: null, total: 402 },
    { id: "agent-a1", lead: LEAD, total: 14 },
  ]);
  expect(envelope.data.sync.map(({ host, found }) => [host, found])).toEqual([
    ["claude-code", true],
    ["codex", false],
    ["opencode", false],
  ]);
});

test("Given the fixture, When `workit sessions list` runs for a person, Then each session is one line naming host, id, lead, model, tokens and cwd", async () => {
  const { root, env } = setup();
  const { code, stdout } = await cli(root, env, ["sessions", "list"]);
  expect(code).toBe(0);
  expect(stdout.trimEnd().split("\n")).toEqual([
    "2026-12-02T09:00:02.000Z  claude-code  22222222-2222-4222-8222-222222222222  claude-opus-5-5  300 tokens  /home/dev/proj",
    `2026-12-01T10:05:00.000Z  claude-code  ${LEAD}  claude-opus-5-5  402 tokens  /home/dev/proj`,
    `2026-12-01T10:02:30.000Z  claude-code  agent-a1  lead ${LEAD}  claude-sonnet-5  14 tokens  /home/dev/proj`,
  ]);
});

test("Given an unknown flag or subcommand, When `workit sessions` runs, Then it exits 2 naming the usage", async () => {
  const { root, env } = setup();
  const flag = await cli(root, env, ["sessions", "list", "--all"]);
  expect(flag.code).toBe(2);
  expect(flag.stderr).toContain("--all");
  const sub = await cli(root, env, ["sessions", "show"]);
  expect(sub.code).toBe(2);
  expect(sub.stderr).toContain("workit sessions list");
});

test("Given three indexed sessions, When `workit sessions list --limit 1` runs, Then it prints the newest one and says how many it left out; --limit 0 lists all", async () => {
  const { root, env } = setup();
  const one = await cli(root, env, ["sessions", "list", "--limit", "1"]);
  expect(one.code).toBe(0);
  expect(one.stdout.trimEnd().split("\n")).toEqual([
    "2026-12-02T09:00:02.000Z  claude-code  22222222-2222-4222-8222-222222222222  claude-opus-5-5  300 tokens  /home/dev/proj",
    "1 of 3 sessions (--limit 0 lists all)",
  ]);
  const json = await cli(root, env, ["sessions", "list", "--limit=0", "--json"]);
  const data = (JSON.parse(json.stdout) as { data: { sessions: Listed[]; total: number } }).data;
  expect([data.sessions.length, data.total]).toEqual([3, 3]);
  const bad = await cli(root, env, ["sessions", "list", "--limit", "few"]);
  expect(bad.code).toBe(2);
  expect(bad.stderr).toContain("--limit takes a whole number");
});
