import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import type { Io } from "@/packages/workit-cli/src/output";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

// #1016: a brand-new repository bootstraps through workit. Under the push
// grant, a protected branch's first push goes to a remote that lacks it: an
// empty remote (no refs), or one whose protected branch already holds the
// commit. A tag never vouches for history, so a remote with refs but no
// protected branch refuses. A protected branch the remote already has stays
// protected.

setDefaultTimeout(60_000);

let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-first-push-config-");
});
afterAll(() => configHome.restore());

const dirs: string[] = [];
afterEach(() => {
  for (const name of ["workspaces.json", "config.json"])
    rmSync(path.join(configHome.configDir, name), { force: true });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const configure = (cwd: string) => {
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "commit.gpgsign", "false");
};

/** A local repo on `branch` with one commit, and an empty bare origin. */
const fresh = (preset: "github-flow" | "gitflow", branch: string) => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset } }),
  );
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-first-push-")));
  dirs.push(root);
  const bare = path.join(root, "remote.git");
  const cwd = path.join(root, "work");
  mkdirSync(cwd);
  git(root, "init", "-q", "--bare", "-b", branch, bare);
  git(cwd, "init", "-q", "-b", branch);
  configure(cwd);
  writeFileSync(path.join(cwd, "README.md"), "# new\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "chore: init");
  git(cwd, "remote", "add", "origin", bare);
  const remoteTip = (name: string) => {
    const result = spawnSync("git", ["rev-parse", "--verify", "-q", `refs/heads/${name}`], {
      cwd: bare,
      encoding: "utf8",
    });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  return { root, bare, cwd, remoteTip };
};

const run = async (argv: string[], cwd: string) => {
  let stdout = "";
  let stderr = "";
  const io: Partial<Io> = {
    cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "author-1" },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await main(argv, io);
  return { code, out: stdout + stderr, json: () => JSON.parse(stdout) };
};

const pushRows = (cwd: string) => {
  const ledger = readLedger(cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === "push.verified");
};

test("Given a new repo with an empty remote and main protected, When workit git push runs, Then main is pushed and the ledger records a first push", async () => {
  const repo = fresh("github-flow", "main");
  const sha = git(repo.cwd, "rev-parse", "HEAD");
  const pushed = await run(["git", "push", "-u", "--json"], repo.cwd);
  expect(pushed.code, pushed.out).toBe(0);
  expect(pushed.json().data).toMatchObject({
    branch: "main",
    sha,
    previous: null,
    pushed: true,
    forced: false,
    initial: true,
    upstream: true,
  });
  expect(repo.remoteTip("main")).toBe(sha);
  expect(pushRows(repo.cwd)).toEqual([
    expect.objectContaining({ branch: "main", head: sha, initial: true, pushed: true }),
  ]);
});

test("Given main already exists on the remote, When workit git push pushes main again, Then it is refused protected_branch and the remote does not move", async () => {
  const repo = fresh("github-flow", "main");
  expect((await run(["git", "push"], repo.cwd)).code).toBe(0);
  const first = repo.remoteTip("main");
  writeFileSync(path.join(repo.cwd, "a.txt"), "a\n");
  git(repo.cwd, "add", "-A");
  git(repo.cwd, "commit", "-q", "-m", "feat: direct");
  const refused = await run(["git", "push", "--json"], repo.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("protected_branch: main");
  expect(refused.json().error).toContain("origin/main already exists");
  expect(repo.remoteTip("main")).toBe(first);
});

test("Given an empty remote, When the first push of a protected branch asks for --force-with-lease, Then it is refused and nothing is pushed", async () => {
  const repo = fresh("github-flow", "main");
  const refused = await run(["git", "push", "--force-with-lease", "--json"], repo.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("first push never forces");
  expect(repo.remoteTip("main")).toBeNull();
});

test("Given a remote that has only an unprotected branch, When main's first push runs, Then it is refused", async () => {
  const repo = fresh("github-flow", "main");
  // Someone else's unrelated history on the remote.
  const other = path.join(repo.root, "other");
  mkdirSync(other);
  git(other, "init", "-q", "-b", "feature/x");
  configure(other);
  writeFileSync(path.join(other, "x.txt"), "x\n");
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "feat: x");
  git(other, "push", "-q", repo.bare, "feature/x");
  const refused = await run(["git", "push", "--json"], repo.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("no protected branch");
  expect(refused.out).toContain("git push -u origin main");
  expect(repo.remoteTip("main")).toBeNull();
});

test("Given git-flow with develop pushed first, When main starts at the same commit, Then main's first push goes through", async () => {
  const repo = fresh("gitflow", "develop");
  const sha = git(repo.cwd, "rev-parse", "HEAD");
  expect((await run(["git", "push"], repo.cwd)).code).toBe(0);
  git(repo.cwd, "switch", "-q", "-c", "main");
  const pushed = await run(["git", "push", "--json"], repo.cwd);
  expect(pushed.code, pushed.out).toBe(0);
  expect(pushed.json().data).toMatchObject({ branch: "main", initial: true, pushed: true });
  expect(repo.remoteTip("main")).toBe(sha);
  expect(repo.remoteTip("develop")).toBe(sha);
});

/** Commits `file` on the current branch and returns the new HEAD. */
const commit = (cwd: string, file: string) => {
  writeFileSync(path.join(cwd, file), `${file}\n`);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `feat: ${file}`);
  return git(cwd, "rev-parse", "HEAD");
};

test("Given git-flow with main on the remote, When an agent pushes feature/x and then starts develop at that commit, Then develop's first push is refused", async () => {
  const repo = fresh("gitflow", "main");
  git(repo.cwd, "push", "-q", "origin", "main");
  git(repo.cwd, "switch", "-q", "-c", "feature/x");
  commit(repo.cwd, "unreviewed.txt");
  expect((await run(["git", "push"], repo.cwd)).code).toBe(0);
  git(repo.cwd, "switch", "-q", "-c", "develop");
  const refused = await run(["git", "push", "--json"], repo.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("the tip of a protected origin branch");
  expect(repo.remoteTip("develop")).toBeNull();
});

test("Given git-flow with main on the remote, When develop starts at main's tip, Then develop's first push goes through", async () => {
  const repo = fresh("gitflow", "main");
  const sha = git(repo.cwd, "rev-parse", "HEAD");
  git(repo.cwd, "push", "-q", "origin", "main");
  git(repo.cwd, "switch", "-q", "-c", "develop");
  const pushed = await run(["git", "push", "--json"], repo.cwd);
  expect(pushed.code, pushed.out).toBe(0);
  expect(pushed.json().data).toMatchObject({ branch: "develop", initial: true, pushed: true });
  expect(repo.remoteTip("develop")).toBe(sha);
});

test("Given main was deleted on the remote while feature/x holds an unreviewed commit, When main fast-forwards to it, Then main is not recreated", async () => {
  const repo = fresh("github-flow", "main");
  const reviewed = git(repo.cwd, "rev-parse", "HEAD");
  git(repo.cwd, "push", "-q", "origin", "main");
  git(repo.cwd, "switch", "-q", "-c", "feature/x");
  commit(repo.cwd, "unreviewed.txt");
  git(repo.cwd, "push", "-q", "origin", "feature/x");
  git(repo.bare, "symbolic-ref", "HEAD", "refs/heads/feature/x");
  git(repo.bare, "update-ref", "-d", "refs/heads/main", reviewed);
  git(repo.cwd, "switch", "-q", "main");
  git(repo.cwd, "merge", "-q", "--ff-only", "feature/x");
  const refused = await run(["git", "push", "--json"], repo.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("protected_branch: main");
  expect(repo.remoteTip("main")).toBeNull();
});

test("Given main on the remote, When a local Main (a case variant) is pushed, Then it is refused as already existing", async () => {
  const repo = fresh("github-flow", "main");
  git(repo.cwd, "push", "-q", "origin", "main");
  git(repo.cwd, "switch", "-q", "-c", "Main");
  const refused = await run(["git", "push", "--json"], repo.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("origin/main already exists");
  expect(repo.remoteTip("Main")).toBeNull();
});

for (const tag of ["wip-backup", "v9.0.0"])
  test(`Given a remote whose only ref is tag ${tag} at the pushed commit, When main's first push runs, Then it is refused and the user is told to push it`, async () => {
    const repo = fresh("github-flow", "main");
    git(repo.cwd, "tag", "-a", "-m", tag, tag);
    git(repo.cwd, "push", "-q", "origin", tag);
    const refused = await run(["git", "push", "--json"], repo.cwd);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toContain("no protected branch");
    expect(refused.out).toContain("git push -u origin main");
    expect(repo.remoteTip("main")).toBeNull();
  });

test("Given a remote with feature/x and a tag at the unreviewed commit, When main's first push points there, Then it is refused", async () => {
  const repo = fresh("github-flow", "main");
  git(repo.cwd, "switch", "-q", "-c", "feature/x");
  commit(repo.cwd, "unreviewed.txt");
  git(repo.cwd, "tag", "v9.0.0");
  git(repo.cwd, "push", "-q", "origin", "feature/x", "refs/tags/v9.0.0");
  git(repo.cwd, "switch", "-q", "main");
  git(repo.cwd, "merge", "-q", "--ff-only", "feature/x");
  const refused = await run(["git", "push", "--json"], repo.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("no protected branch");
  expect(repo.remoteTip("main")).toBeNull();
});

test("Given a local push URL that an insteadOf rule rewrites again, When a protected first push runs, Then it is refused before pushing", async () => {
  const repo = fresh("gitflow", "main");
  git(repo.cwd, "push", "-q", "origin", "main");
  const empty = path.join(repo.root, "empty.git");
  git(repo.root, "init", "-q", "--bare", empty);
  git(repo.cwd, "switch", "-q", "-c", "develop");
  commit(repo.cwd, "unreviewed.txt");
  // pushInsteadOf turns the remote into the real repo, while insteadOf would
  // make ls-remote read an empty one.
  git(repo.cwd, "remote", "set-url", "origin", "/nowhere/a.git");
  git(repo.cwd, "config", `url.${repo.bare}.pushInsteadOf`, "/nowhere/a.git");
  git(repo.cwd, "config", `url.${empty}.insteadOf`, repo.bare);
  const refused = await run(["git", "push", "--json"], repo.cwd);
  expect(refused.code).toBe(3);
  expect(refused.json().error).toContain("push_target_rewritten");
  expect(repo.remoteTip("develop")).toBeNull();
  const inEmpty = spawnSync("git", ["rev-parse", "--verify", "-q", "refs/heads/develop"], {
    cwd: empty,
  });
  expect(inEmpty.status).not.toBe(0);
});
