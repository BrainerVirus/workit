import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { makeRemoteRepo, type RemoteRepo } from "@/test/shared/helpers/git-remote";

// `workit git merge` (#1200): bring the fresh base into a PR branch with a
// merge that runs the repository's hooks. Real git against a local bare remote.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-git-merge-");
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

const SESSION = { ...process.env, WORKIT_SESSION_ID: "author-1" };

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: SESSION,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
};

/** A commit-msg hook in the repo's hooks dir that notes each run in this checkout's git dir. */
const installHook = (repo: RemoteRepo) => {
  const hook = path.join(repo.root, "hooks", "commit-msg");
  writeFileSync(hook, '#!/bin/sh\necho ran >> "$(git rev-parse --git-dir)/commit-msg-ran"\n', {
    mode: 0o755,
  });
  return () => {
    const file = path.join(repo.cwd, ".git", "commit-msg-ran");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
  };
};

/** feature/a with one commit on `file`, pushed with workit. */
const pushedFeature = async (repo: RemoteRepo, file = "a.txt", text = "a\n") => {
  repo.git("switch", "-q", "-c", "feature/a");
  repo.write(file, text);
  expect((await run(["git", "commit", "-m", "feat: a", "--", file], repo.cwd)).code).toBe(0);
  expect((await run(["git", "push", "--set-upstream"], repo.cwd)).code).toBe(0);
  return repo.git("rev-parse", "HEAD");
};

const mergeInProgress = (repo: RemoteRepo) => existsSync(path.join(repo.cwd, ".git", "MERGE_HEAD"));

test("Given a clean merge, When workit git merge runs, Then the base is merged through the hooks with the session trailer and the next workit git push needs no force", async () => {
  const repo = setup();
  const before = await pushedFeature(repo);
  const mainTip = repo.pushFromElsewhere("main");
  const hookRuns = installHook(repo);

  const result = await run(["git", "merge"], repo.cwd);
  expect(result.code).toBe(0);
  const head = repo.git("rev-parse", "HEAD");
  expect(repo.git("rev-parse", "HEAD^1")).toBe(before);
  expect(repo.git("rev-parse", "HEAD^2")).toBe(mainTip);
  expect(hookRuns()).toBe(1);
  const message = repo.git("log", "-1", "--format=%B");
  expect(message).toStartWith("chore: merge origin/main into feature/a");
  expect(message).toContain("Workit-Session: author-1");
  const lines = result.stdout.trim().split("\n");
  expect(lines[0]).toContain("merged origin/main");
  expect(lines.at(-1)).toBe("next: workit git push");

  const pushed = await run(["git", "push"], repo.cwd);
  expect(pushed.code).toBe(0);
  expect(repo.remoteTip("feature/a")).toBe(head);
});

test("Given a PR branch whose base changed the same README lines, When workit git merge runs, Then it stops listing README.md with the merge in progress, and --continue records a merge commit that ran the repo's hooks", async () => {
  const repo = setup();
  const before = await pushedFeature(repo, "README.md", "mine\n");
  const mainTip = repo.pushFromElsewhere("main", "README.md");
  const hookRuns = installHook(repo);

  const stopped = await run(["git", "merge", "--json"], repo.cwd);
  expect(stopped.code).not.toBe(0);
  const envelope = stopped.json();
  expect(envelope.data).toEqual({ reason: "merge_conflict", conflicts: ["README.md"] });
  expect(envelope.error).toContain("README.md");
  expect(envelope.unblock).toContain("workit git merge --continue");
  expect(mergeInProgress(repo)).toBe(true);
  expect(repo.git("rev-parse", "HEAD")).toBe(before);

  // Markers left in: refused, still in progress.
  const early = await run(["git", "merge", "--continue", "--json"], repo.cwd);
  expect(early.code).not.toBe(0);
  expect(early.json().data.conflicts).toEqual(["README.md"]);
  expect(mergeInProgress(repo)).toBe(true);

  repo.write("README.md", "mine and theirs\n");
  const resumed = await run(["git", "merge", "--continue"], repo.cwd);
  expect(resumed.code).toBe(0);
  expect(mergeInProgress(repo)).toBe(false);
  expect(repo.git("rev-parse", "HEAD^1")).toBe(before);
  expect(repo.git("rev-parse", "HEAD^2")).toBe(mainTip);
  expect(hookRuns()).toBe(1);
  const message = repo.git("log", "-1", "--format=%B");
  expect(message).toStartWith("chore: merge origin/main into feature/a");
  expect(message).toContain("Workit-Session: author-1");
  expect(readFileSync(path.join(repo.cwd, "README.md"), "utf8")).toBe("mine and theirs\n");
  expect(repo.git("status", "--porcelain")).toBe("");
  expect(resumed.stdout.trim().split("\n").at(-1)).toBe("next: workit git push");
});

test("Given a conflicting merge in progress, When workit git merge --abort runs, Then the branch is back where it was", async () => {
  const repo = setup();
  const before = await pushedFeature(repo, "README.md", "mine\n");
  repo.pushFromElsewhere("main", "README.md");
  expect((await run(["git", "merge"], repo.cwd)).code).not.toBe(0);
  expect(mergeInProgress(repo)).toBe(true);

  const aborted = await run(["git", "merge", "--abort"], repo.cwd);
  expect(aborted.code).toBe(0);
  expect(mergeInProgress(repo)).toBe(false);
  expect(repo.git("rev-parse", "HEAD")).toBe(before);
  expect(repo.git("status", "--porcelain")).toBe("");
});

test("Given a branch that already holds its base, When workit git merge runs, Then nothing changes and no push is suggested", async () => {
  const repo = setup();
  const before = await pushedFeature(repo);
  const result = await run(["git", "merge"], repo.cwd);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("already contains origin/main");
  expect(result.stdout).not.toContain("next:");
  expect(repo.git("rev-parse", "HEAD")).toBe(before);
});

test("Given the trunk checked out, When workit git merge runs, Then it refuses and main stays as it was", async () => {
  const repo = setup();
  const before = repo.git("rev-parse", "HEAD");
  repo.pushFromElsewhere("main");
  const result = await run(["git", "merge", "--json"], repo.cwd);
  expect(result.code).not.toBe(0);
  expect(result.json().error).toContain("protected_branch");
  expect(repo.git("rev-parse", "HEAD")).toBe(before);
});

test("Given no merge in progress, When workit git merge --continue or --abort runs, Then each refuses", async () => {
  const repo = setup();
  await pushedFeature(repo);
  for (const flag of ["--continue", "--abort"]) {
    const result = await run(["git", "merge", flag, "--json"], repo.cwd);
    expect(result.code, flag).not.toBe(0);
    expect(result.json().error, flag).toContain("no merge is in progress");
  }
});
