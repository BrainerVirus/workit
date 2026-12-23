// The config files `workit upgrade` and `workit uninstall` copy before they
// change them: `<state>/upgrades/<time>[-uninstall]/<hash of the path>-<name>`.
// The copies can hold secrets, so `workit gc` removes old ones (#1308), and
// keeps one whenever it is in doubt:
// - only a folder with such copies and nothing else is ever removed. One that
//   also holds an old CLI, a wrapper or anything Workit did not put there stays,
//   as do `manual` and a folder of any other name;
// - every file in it needs KEEP_NEWEST newer copies made by the same command,
//   and must be KEEP_DAYS older than the last of those.
// The clock may be wrong and a folder may come back with new file times, so a
// copy is newer only when both its files' times and its folder's name are
// later: the newest run by either never goes. Age is measured between the files'
// times, not only against now. A run marks its folder until stampBackup has
// dated the copies after every older one; a folder still marked stays.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  mkdirSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "../admin/guarded-fs";

const DAY_MS = 24 * 60 * 60 * 1000;
export const KEEP_NEWEST = 3;
export const KEEP_DAYS = 90;

type BackupKind = "upgrade" | "uninstall";

const rootOf = (stateDir: string): string => path.join(stateDir, "upgrades");

/** The folder for the copies of one run; the caller makes it. */
export const backupFolder = (stateDir: string, kind: BackupKind): string =>
  path.join(
    rootOf(stateDir),
    `${new Date().toISOString().replaceAll(":", "-")}${kind === "uninstall" ? "-uninstall" : ""}`,
  );

/** In a backup folder from before its first copy until stampBackup is done. */
const UNFINISHED = ".unfinished";

/** Make `folder` ready for a run's copies; stampBackup ends it. */
export const openBackup = (folder: string): void => {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(folder, UNFINISHED), "");
};

/** Where a backup folder keeps its copy of a config file. */
export const backupCopy = (folder: string, file: string): string =>
  path.join(
    folder,
    `${createHash("sha256").update(file).digest("hex").slice(0, 12)}-${path.basename(file)}`,
  );

const FOLDER = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z(-uninstall)?$/u;
const COPY = /^[\da-f]{12}-./u;

type Backup = { path: string; kind: BackupKind; files: string[]; time: number; name: string };

/** The backup in `dir`, null when it is empty, or why the folder is not one Workit may remove. `own`: this run's, still marked. */
const readBackup = (dir: string, own = false): Backup | string | null => {
  const named = FOLDER.exec(path.basename(dir));
  if (!named) return "Workit did not make it";
  try {
    if (!lstatSync(dir).isDirectory()) return "not a folder";
    const all = readdirSync(dir);
    if (!own && all.includes(UNFINISHED)) return "the run that made it did not finish its copies";
    const files = all.filter((name) => name !== UNFINISHED);
    if (!files.length) return null;
    let time = 0;
    for (const name of files) {
      const stat = lstatSync(path.join(dir, name));
      if (name === "cli-copies")
        return "it holds an old CLI or a wrapper of yours, which may be the only copy";
      if (!COPY.test(name) || !stat.isFile()) return `it holds more than config copies (${name})`;
      // A copy keeps its original's mtime on some systems: the latest of its times is when it was made.
      time = Math.max(time, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs);
    }
    return {
      path: dir,
      kind: named[1] ? "uninstall" : "upgrade",
      files,
      time,
      name: path.basename(dir),
    };
  } catch (error) {
    return `it cannot be read (${error instanceof Error ? error.message : String(error)})`;
  }
};

const foldersIn = (root: string): string[] => {
  try {
    return readdirSync(root)
      .toSorted()
      .map((name) => path.join(root, name));
  } catch {
    return [];
  }
};

const isBackup = (found: Backup | string | null): found is Backup =>
  found !== null && typeof found === "object";

/** Date the copies in `folder` after every older one (the clock may be behind), then drop its mark. */
export const stampBackup = (folder: string): void => {
  const newest = Math.max(
    0,
    ...foldersIn(path.dirname(folder))
      .filter((dir) => dir !== folder)
      .map((dir) => readBackup(dir))
      .filter(isBackup)
      .map((backup) => backup.time),
  );
  const own = readBackup(folder, true);
  try {
    if (isBackup(own) && own.time <= newest) {
      const at = new Date(Math.ceil(newest) + 1);
      for (const name of own.files) utimesSync(path.join(folder, name), at, at);
    }
    rmSync(path.join(folder, UNFINISHED), { force: true });
  } catch {
    // The change they were made for goes on; the mark stays, and so the folder.
  }
};

const bytesOf = (file: string): Buffer | null => {
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
};

/** Remove from `folder` the copies whose file is as it was, then the folder when it is empty; whether it stays. */
export const dropUnchanged = (folder: string, files: readonly string[]): boolean => {
  try {
    for (const file of files) {
      const copy = backupCopy(folder, file);
      const saved = bytesOf(copy);
      if (saved && bytesOf(file)?.equals(saved)) unlinkSync(copy);
    }
    if (readdirSync(folder).every((name) => name === UNFINISHED)) {
      rmSync(path.join(folder, UNFINISHED), { force: true });
      rmdirSync(folder);
    }
  } catch {
    // One that cannot be removed stays.
  }
  return existsSync(folder);
};

export type BackupSweep = {
  dryRun: boolean;
  /** Folders gone, or that would go, and why. */
  removed: { path: string; reason: string }[];
  /** How many backups are inside the limit. */
  kept: number;
  /** Folders the limit never touches, and any that could not be removed. */
  left: { path: string; reason: string }[];
};

/** Why `backup` is over the limit, or null. */
const overLimit = (backup: Backup, all: readonly Backup[], now: number): string | null => {
  let days = Number.POSITIVE_INFINITY;
  for (const name of backup.files) {
    const newer = all
      .filter(
        (other) =>
          other.kind === backup.kind &&
          other.time > backup.time &&
          other.name > backup.name &&
          other.files.includes(name),
      )
      .map((other) => other.time)
      .toSorted((a, b) => b - a);
    if (newer.length < KEEP_NEWEST) return null;
    days = Math.min(days, (Math.min(now, newer[KEEP_NEWEST - 1]) - backup.time) / DAY_MS);
  }
  return days >= KEEP_DAYS
    ? `each file in it has ${KEEP_NEWEST} newer ${backup.kind} copies, all made ${Math.floor(days)} or more days later`
    : null;
};

/** Apply the limit to every backup folder; with `dryRun` only say what would go. */
export const sweepConfigBackups = (
  stateDir: string,
  options: { dryRun: boolean; now?: number },
): BackupSweep => {
  const out: BackupSweep = { dryRun: options.dryRun, removed: [], kept: 0, left: [] };
  const backups: Backup[] = [];
  for (const dir of foldersIn(rootOf(stateDir))) {
    const found = readBackup(dir);
    if (typeof found === "string") out.left.push({ path: dir, reason: found });
    else if (found) backups.push(found);
  }
  for (const backup of backups) {
    const reason = overLimit(backup, backups, options.now ?? Date.now());
    if (!reason) {
      out.kept += 1;
      continue;
    }
    try {
      if (!options.dryRun) {
        // By name, never recursive: what came into the folder meanwhile keeps it.
        for (const name of backup.files) unlinkSync(path.join(backup.path, name));
        rmdirSync(backup.path);
      }
      out.removed.push({ path: backup.path, reason });
    } catch (error) {
      out.left.push({
        path: backup.path,
        reason: `not removed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return out;
};
