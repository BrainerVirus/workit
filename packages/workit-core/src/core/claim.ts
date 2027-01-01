// What a cleanup, a purge, a restore and the packing of old notes share: a file
// written whole or not at all, and a claim that keeps two of them off one thing.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  classifyLockOwner,
  localLockHost,
  parseMetadataLockOrNull,
  processStartOf,
  TASK_STORE_LOCK,
} from "./store-lock";

export const missing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** The text of `file`, or null when it cannot be read. */
export const textOf = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

export const GONE = "another cleanup took it";

/** What linkSync says where the filesystem has no hard links. */
const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"]);

/** What `draftOf` names, and nothing that somebody may have called so. */
export const WHOLE_DRAFT = /^workit-draft-\d+-[\da-f]{8}$/u;

/** A name beside `file` that no other process writes, on another machine or after this pid is used again either. */
const draftOf = (file: string): string =>
  path.join(path.dirname(file), `workit-draft-${process.pid}-${randomUUID().slice(0, 8)}`);

/** Make what was written to `file` outlast a power cut; a directory too, where the system can (not Windows). */
export const syncToDisk = (file: string): void => {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.statSync(file).isDirectory() ? "r" : "r+");
    fs.fsyncSync(fd);
  } catch (error) {
    if (
      !["EPERM", "EISDIR", "EINVAL", "ENOTSUP"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
};

/** Give the finished `draft` the name `file`, in one step and only when nothing has it: EEXIST else. */
export const nameNew = (draft: string, file: string): void => {
  try {
    fs.linkSync(draft, file);
  } catch (error) {
    if (!NO_LINKS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    if (fs.lstatSync(file, { throwIfNoEntry: false }))
      throw Object.assign(new Error(`EEXIST: ${file} is there already`), { code: "EEXIST" });
    fs.renameSync(draft, file);
    return;
  }
  fs.rmSync(draft, { force: true });
};

/**
 * Write `file` whole or not at all: who reads it, also after a kill, finds the
 * old text or the new one. `isPrivate`: for this user only, and on the disk before it returns.
 */
export const writeWhole = (file: string, text: string, isPrivate = false): void => {
  const draft = draftOf(file);
  try {
    fs.writeFileSync(draft, text, isPrivate ? { mode: 0o600 } : {});
    if (isPrivate) syncToDisk(draft);
    fs.renameSync(draft, file);
  } finally {
    fs.rmSync(draft, { force: true });
  }
};

/**
 * Create `file` with its text in one step, so nobody sees it empty; throws
 * EEXIST when it is there, before it writes a draft: whoever only waits leaves
 * nothing in a directory that the owner may be deleting.
 */
export const createWhole = (file: string, text: string): void => {
  if (fs.existsSync(file)) throw Object.assign(new Error(`${file} exists`), { code: "EEXIST" });
  const draft = draftOf(file);
  try {
    fs.writeFileSync(draft, text);
    fs.linkSync(draft, file);
  } catch (error) {
    if (!NO_LINKS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    fs.writeFileSync(file, text, { flag: "wx" });
  } finally {
    fs.rmSync(draft, { force: true });
  }
};

/** This process's start time, read once: macOS spawns `ps` for it, and a sweep claims every branch it deletes. */
let ownStart: string | null = null;

/**
 * Create the claim file `name` in `dir`: a function that releases it, or why
 * it cannot be had. A claim whose owner died is not removed but followed by
 * one named after it, which only one process can create; the last of that
 * chain holds. The first file goes first on release, so whoever still finds it
 * knows that the chain is whole.
 */
export const claimIn = (dir: string, name: string): (() => void) | string => {
  const first = path.join(dir, name);
  ownStart ??= processStartOf(process.pid);
  const mine = JSON.stringify({
    pid: process.pid,
    processStart: ownStart,
    host: localLockHost(),
    nonce: randomUUID(),
  });
  for (;;) {
    const dead: { file: string; text: string }[] = [];
    let file = first;
    try {
      for (;;)
        try {
          createWhole(file, mine);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const text = fs.readFileSync(file, "utf8");
          const owner = parseMetadataLockOrNull(text);
          const age = Date.now() - fs.statSync(file).mtimeMs;
          if (classifyLockOwner(owner, age, localLockHost(), TASK_STORE_LOCK).state !== "stale")
            return `another cleanup, purge or restore is working on it${owner ? ` (pid ${owner.pid})` : ""}; try again`;
          dead.push({ file, text });
          file = `${first}-${owner?.nonce ?? `torn-${dead.length}`}`;
        }
    } catch (error) {
      if (!missing(error)) return (error as Error).message;
      if (!fs.existsSync(dir)) return GONE;
      // Released while it was read.
      continue;
    }
    const expected = dead[0]?.text ?? mine;
    if (textOf(first) === expected)
      return () => {
        // A purge removes the git dir, and a new worktree may have its name by now.
        if (textOf(first) !== expected) return;
        for (const old of [...dead.map((claim) => claim.file), file])
          fs.rmSync(old, { force: true });
      };
    fs.rmSync(file, { force: true });
  }
};
