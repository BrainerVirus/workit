import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { makeRemoteRepo, type RemoteRepo } from "@/test/shared/helpers/git-remote";

// #1428: `workit git sync` fast-forwards a clean branch (including protected
// `main`) to its freshly fetched remote via `--ff-only`, refusing dirty trees
// and local commits while keeping `workit git merge`'s protected-branch ban.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-git-sync-");
});
afterAll(() => configHome.restore());

const repos: RemoteRepo[] = [];
afterEach(() => {
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const repo of repos.splice(0)) repo.cleanup();
});

const setup = () => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeRemoteRepo();
  repos.push(repo);
  return repo;
};

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "lead-1" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

test("Given a local main behind its remote and a clean tree, When workit git sync runs, Then main matches the remote while workit git merge still refuses on main", async () => {
  const repo = setup();
  const before = repo.git("rev-parse", "HEAD");
  const remoteTip = repo.pushFromElsewhere("main");
  expect(remoteTip).not.toBe(before);

  // Guard on `workit git merge` stays intact on protected `main`.
  const mergeRefused = await run(["git", "merge", "--json"], repo.cwd);
  expect(mergeRefused.code).not.toBe(0);
  expect(mergeRefused.json().error).toContain("protected_branch");

  const synced = await run(["git", "sync", "--json"], repo.cwd);
  expect(synced.code, synced.stdout).toBe(0);
  expect(synced.json().data).toMatchObject({
    branch: "main",
    remote: "origin",
    target: "origin/main",
    previous: before,
    head: remoteTip,
    targetSha: remoteTip,
    result: "fast-forward",
  });
  expect(repo.git("rev-parse", "HEAD")).toBe(remoteTip);

  // Second run reports up-to-date.
  const again = await run(["git", "sync"], repo.cwd);
  expect(again.code).toBe(0);
  expect(again.stdout).toContain("already up to date with origin/main");
});

test("Given a local commit on main (ahead or diverged), When workit git sync runs, Then it refuses and leaves main unchanged", async () => {
  const repo = setup();
  repo.write("local.txt", "unpushed\n");
  repo.git("add", "local.txt");
  repo.git("commit", "-q", "-m", "feat: local commit on main");
  const localTip = repo.git("rev-parse", "HEAD");

  // Ahead of origin/main: refuses.
  const ahead = await run(["git", "sync", "--json"], repo.cwd);
  expect(ahead.code).not.toBe(0);
  expect(ahead.json().error).toContain("local_commits");
  expect(repo.git("rev-parse", "HEAD")).toBe(localTip);

  // Diverged from origin/main: also refuses.
  repo.pushFromElsewhere("main");
  const diverged = await run(["git", "sync", "--json"], repo.cwd);
  expect(diverged.code).not.toBe(0);
  expect(diverged.json().error).toContain("local_commits");
  expect(repo.git("rev-parse", "HEAD")).toBe(localTip);
});

test("Given a dirty working tree on main, When workit git sync runs, Then it refuses and leaves main unchanged", async () => {
  const repo = setup();
  const before = repo.git("rev-parse", "HEAD");
  repo.pushFromElsewhere("main");

  // Tracked modification.
  repo.write("base-0.txt", "dirty\n");
  const dirtyTracked = await run(["git", "sync", "--json"], repo.cwd);
  expect(dirtyTracked.code).not.toBe(0);
  expect(dirtyTracked.json().error).toContain("dirty_worktree");
  expect(repo.git("rev-parse", "HEAD")).toBe(before);

  // Untracked file after restoring base-0.txt.
  repo.git("checkout", "--", "base-0.txt");
  repo.write("stray.txt", "untracked\n");
  const dirtyUntracked = await run(["git", "sync", "--json"], repo.cwd);
  expect(dirtyUntracked.code).not.toBe(0);
  expect(dirtyUntracked.json().error).toContain("dirty_worktree");
  expect(repo.git("rev-parse", "HEAD")).toBe(before);
});
