import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { spawnHeavyTimeout } from "../shared/timeouts";

// #1230: the task families (`task list`, `handoff --task`) ignored the caller's
// cwd and output and read process.cwd()'s checkout, so an in-process caller in
// another repo got that repo's tasks (and, here, this checkout's whole ledger).

setDefaultTimeout(spawnHeavyTimeout());

let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-task-family-io-config-");
});
afterAll(() => configHome.restore());

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): void => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
};

const repo = (): string => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "wk-task-family-io-"));
  dirs.push(cwd);
  git(cwd, "init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    ["core.hooksPath", path.join(cwd, ".nohooks")],
  ])
    git(cwd, "config", key, value);
  writeFileSync(path.join(cwd, "README.md"), "# app\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "chore: base");
  git(cwd, "checkout", "-qb", "feature/x");
  return cwd;
};

const run = async (cwd: string, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "s-lead" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

test("Given a task in a repo other than the process cwd, When `task list` runs there in-process, Then it lists that repo's task on the caller's stdout", async () => {
  const cwd = repo();
  const started = await run(cwd, ["task", "start", "family io objective", "--json"]);
  expect(started.code, started.stderr + started.stdout).toBe(0);

  const listed = await run(cwd, ["task", "list", "--json"]);
  expect(listed.code, listed.stderr + listed.stdout).toBe(0);
  const objectives = (listed.json().data as Array<{ objective: string }>).map(
    (task) => task.objective,
  );
  expect(objectives).toEqual(["family io objective"]);
});

test("Given a task in a repo other than the process cwd, When `handoff --task` runs there in-process, Then it finds the task and answers on the caller's stdout", async () => {
  const cwd = repo();
  const started = await run(cwd, ["task", "start", "handoff io objective", "--json"]);
  expect(started.code, started.stderr + started.stdout).toBe(0);
  const id = started.json().data.task.id as string;

  const handed = await run(cwd, ["handoff", "--task", id, "--json"]);
  expect(handed.code, handed.stderr + handed.stdout).toBe(0);
  expect(handed.stdout).toContain(id);
});
