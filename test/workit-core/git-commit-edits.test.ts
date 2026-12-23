// Audit N7: `workit git commit -- <path>` of a partly staged file holds the
// unstaged rest aside while the hooks run. A file somebody edits meanwhile
// keeps that edit and the unstaged rest: merged, or both kept and named.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { makeRemoteRepo, type RemoteRepo } from "@/test/shared/helpers/git-remote";

setDefaultTimeout(60_000);

let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-git-edits-");
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
});
afterAll(() => configHome.restore());

const repos: RemoteRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.cleanup();
});

const BASE = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n";
const STAGED = "A\nb\nc\nd\ne\nf\ng\nh\ni\nj\n";
const ORIGINAL = "A\nb\nc\nd\ne\nf\ng\nh\ni\nJ\n";

/** f.txt with its first line staged and its last line unstaged, and `hook` as pre-commit. */
const partly = (hook: string) => {
  const repo = makeRemoteRepo();
  repos.push(repo);
  repo.git("config", "core.autocrlf", "false");
  repo.write("f.txt", BASE);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "chore: f");
  repo.git("checkout", "-q", "-b", "feature/x");
  const hookFile = path.join(repo.root, "hooks", "pre-commit");
  writeFileSync(hookFile, `#!/bin/sh\nset -e\n${hook}\n`);
  chmodSync(hookFile, 0o755);
  repo.write("f.txt", STAGED);
  repo.git("add", "f.txt");
  repo.write("f.txt", ORIGINAL);
  const store = path.join(repo.cwd, ".git", "workit");
  return {
    ...repo,
    text: () => readFileSync(path.join(repo.cwd, "f.txt"), "utf8"),
    stores: () =>
      existsSync(store)
        ? readdirSync(store)
            .filter((name) => name.startsWith("unstaged-"))
            .map((name) => path.join(store, name))
        : [],
  };
};

/** A slow hook: says it runs, then waits until another process has written its edit. */
const SLOW = "touch ../hook-runs\nwhile [ ! -e ../edited ]; do sleep 0.05; done";

/** Another process that waits for the slow hook and then writes `text` to f.txt. */
const editor = (repo: { root: string; cwd: string }, text: string) =>
  spawn(
    "sh",
    [
      "-c",
      'while [ ! -e ../hook-runs ]; do sleep 0.05; done; printf %s "$EDIT" > f.txt; touch ../edited',
    ],
    { cwd: repo.cwd, env: { ...process.env, PATH: process.env.PATH, EDIT: text }, stdio: "ignore" },
  );

const commit = async (cwd: string) => {
  let said = "";
  const code = await main(["git", "commit", "-m", "feat: x", "--", "f.txt"], {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (said += text),
    stderr: (text) => void (said += text),
  });
  return { code, said };
};

test("Given a partial commit with a slow hook, When another process edits an untouched line meanwhile, Then the file holds the edit and the unstaged rest", async () => {
  const repo = partly(SLOW);
  editor(repo, STAGED.replace("e\n", "edited\n"));

  const result = await commit(repo.cwd);
  expect(result.code, result.said).toBe(0);
  expect(repo.git("show", "HEAD:f.txt")).toBe(STAGED.trim());
  expect(repo.text()).toBe("A\nb\nc\nd\nedited\nf\ng\nh\ni\nJ\n");
  expect(result.said).toContain("f.txt was edited while the commit ran");
  expect(repo.stores()).toEqual([]);
});

test("Given a partial commit with a slow hook, When another process edits the line that has the unstaged change, Then the file holds the edit, the unstaged version is kept and both are named", async () => {
  const repo = partly(SLOW);
  editor(repo, STAGED.replace("j\n", "other\n"));

  const result = await commit(repo.cwd);
  expect(result.code, result.said).toBe(0);
  expect(repo.text()).toBe("A\nb\nc\nd\ne\nf\ng\nh\ni\nother\n");
  const [store] = repo.stores();
  expect(readFileSync(path.join(store, "0"), "utf8")).toBe(ORIGINAL);
  expect(result.said).toContain("f.txt was edited while the commit ran");
  expect(result.said).toContain(path.join(store, "0"));
});

test("Given a hook that refuses the commit after an edit, Then the edit and the unstaged rest are both in the file", async () => {
  const repo = partly(`${SLOW}\nexit 1`);
  editor(repo, STAGED.replace("e\n", "edited\n"));

  const result = await commit(repo.cwd);
  expect(result.code).toBe(1);
  expect(repo.text()).toBe("A\nb\nc\nd\nedited\nf\ng\nh\ni\nJ\n");
});

test("Given a formatter hook that rewrites and stages the file, Then HEAD has its output and the working tree its exact original", async () => {
  const repo = partly("sed 's/^A$/A;/' f.txt > ../f && cat ../f > f.txt && git add f.txt");

  const result = await commit(repo.cwd);
  expect(result.code, result.said).toBe(0);
  expect(repo.git("show", "HEAD:f.txt")).toBe(STAGED.replace("A\n", "A;\n").trim());
  expect(repo.text()).toBe(ORIGINAL);
  expect(repo.stores()).toEqual([]);
});

test("Given a formatter hook that stages its output and an edit after it, Then the file is the original plus the edit, without the formatter's output", async () => {
  const repo = partly(`sed 's/^A$/A;/' f.txt > ../f && cat ../f > f.txt && git add f.txt\n${SLOW}`);
  editor(repo, STAGED.replace("A\n", "A;\n").replace("e\n", "edited\n"));

  const result = await commit(repo.cwd);
  expect(result.code, result.said).toBe(0);
  expect(repo.text()).toBe("A\nb\nc\nd\nedited\nf\ng\nh\ni\nJ\n");
});

// Windows has no process group to kill.
test.skipIf(process.platform === "win32")(
  "Given a commit killed while its hook ran, When the next commit runs, Then the unstaged rest is back and that commit did not record it",
  async () => {
    const repo = partly("touch ../hook-runs\nwhile [ ! -e ../edited ]; do sleep 0.05; done");
    const cli = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
    const killed = spawn(process.execPath, [cli, "git", "commit", "-m", "feat: x", "--", "f.txt"], {
      cwd: repo.cwd,
      env: { ...process.env, PATH: process.env.PATH },
      stdio: "ignore",
      detached: true,
    });
    const ended = new Promise((resolve) => killed.once("exit", resolve));
    const deadline = Date.now() + 30_000;
    while (!existsSync(path.join(repo.root, "hook-runs")) && Date.now() < deadline)
      await Bun.sleep(20);
    // The whole group: workit, git and the hook.
    process.kill(-killed.pid!, "SIGKILL");
    await ended;
    expect(repo.text()).toBe(STAGED);
    writeFileSync(path.join(repo.root, "edited"), "");

    const result = await commit(repo.cwd);
    expect(result.code, result.said).toBe(0);
    expect(repo.git("show", "HEAD:f.txt")).toBe(STAGED.trim());
    expect(repo.text()).toBe(ORIGINAL);
    expect(repo.stores()).toEqual([]);
  },
);
