// Regression tests for core/owned-lock.ts: bounded spin on contended/flapping
// locks and ownership-checked release under the `.reclaim` guard.
import { afterEach, expect, spyOn, test } from "bun:test";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ownerRecord, withOwnedLock } from "@/packages/workit-core/src/core/owned-lock";
import { localLockHost } from "@/packages/workit-core/src/core/store-lock";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

test("Given a lock that was replaced by another live holder while fn() ran, When fn() finishes, Then withOwnedLock does not unlink the new holder's lock", () => {
  const dir = tempDir("wk-owned-lock-release-");
  const lock = path.join(dir, "resource.lock");
  const replacement = JSON.stringify({
    ...ownerRecord(),
    nonce: "replacement-live-holder",
  });

  const result = withOwnedLock(lock, 500, () => {
    expect(existsSync(lock)).toBe(true);
    // Simulate a slow holder whose lock was reclaimed and replaced by a new live holder.
    rmSync(lock, { force: true });
    writeFileSync(lock, replacement, { flag: "wx", mode: 0o600 });
    return "done";
  });

  expect(result).toBe("done");
  expect(existsSync(lock)).toBe(true);
  expect(readFileSync(lock, "utf8")).toBe(replacement);
  expect(existsSync(`${lock}.reclaim`)).toBe(false);
});

test("Given a flapping stale lock that keeps reappearing after reclaim, When withOwnedLock runs with a finite waitMs, Then it stops after bounded retries and returns null", () => {
  const dir = tempDir("wk-owned-lock-bound-");
  const lock = path.join(dir, "flapping.lock");
  const dead = JSON.stringify({
    pid: 999_999_999,
    processStart: "dead",
    host: localLockHost(),
    nonce: "stale-flap",
  });
  writeFileSync(lock, dead, { mode: 0o600 });

  // Every time `withOwnedLock` tries `wx` after freeing the lock, simulate a
  // rival re-creating a dead lock right before our `wx` runs.
  let wxAttempts = 0;
  const realWrite = fs.writeFileSync;
  const spy = spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
    if (String(target) === lock && typeof options === "object" && options?.flag === "wx") {
      wxAttempts += 1;
      if (!existsSync(lock)) realWrite(lock, dead, { mode: 0o600 });
      const err = new Error("EEXIST") as NodeJS.ErrnoException;
      err.code = "EEXIST";
      throw err;
    }
    return realWrite(target, data, options);
  });
  try {
    expect(withOwnedLock(lock, 60, () => "should-not-run")).toBeNull();
  } finally {
    spy.mockRestore();
  }
  // Bounded: at least the initial try + freed retries, but never unbounded spinning.
  expect(wxAttempts).toBeGreaterThanOrEqual(2);
  expect(wxAttempts).toBeLessThan(30);
});
