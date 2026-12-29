import { randomUUID } from "node:crypto";
import fs, {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

// Shared credential-safe write (Task 14 Step 7 / CA-13): `wx` exclusive create
// closes the TOCTOU window between an existence check and the write, and EEXIST
// means the other writer won — their bytes are preserved instead of clobbered.
// Every token write in the wizard (ensureToken) and the apply path (create-file
// mutations) routes through this one primitive.
export type ExclusiveWriteResult = "created" | "preserved";

export function writeFileExclusive(
  file: string,
  content: string,
  mode?: number,
): ExclusiveWriteResult {
  try {
    writeFileSync(file, content, { encoding: "utf8", flag: "wx", mode });
    return "created";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return "preserved";
    throw err;
  }
}

/**
 * Give the open file that will replace `old` its owner and group, or only the
 * group where this user may not set the owner; the mode it may then have. Where
 * the system refuses the group too, the group it has instead gets no access.
 */
export const giveOwner = (fd: number, old: { uid: number; gid: number; mode: number }): number => {
  const mode = old.mode & 0o777;
  const now = fs.fstatSync(fd);
  if (now.uid === old.uid && now.gid === old.gid) return mode;
  for (const uid of new Set([old.uid, now.uid]))
    try {
      fs.fchownSync(fd, uid, old.gid);
      return mode;
    } catch {
      // Not this user's to give: try less.
    }
  return now.gid === old.gid ? mode : mode & ~0o070;
};

export function writeFileAtomic(file: string, content: string, mode?: number): void {
  const absolute = path.resolve(file);
  let parent = path.dirname(absolute);
  const root = path.parse(parent).root;
  for (;;) {
    try {
      if (lstatSync(parent).isSymbolicLink()) throw new Error(`symlinked write path: ${parent}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const next = path.dirname(parent);
    if (parent === root || next === parent) break;
    parent = next;
  }

  const directory = path.dirname(absolute);
  mkdirSync(directory, { recursive: true });
  let existing: ReturnType<typeof lstatSync> | null = null;
  try {
    existing = lstatSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing?.isSymbolicLink() || (existing && !existing.isFile())) {
    throw new Error(`refusing to replace non-regular file: ${absolute}`);
  }
  const temporary = `${absolute}.${randomUUID()}.tmp`;
  // Create the temp file with the restrictive target mode from the start so it
  // is never exposed with wider permissions before fchmod (no TOCTOU window).
  const createMode = mode !== undefined ? mode & 0o777 : existing ? existing.mode & 0o777 : 0o666;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", createMode);
    if (existing) {
      const preserved = giveOwner(fd, existing);
      const groupDropped = (preserved & 0o070) !== (existing.mode & 0o070);
      const targetMode =
        mode !== undefined ? (groupDropped ? mode & 0o777 & ~0o070 : mode & 0o777) : preserved;
      fchmodSync(fd, targetMode);
    } else if (
      mode !== undefined &&
      process.platform !== "win32" &&
      (fs.fstatSync(fd).mode & 0o777) !== (mode & 0o777)
    ) {
      fchmodSync(fd, mode & 0o777);
    }
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, absolute);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Keep the original write error.
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary may already have been renamed or removed.
    }
    throw error;
  }
}
