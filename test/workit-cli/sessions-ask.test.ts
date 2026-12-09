// #1057 step 10: `workit sessions ask <id> <question>` answers a question about
// a session by running a host headless (`claude -p`, `codex exec`,
// `opencode run`, `agent -p`, `pi -p`) from the session's cwd, its prompt the
// question plus the brief and transcript pointer; `--print` prints the argv.
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";

const FIXTURE = path.resolve(import.meta.dir, "../fixtures/index-db/claude-projects");
const OTHER = "22222222-2222-4222-8222-222222222222";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-sessions-ask-"));
  dirs.push(root);
  const projects = path.join(root, "projects");
  cpSync(FIXTURE, projects, { recursive: true });
  const work = path.join(root, "work");
  mkdirSync(work, { recursive: true });
  const transcript = path.join(projects, "-home-dev-proj", `${OTHER}.jsonl`);
  writeFileSync(transcript, readFileSync(transcript, "utf8").replaceAll("/home/dev/proj", work));
  return {
    root,
    work,
    transcript,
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

type Launch = { host: string; id: string; cwd: string; argv: string[]; prompt?: string };

test('Given `sessions ask <id> "what failed?" --print`, Then it prints the headless argv and a prompt holding the question, source and transcript', async () => {
  const { root, env, work, transcript } = setup();
  const json = await cli(root, env, [
    "sessions",
    "ask",
    "2222",
    "what failed?",
    "--print",
    "--json",
  ]);
  expect(json.stderr).toBe("");
  expect(json.code).toBe(0);
  const launch = (JSON.parse(json.stdout) as { data: Launch }).data;
  expect(launch).toMatchObject({ host: "claude-code", id: OTHER, cwd: work });
  expect(launch.argv.slice(0, 2)).toEqual(["claude", "-p"]);
  expect(launch.argv).toHaveLength(3);
  const prompt = launch.argv[2];
  expect(prompt).toBe(launch.prompt ?? "");
  expect(prompt).toContain("what failed?");
  expect(prompt).toContain(OTHER);
  expect(prompt).toContain(transcript);
  expect(prompt).not.toContain("Continue the work");

  const text = await cli(root, env, ["sessions", "ask", OTHER, "what", "failed?", "--print"]);
  expect(text.code).toBe(0);
  expect(text.stdout.startsWith(`cd ${work} && claude -p '`)).toBe(true);
  expect(text.stdout).toContain("what failed?");
});

test("Given --host, When ask --print runs, Then the named host's headless form asks it", async () => {
  const { root, env } = setup();
  const expected: Record<string, string[]> = {
    codex: ["codex", "exec"],
    opencode: ["opencode", "run"],
    cursor: ["agent", "-p"],
    pi: ["pi", "-p"],
  };
  for (const [host, head] of Object.entries(expected)) {
    const { code, stdout } = await cli(root, env, [
      "sessions",
      "ask",
      OTHER,
      "why?",
      "--host",
      host,
      "--print",
      "--json",
    ]);
    expect(code).toBe(0);
    const launch = (JSON.parse(stdout) as { data: Launch }).data;
    expect(launch.host).toBe(host);
    expect(launch.argv.slice(0, 2)).toEqual(head);
  }
});

test("Given no --print, When ask runs, Then it runs the host headless in the session cwd, says where the question goes, and exits with its status", async () => {
  const { root, env, work } = setup();
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const seen = path.join(root, "seen.txt");
  writeFileSync(
    path.join(bin, "claude"),
    `#!/bin/sh\nprintf '%s|%s' "$PWD" "$1" > '${seen}'\nexit 4\n`,
  );
  chmodSync(path.join(bin, "claude"), 0o755);
  const { code, stderr } = await cli(root, { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` }, [
    "sessions",
    "ask",
    OTHER,
    "what failed?",
  ]);
  expect(code).toBe(4);
  expect(readFileSync(seen, "utf8")).toBe(`${work}|-p`);
  expect(stderr).toContain("claude-code");
});

test("Given ask without a question, Then it refuses naming its usage", async () => {
  const { root, env } = setup();
  const { code, stdout } = await cli(root, env, ["sessions", "ask", OTHER, "--print", "--json"]);
  expect(code).not.toBe(0);
  expect((JSON.parse(stdout) as { error: string }).error).toContain("workit sessions ask");
});
