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
const MAX_POLL_MS = 100;
/** Bound immediate retries after reclaiming a stale lock so a flapping path never spins forever. */
const MAX_FREED_RETRIES = 8;
/** Bounded attempts to acquire the `.reclaim` guard on release when a peer is inspecting staleness. */
const RELEASE_GUARD_RETRIES = 6;
const RELEASE_GUARD_WAIT_MS = 5;

const pauseBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepMs = (ms: number): void => {
  if (ms > 0) Atomics.wait(pauseBuf, 0, 0, ms);
};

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

const statIno = (file: string): number | null => {
  if (process.platform === "win32") return null;
  try {
    return fs.statSync(file).ino;
  } catch {
    return null;
  }
};

const sameLock = (lockPath: string, raw: string, ino: number | null): boolean => {
  if (readLock(lockPath) !== raw) return false;
  if (ino !== null) {
    const currentIno = statIno(lockPath);
    if (currentIno !== null && currentIno !== ino) return false;
  }
  return true;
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
 * Release only if the lock still belongs to this holder (same content and
 * inode), serialized under the `.reclaim` guard so a slow holder that was
 * already reclaimed never unlinks a new live holder's lock.
 */
const releaseOwned = (lockPath: string, raw: string, ino: number | null): void => {
  for (let attempt = 0; attempt < RELEASE_GUARD_RETRIES; attempt += 1) {
    if (!sameLock(lockPath, raw, ino)) return;
    let released = false;
    try {
      released = retryTransient(() => reclaim(lockPath, () => sameLock(lockPath, raw, ino)));
    } catch {
      return;
    }
    if (released || !sameLock(lockPath, raw, ino)) return;
    sleepMs(RELEASE_GUARD_WAIT_MS);
  }
};

/**
 * Take the lock file `lockPath` (atomic create, with its owner in it) and get
 * what releases it; null when a live process keeps it past `waitMs`. Only the
 * lock of a process that is gone is taken over, at once, and a release removes
 * only the caller's own lock under the reclaim guard. No package is imported
 * here: `workit doctor` loads this in an installation without dependencies.
 */
export function takeOwnedLock(lockPath: string, waitMs: number): (() => void) | null {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const raw = JSON.stringify(ownerRecord());
  const deadline = Date.now() + Math.max(0, waitMs);
  let freedRetries = 0;
  let backoffMs = POLL_MS;
  for (let look = tryTake(lockPath, raw); look !== "taken"; look = tryTake(lockPath, raw)) {
    // A lock just freed is retried immediately up to a small bound (so a
    // stalled machine reclaiming a dead lock still succeeds, while a flapping
    // lock never spins past the deadline).
    if (look === "freed" && freedRetries < MAX_FREED_RETRIES) {
      freedRetries += 1;
      continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    sleepMs(Math.min(backoffMs, remaining));
    backoffMs = Math.min(backoffMs * 2, MAX_POLL_MS);
  }
  const takenIno = statIno(lockPath);
  return () => {
    try {
      releaseOwned(lockPath, raw, takenIno);
    } catch {
      // The work is done; once this process ends, the next call reclaims the lock.
    }
  };
}

/** Run `fn` holding that lock; null when it was not to be had. */
export function withOwnedLock<T>(lockPath: string, waitMs: number, fn: () => T): T | null {
  const release = takeOwnedLock(lockPath, waitMs);
  if (!release) return null;
  try {
    return fn();
  } finally {
    release();
  }
}
