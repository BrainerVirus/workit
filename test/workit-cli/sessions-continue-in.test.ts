// #1057 step 10: `workit sessions continue-in <id> --host <h>` starts a session
// in another host with a short resume brief as the first prompt, from the
// session's cwd; `--print` prints the argv instead of running it.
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
import { spawnSync } from "node:child_process";
import { main } from "@/packages/workit-cli/src/main";
import { recordPersonSeen } from "@/packages/workit-core/src/hooks/person-seen";
import { readLedger } from "@/packages/workit-core/src/ledger";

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

test("Given a session and no --print, When `continue-in` runs, Then it runs the host in the session cwd with the brief and exits with its status", async () => {
  const { root, env, work } = setup();
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const seen = path.join(root, "seen.txt");
  writeFileSync(
    path.join(bin, "codex"),
    `#!/bin/sh\nprintf '%s|%s' "$PWD" "$1" > '${seen}'\nexit 3\n`,
  );
  chmodSync(path.join(bin, "codex"), 0o755);
  const { code } = await cli(root, { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` }, [
    "sessions",
    "continue-in",
    OTHER,
    "--host",
    "codex",
  ]);
  expect(code).toBe(3);
  expect(readFileSync(seen, "utf8")).toStartWith(
    `${work}|Continue the work of claude-code session ${OTHER}`,
  );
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

test("Given a session whose cwd no longer exists, When continue-in runs, Then it refuses with an unblock naming the directory", async () => {
  const { root, env, work } = setup({ missing: true });
  const argv = ["sessions", "continue-in", OTHER, "--host", "codex", "--print", "--json"];
  const { code, stdout } = await cli(root, env, argv);
  expect(code).not.toBe(0);
  const envelope = JSON.parse(stdout) as { ok: boolean; error: string; unblock?: string };
  expect(envelope.ok).toBe(false);
  expect(envelope.error).toContain(work);
  expect(envelope.unblock).toContain(work);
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

test("Given a subagent transcript, When continue-in runs, Then it refuses and names the lead session", async () => {
  const { root, env } = setup();
  const list = await cli(root, env, ["sessions", "list", "--json"]);
  const sub = (
    JSON.parse(list.stdout) as { data: { sessions: { id: string; lead: string | null }[] } }
  ).data.sessions.find((row) => row.lead === SUBAGENT_LEAD);
  expect(sub).toBeDefined();
  const { code, stdout } = await cli(root, env, [
    "sessions",
    "continue-in",
    sub?.id ?? "",
    "--host",
    "codex",
    "--print",
    "--json",
  ]);
  expect(code).not.toBe(0);
  expect((JSON.parse(stdout) as { unblock?: string }).unblock).toContain(
    `workit sessions continue-in ${SUBAGENT_LEAD}`,
  );
});

test.skipIf(!posix)(
  "Given a session in a folder a shell would split, When the printed command is pasted elsewhere, Then the host starts in that folder with the whole brief",
  async () => {
    const { root, work, env } = setup({ folder: FOLDER });
    const argv = ["sessions", "continue-in", OTHER, "--host", "claude-code", "--print"];
    const printed = await cli(root, env, argv);
    const envelope = await cli(root, env, [...argv, "--json"]);
    const { brief = "" } = (JSON.parse(envelope.stdout) as { data: Launch }).data;
    const board = pasteBoard();
    try {
      for (const shell of SHELLS)
        expect(board.recorded(shell, printed.stdout.trim()), shell).toEqual([
          { tool: "claude", cwd: work, argv: [brief] },
        ]);
    } finally {
      board.cleanup();
    }
  },
);

test("Given the prompt that `continue-in` starts a host with, or one of a `sessions ask` or `loop` of 5.0.1 that still runs, When that host's prompt hook sees it, Then no person.seen row; the person's own words still write one", async () => {
  const { root, env, work } = setup();
  spawnSync("git", ["init", "-q", work], { timeout: 30_000 });
  mkdirSync(path.join(work, ".git", "workit"));
  const argv = ["sessions", "continue-in", "2222", "--host", "opencode", "--print", "--json"];
  const { brief } = (JSON.parse((await cli(root, env, argv)).stdout) as { data: Launch }).data;
  const asked = `Answer a question about claude-code session ${OTHER} from its transcript; read only, change nothing.\nsource: claude-code session ${OTHER}, last active -\n\nQuestion: what failed?`;
  const looped = `Workit sessions loop loop-abc12345 (round 1/3)\nworktree: ${work}\n\nfix the tests`;
  const seen = (prompt: string, host: "opencode" | "codex_cli") => {
    recordPersonSeen(
      {
        host,
        cwd: work,
        session: { id: `s-${host}`, agentId: null, agentType: null, parentId: null },
        permissionMode: null,
        transcriptPath: null,
        event: { kind: "context.turn", prompt },
      },
      prompt,
    );
    const ledger = readLedger(work);
    if (!ledger.ok) throw new Error(ledger.error);
    return ledger.value.rows.filter((row) => row.type === "person.seen").length;
  };
  for (const host of ["opencode", "codex_cli"] as const)
    for (const prompt of [brief ?? "", asked, looped]) expect(seen(prompt, host)).toBe(0);
  expect(seen("Continue the work of codex session 12, please", "opencode")).toBe(1);
});
