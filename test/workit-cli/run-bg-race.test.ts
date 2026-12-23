// Audit N6: `workit run --bg` reserves its row before it spawns anything, so
// two starts of one server at once leave one running and the other names it.
// Real CLI processes; every server the test starts is killed in afterEach.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { openThreadsStore } from "@/packages/workit-core/src/store/threads/store";

setDefaultTimeout(60_000);

const MAIN = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
const dirs: string[] = [];
const states: NodeJS.ProcessEnv[] = [];

const rows = (env: NodeJS.ProcessEnv) => {
  const store = openThreadsStore({ env });
  try {
    return store.db.all("SELECT * FROM procs ORDER BY started_at, id");
  } finally {
    store.close();
  }
};

afterEach(() => {
  for (const env of states.splice(0))
    for (const row of rows(env))
      if (row.pgid)
        try {
          process.kill(-Number(row.pgid), "SIGKILL");
        } catch {}
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const setup = () => {
  const root = temp("wk-race-");
  spawnSync("git", ["init", "-q", "-b", "feature/race", root], { timeout: 20_000 });
  const config = temp("wk-race-config-");
  writeFileSync(
    path.join(config, "workspaces.json"),
    JSON.stringify({ workspaces: [{ name: "here", glob: "**", resources: { scope: false } }] }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH,
    WORKIT_SESSION_ID: "s-race",
    WORKIT_HOST: "claude-code",
    WORKIT_WORKSPACE_ROOT: "",
    WORKIT_STATE_DIR: temp("wk-race-state-"),
    WORKIT_CONFIG_DIR: config,
    WORKIT_LEASE: "",
  };
  states.push(env);
  const ran = temp("wk-race-ran-");
  // Each server that really starts leaves a file named by its pid.
  const server = ["sh", "-c", `touch ${ran}/$$; echo http://localhost:4377/; exec sleep 60`];
  return { root, env, server, started: () => readdirSync(ran).length };
};

const start = (cwd: string, env: NodeJS.ProcessEnv, command: string[]) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [MAIN, "run", "--bg", "--json", "--", ...command], {
      cwd,
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

test("Given two processes starting one server at the same time, Then one server runs and both answers name it", async () => {
  const { root, env, server, started } = setup();
  const results = await Promise.all([start(root, env, server), start(root, env, server)]);
  for (const result of results) expect(result.code, result.stderr + result.stdout).toBe(0);
  const answers = results.map((result) => JSON.parse(result.stdout).data);
  expect(started()).toBe(1);
  expect(answers[0].id).toBe(answers[1].id);
  expect(answers[0].pid).toBe(answers[1].pid);
  expect(answers.filter((answer) => answer.existing)).toHaveLength(1);
  expect(rows(env).filter((row) => row.ended_at === null)).toHaveLength(1);
});

test("Given a start whose command cannot run, Then its row is ended and the next start runs", async () => {
  const { root, env, server, started } = setup();
  const failed = await start(root, env, [path.join(root, "no-such-command")]);
  expect(failed.code).not.toBe(0);
  expect(rows(env).filter((row) => row.ended_at === null)).toHaveLength(0);
  const next = await start(root, env, server);
  expect(next.code, next.stderr).toBe(0);
  expect(started()).toBe(1);
  expect(existsSync(JSON.parse(next.stdout).data.log)).toBe(true);
});
