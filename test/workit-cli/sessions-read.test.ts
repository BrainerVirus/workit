// #1057 step 10: `workit sessions show <id|prefix>` and `workit sessions
// search <q>` over index.db, synced from the fixture host stores first; a host
// reader that fails is a warning while the other hosts still list.
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";

const FIXTURE = path.resolve(import.meta.dir, "../fixtures/index-db/claude-projects");
const LEAD = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-sessions-read-"));
  dirs.push(root);
  const projects = path.join(root, "projects");
  cpSync(FIXTURE, projects, { recursive: true });
  return {
    root,
    projects,
    env: {
      ...process.env,
      WORKIT_STATE_DIR: path.join(root, "state"),
      WORKIT_CLAUDE_PROJECTS_DIR: projects,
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

type Shown = {
  host: string;
  id: string;
  cwd: string | null;
  branch: string | null;
  model: string | null;
  startedMs: number | null;
  updatedMs: number | null;
  tokens: { total: number };
  title: string | null;
};

test("Given a unique id prefix, When `workit sessions show <prefix> --json` runs, Then it prints that session's host, id, cwd, branch, model, times, token totals and the title read from its transcript", async () => {
  const { root, env, projects } = setup();
  appendFileSync(
    path.join(projects, "-home-dev-proj", `${OTHER}.jsonl`),
    `${JSON.stringify({ type: "ai-title", aiTitle: "Fix the login form", sessionId: OTHER })}\n`,
  );
  const { code, stdout, stderr } = await cli(root, env, ["sessions", "show", "2222", "--json"]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  const { session } = (JSON.parse(stdout) as { data: { session: Shown } }).data;
  expect(session).toMatchObject({
    host: "claude-code",
    id: OTHER,
    cwd: "/home/dev/proj",
    branch: "feature/x",
    model: "claude-opus-5-5",
    startedMs: Date.parse("2026-12-02T09:00:00.000Z"),
    updatedMs: Date.parse("2026-12-02T09:00:02.000Z"),
    tokens: { total: 300 },
    title: "Fix the login form",
  });
  const human = await cli(root, env, ["sessions", "show", "2222"]);
  expect(human.code).toBe(0);
  expect(human.stdout).toContain("title    Fix the login form");
  expect(human.stdout).toContain(`id       ${OTHER}`);
});

test("Given an ambiguous prefix or none matching, When `workit sessions show` runs, Then it exits invalid_input listing the candidates, or naming the prefix", async () => {
  const { root, env } = setup();
  writeFileSync(
    path.join(
      env.WORKIT_CLAUDE_PROJECTS_DIR,
      "-home-dev-proj",
      "11119999-0000-4000-8000-000000000000.jsonl",
    ),
    `${JSON.stringify({ type: "user", cwd: "/home/dev/proj", timestamp: "2026-12-03T00:00:00.000Z", message: { content: "hi" } })}\n`,
  );
  const ambiguous = await cli(root, env, ["sessions", "show", "1111", "--json"]);
  expect(ambiguous.code).toBe(2);
  const envelope = JSON.parse(ambiguous.stdout) as {
    code: string;
    error: string;
    data: { candidates: { id: string }[] };
  };
  expect(envelope.code).toBe("invalid_input");
  expect(envelope.data.candidates.map((c) => c.id).toSorted()).toEqual([
    LEAD,
    "11119999-0000-4000-8000-000000000000",
  ]);
  expect(envelope.error).toContain(LEAD);
  const none = await cli(root, env, ["sessions", "show", "ffff"]);
  expect(none.code).toBe(2);
  expect(none.stderr).toContain("ffff");
  const missing = await cli(root, env, ["sessions", "show"]);
  expect(missing.code).toBe(2);
  expect(missing.stderr).toContain("workit sessions show <id|prefix>");
});

test("Given `search <q> --host claude-code --since <date>`, Then only sessions matching the query in that window are listed", async () => {
  const { root, env } = setup();
  const ids = async (argv: string[]) => {
    const { code, stdout, stderr } = await cli(root, env, [
      "sessions",
      "search",
      ...argv,
      "--json",
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    return (JSON.parse(stdout) as { data: { sessions: { id: string }[] } }).data.sessions.map(
      (s) => s.id,
    );
  };
  expect(await ids(["proj", "--host", "claude-code"])).toEqual([OTHER, LEAD, "agent-a1"]);
  expect(await ids(["proj", "--host", "claude-code", "--since", "2026-12-02"])).toEqual([OTHER]);
  expect(await ids(["sonnet"])).toEqual(["agent-a1"]);
  expect(await ids(["claude", "--repo", "/home/dev/proj"])).toEqual([OTHER, LEAD, "agent-a1"]);
  expect(await ids(["claude", "--repo", "/home/dev/pro"])).toEqual([]);
  expect(await ids(["proj", "--host", "codex"])).toEqual([]);
  const human = await cli(root, env, ["sessions", "search", "nothing-matches"]);
  expect(human.stdout.trim()).toBe("no sessions match");
  const bad = await cli(root, env, ["sessions", "search", "x", "--since", "yesterday"]);
  expect(bad.code).toBe(2);
  expect(bad.stderr).toContain("--since takes a date as YYYY-MM-DD");
  const host = await cli(root, env, ["sessions", "search", "x", "--host", "vim"]);
  expect(host.code).toBe(2);
  expect(host.stderr).toContain("--host");
});

test("Given a Codex store that cannot be read, When `list` or `search` runs, Then the Claude Code sessions still list and a warning names codex", async () => {
  const { root, env } = setup();
  mkdirSync(env.WORKIT_CODEX_DIR, { recursive: true });
  writeFileSync(path.join(env.WORKIT_CODEX_DIR, "state_5.sqlite"), "not a database at all");
  for (const argv of [["list"], ["search", "proj"]]) {
    const { code, stdout, stderr } = await cli(root, env, ["sessions", ...argv, "--json"]);
    expect(code).toBe(0);
    expect(stderr).toMatch(/warning: codex: /u);
    const envelope = JSON.parse(stdout) as {
      data: { sessions: { id: string }[] };
      warnings: string[];
    };
    expect(envelope.data.sessions.map((s) => s.id)).toEqual([OTHER, LEAD, "agent-a1"]);
    expect(envelope.warnings).toEqual([expect.stringMatching(/^codex: /u)]);
  }
});
