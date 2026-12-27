// Regression tests for stack lock reaping race: reapLock must never move or
// delete a live peer's lock when a stale lock was already replaced before reap.
import { afterEach, expect, test } from "bun:test";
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
import { reapLock } from "@/packages/workit-core/src/stack";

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
