// #1057 step 10: `workit sessions resume <id>` resumes a session in its own
// host, and `workit sessions continue-in <id> --host <h>` starts it in
// another host with a short resume brief as the first prompt. Both run from
// the session's cwd; `--print` prints the argv instead of running it.
import { FOLDER, pasteBoard, posix, SHELLS } from "@/test/shared/helpers/paste";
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
const SUBAGENT_LEAD = "11111111-1111-4111-8111-111111111111";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The fixture transcripts with their cwd pointed at `work` (a real directory unless `missing`). */
const setup = (options: { missing?: boolean; deep?: boolean; folder?: string } = {}) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wk-sessions-resume-"));
  dirs.push(root);
  const projects = path.join(root, "projects");
  cpSync(FIXTURE, projects, { recursive: true });
  // deep: a ~3.6 KB cwd of two-byte characters, so the head lines alone pass the 4 KB brief cap.
  const work = options.deep
    ? path.join(root, ...Array.from({ length: 18 }, () => "é".repeat(100)))
    : path.join(root, options.folder ?? "work");
  if (!options.missing) mkdirSync(work, { recursive: true });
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

type Launch = { host: string; id: string; cwd: string; argv: string[]; brief?: string };

test("Given a Claude Code session, When `workit sessions resume <id> --print` runs, Then it prints `claude --resume <id>` with the session cwd", async () => {
  const { root, env, work } = setup();
  const json = await cli(root, env, ["sessions", "resume", "2222", "--print", "--json"]);
  expect(json.stderr).toBe("");
  expect(json.code).toBe(0);
  const launch = (JSON.parse(json.stdout) as { data: Launch }).data;
  expect(launch).toMatchObject({ host: "claude-code", id: OTHER, cwd: work });
  expect(launch.argv).toEqual(["claude", "--resume", OTHER]);

  const text = await cli(root, env, ["sessions", "resume", OTHER, "--print"]);
  expect(text.code).toBe(0);
  expect(text.stdout).toBe(`cd ${work} && claude --resume ${OTHER}\n`);
});

test("Given a Claude Code session and no --print, When `workit sessions resume <id>` runs, Then it runs `claude --resume <id>` in the session cwd and exits with its status", async () => {
  const { root, env, work } = setup();
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const seen = path.join(root, "seen.txt");
  writeFileSync(
    path.join(bin, "claude"),
    `#!/bin/sh\nprintf '%s|%s' "$PWD" "$*" > '${seen}'\nexit 3\n`,
  );
  chmodSync(path.join(bin, "claude"), 0o755);
  const { code } = await cli(root, { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` }, [
    "sessions",
    "resume",
    OTHER,
  ]);
  expect(code).toBe(3);
  expect(readFileSync(seen, "utf8")).toBe(`${work}|--resume ${OTHER}`);
});

test("Given `continue-in <id> --host opencode --print`, Then the brief (<= 4 KB) is the first prompt and names the source host, id and transcript path", async () => {
  const { root, env, work, transcript } = setup();
  const { code, stdout, stderr } = await cli(root, env, [
    "sessions",
    "continue-in",
    OTHER,
    "--host",
    "opencode",
    "--print",
    "--json",
  ]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  const launch = (JSON.parse(stdout) as { data: Launch }).data;
  expect(launch).toMatchObject({ host: "opencode", id: OTHER, cwd: work });
  expect(launch.argv.slice(0, 2)).toEqual(["opencode", "--prompt"]);
  const brief = launch.argv[2];
  expect(launch.argv).toHaveLength(3);
  expect(brief).toBe(launch.brief ?? "");
  expect(Buffer.byteLength(brief)).toBeLessThanOrEqual(4096);
  expect(brief).toContain("claude-code");
  expect(brief).toContain(OTHER);
  expect(brief).toContain(transcript);
});

test("Given a cwd so long the head lines pass 4 KB, When continue-in --print runs, Then the whole brief stays within 4096 bytes, cut at a character", async () => {
  const { root, env } = setup({ deep: true });
  const { code, stdout } = await cli(root, env, [
    "sessions",
    "continue-in",
    OTHER,
    "--host",
    "codex",
    "--print",
    "--json",
  ]);
  expect(code).toBe(0);
  const brief = (JSON.parse(stdout) as { data: Launch }).data.argv[1] ?? "";
  expect(Buffer.byteLength(brief)).toBeLessThanOrEqual(4096);
  expect(brief).not.toContain("\uFFFD");
  expect(brief.endsWith("workit handoff in the cwd prints the rest")).toBe(true);
});

test("Given a session whose cwd no longer exists, When resume or continue-in runs, Then it refuses with an unblock naming the directory", async () => {
  const { root, env, work } = setup({ missing: true });
  for (const argv of [
    ["sessions", "resume", OTHER, "--print", "--json"],
    ["sessions", "continue-in", OTHER, "--host", "codex", "--print", "--json"],
  ]) {
    const { code, stdout } = await cli(root, env, argv);
    expect(code).not.toBe(0);
    const envelope = JSON.parse(stdout) as { ok: boolean; error: string; unblock?: string };
    expect(envelope.ok).toBe(false);
    expect(envelope.error).toContain(work);
    expect(envelope.unblock).toContain(work);
  }
});

test("Given continue-in without --host, Then it refuses naming the hosts it takes", async () => {
  const { root, env } = setup();
  const { code, stdout } = await cli(root, env, [
    "sessions",
    "continue-in",
    OTHER,
    "--print",
    "--json",
  ]);
  expect(code).not.toBe(0);
  expect((JSON.parse(stdout) as { error: string }).error).toContain("--host");
});

test("Given a subagent transcript, When resume runs, Then it refuses and names the lead session to resume", async () => {
  const { root, env } = setup();
  const list = await cli(root, env, ["sessions", "list", "--json"]);
  const sub = (
    JSON.parse(list.stdout) as { data: { sessions: { id: string; lead: string | null }[] } }
  ).data.sessions.find((row) => row.lead === SUBAGENT_LEAD);
  expect(sub).toBeDefined();
  const { code, stdout } = await cli(root, env, [
    "sessions",
    "resume",
    sub?.id ?? "",
    "--print",
    "--json",
  ]);
  expect(code).not.toBe(0);
  expect((JSON.parse(stdout) as { unblock?: string }).unblock).toContain(
    `workit sessions resume ${SUBAGENT_LEAD}`,
  );
});

test.skipIf(!posix)(
  "Given a session in a folder a shell would split, When the printed resume is pasted elsewhere, Then the host resumes it in that folder",
  async () => {
    const { root, work, env } = setup({ folder: FOLDER });
    const printed = await cli(root, env, ["sessions", "resume", OTHER, "--print"]);
    const board = pasteBoard();
    try {
      for (const shell of SHELLS)
        expect(board.recorded(shell, printed.stdout.trim()), shell).toEqual([
          { tool: "claude", cwd: work, argv: ["--resume", OTHER] },
        ]);
    } finally {
      board.cleanup();
    }
  },
);
