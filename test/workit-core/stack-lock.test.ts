// Regression tests for stack lock reaping race: reapLock must never move or
// delete a live peer's lock when a stale lock was already replaced before reap.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { localLockHost, processStartOf } from "@/packages/workit-core/src/core/store-lock";
import {
  reapLock,
  stackFileName,
  syncStack,
  writeStack,
  type StackFile,
} from "@/packages/workit-core/src/stack";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "wk-stack-lock-"));
  dirs.push(dir);
  return dir;
};

test("Given a stale lock that a live peer replaced before reapLock runs, When reapLock runs with the stale owner, Then the live peer's lock stays in place untouched", () => {
  const dir = tempDir();
  const lock = path.join(dir, "demo.lock");
  const staleOwner = JSON.stringify({
    pid: 999_999,
    processStart: "dead",
    host: localLockHost(),
    nonce: "stale111",
  });
  const liveOwner = JSON.stringify({
    pid: process.pid,
    processStart: processStartOf(process.pid),
    host: localLockHost(),
    nonce: "live2222",
  });

  // Peer already reaped staleOwner and acquired lock with liveOwner.
  mkdirSync(lock);
  writeFileSync(path.join(lock, "owner"), liveOwner);

  expect(reapLock(lock, staleOwner)).toBe(false);
  expect(existsSync(lock)).toBe(true);
  expect(readFileSync(path.join(lock, "owner"), "utf8")).toBe(liveOwner);
  expect(existsSync(`${lock}.reclaim`)).toBe(false);
});

test("Given a stale ownerless lock that a live peer just replaced with a fresh lock dir, When reapLock runs with null observed, Then the live peer's fresh lock is untouched", () => {
  const dir = tempDir();
  const lock = path.join(dir, "fresh.lock");
  mkdirSync(lock);
  // Fresh ownerless lock (age ~0 ms) is mid-acquire, never stale.
  expect(reapLock(lock, null)).toBe(false);
  expect(existsSync(lock)).toBe(true);

  // Even if mtime were somehow old, writing an owner file prevents rmdirSync from touching it.
  const old = new Date(Date.now() - 120_000);
  utimesSync(lock, old, old);
  const liveOwner = JSON.stringify({
    pid: process.pid,
    processStart: processStartOf(process.pid),
    host: localLockHost(),
    nonce: "live3333",
  });
  writeFileSync(path.join(lock, "owner"), liveOwner);
  expect(reapLock(lock, null)).toBe(false);
  expect(readFileSync(path.join(lock, "owner"), "utf8")).toBe(liveOwner);
});

test("Given a genuinely stale dead-pid lock, When reapLock runs, Then it removes the lock and releases its .reclaim guard", () => {
  const dir = tempDir();
  const lock = path.join(dir, "dead.lock");
  const deadOwner = JSON.stringify({
    pid: 999_999_999,
    processStart: "dead",
    host: localLockHost(),
    nonce: "dead4444",
  });
  mkdirSync(lock);
  writeFileSync(path.join(lock, "owner"), deadOwner);

  expect(reapLock(lock, deadOwner)).toBe(true);
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(`${lock}.reclaim`)).toBe(false);
  // Second reclaimer with same observed sees lock gone and returns false cleanly.
  expect(reapLock(lock, deadOwner)).toBe(false);
});

test("Given an active .reclaim guard held by another reclaimer, When reapLock runs, Then it yields without touching the lock", () => {
  const dir = tempDir();
  const lock = path.join(dir, "guarded.lock");
  const deadOwner = JSON.stringify({
    pid: 999_999_999,
    processStart: "dead",
    host: localLockHost(),
    nonce: "dead5555",
  });
  mkdirSync(lock);
  writeFileSync(path.join(lock, "owner"), deadOwner);
  mkdirSync(`${lock}.reclaim`);

  expect(reapLock(lock, deadOwner)).toBe(false);
  expect(existsSync(lock)).toBe(true);
});

test("Given clean scratch worktrees for two stacks, When syncStack runs for stack-a, Then only stack-a's scratch worktree is pruned and stack-b's stays intact", () => {
  const remote = tempDir();
  const repo = tempDir();
  const git = (cwd: string, ...args: string[]) => {
    const run = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
      timeout: 15_000,
    });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git(remote, "init", "--bare", "-b", "main");
  git(repo, "init", "-b", "main");
  git(repo, "remote", "add", "origin", remote);
  writeFileSync(path.join(repo, "a.txt"), "root\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-m", "init");
  git(repo, "push", "-u", "origin", "main");
  const mainSha = git(repo, "rev-parse", "HEAD");

  git(repo, "checkout", "-b", "feature/a1");
  writeFileSync(path.join(repo, "a1.txt"), "a1\n");
  git(repo, "add", "a1.txt");
  git(repo, "commit", "-m", "a1");

  git(repo, "checkout", "main");
  git(repo, "checkout", "-b", "feature/b1");
  writeFileSync(path.join(repo, "b1.txt"), "b1\n");
  git(repo, "add", "b1.txt");
  git(repo, "commit", "-m", "b1");
  git(repo, "checkout", "main");

  const makeStack = (name: string, branch: string): StackFile => ({
    v: 1,
    name,
    trunk: "main",
    forge: null,
    repo: null,
    branches: [
      {
        branch,
        parent: "main",
        pr: null,
        lastHead: null,
        lastParentHead: mainSha,
        patchId: null,
        merged: null,
      },
    ],
    updatedAt: "",
  });
  const stackA = makeStack("stack-a", "feature/a1");
  const stackB = makeStack("stack-b", "feature/b1");
  expect(writeStack(repo, stackA).ok).toBe(true);
  expect(writeStack(repo, stackB).ok).toBe(true);

  const worktreesRoot = path.join(repo, ".git", "workit", "stacks", "worktrees");
  const slugA = stackFileName("stack-a").replace(/\.json$/u, "");
  const slugB = stackFileName("stack-b").replace(/\.json$/u, "");
  const scratchA = path.join(worktreesRoot, slugA, "feature_a1-deadbeef");
  const scratchB = path.join(worktreesRoot, slugB, "feature_b1-cafebabe");
  mkdirSync(path.dirname(scratchA), { recursive: true });
  mkdirSync(path.dirname(scratchB), { recursive: true });
  git(repo, "worktree", "add", "-q", scratchA, "feature/a1");
  git(repo, "worktree", "add", "-q", scratchB, "feature/b1");

  const synced = syncStack(
    repo,
    null,
    stackA,
    { dryRun: false, publish: false },
    { host: "workit_cli", session: "test-session", agentId: null },
  );
  expect(synced.ok).toBe(true);
  // stack-a's clean scratch worktree was pruned, while stack-b's clean scratch worktree survived.
  expect(existsSync(scratchA)).toBe(false);
  expect(existsSync(scratchB)).toBe(true);
});
