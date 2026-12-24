import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isTransientWindowsError, retryTransient } from "../store/event-log";
import { reclaim } from "./resources";
import {
  classifyLockOwner,
  localLockHost,
  parseMetadataLockOrNull,
  processStartOf,
  TASK_STORE_LOCK,
  type MetadataLock,
} from "./store-lock";

/** Older Workit versions left the `ci rerun` lock empty, so only its age can tell. */
const EMPTY_LOCK_STALE_MS = 60_000;
const POLL_MS = 25;

/** This process as a lock's (or a record's) owner; the nonce tells two holds apart. */
export const ownerRecord = (): MetadataLock => ({
  pid: process.pid,
  processStart: processStartOf(process.pid),
  host: localLockHost(),
  nonce: randomUUID(),
});

const readLock = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

const isStale = (lockPath: string, ageMs: number): boolean => {
  const raw = readLock(lockPath);
  if (raw === null) return false;
  if (raw === "") return ageMs > EMPTY_LOCK_STALE_MS;
  const owner = parseMetadataLockOrNull(raw);
  return classifyLockOwner(owner, ageMs, localLockHost(), TASK_STORE_LOCK).state === "stale";
};

/** Create the lock: "held" by a live owner, or "freed" when one whose owner is gone was removed. */
const tryTake = (lockPath: string, raw: string): "taken" | "held" | "freed" => {
  try {
    fs.writeFileSync(lockPath, raw, { flag: "wx", mode: 0o600 });
    return "taken";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" && !isTransientWindowsError(error))
      throw error;
  }
  const held = fs.statSync(lockPath, { throwIfNoEntry: false });
  return held &&
    isStale(lockPath, Date.now() - held.mtimeMs) &&
    reclaim(lockPath, (_, ageMs) => isStale(lockPath, ageMs))
    ? "freed"
    : "held";
};

/**
 * Run `fn` holding the lock file `lockPath` (atomic create, with its owner in
 * it); null when a live process keeps it past `waitMs`. Only the lock of a
 * process that is gone is taken over, at once, and a release removes only the
 * caller's own lock. No package is imported here: `workit doctor` loads this
 * in an installation without dependencies.
 */
export function withOwnedLock<T>(lockPath: string, waitMs: number, fn: () => T): T | null {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const raw = JSON.stringify(ownerRecord());
  const deadline = Date.now() + waitMs;
  for (let look = tryTake(lockPath, raw); look !== "taken"; look = tryTake(lockPath, raw)) {
    // The wait is for a live holder. A lock just freed is taken whatever time it
    // took to free it: a stalled machine otherwise read as "in progress".
    if (look === "freed") continue;
    if (Date.now() >= deadline) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
  }
  try {
    return fn();
  } finally {
    try {
      if (readLock(lockPath) === raw) retryTransient(() => fs.rmSync(lockPath, { force: true }));
    } catch {
      // `fn` is done; once this process ends, the next call reclaims the lock.
    }
  }
}
