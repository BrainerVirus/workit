// Backups a killed `workit git commit` left behind (#907 follow-up).
//
// While its hooks run, a path-form commit puts a partly staged file's staged
// content in the working tree and keeps the original under
// `<git dir>/workit/unstaged-<pid>-<ms>/` (git/hide-unstaged.ts). A commit
// killed before it put the original back leaves that folder. Each saved file
// is then in one of these states:
//
// - restored: the working tree holds the original again; nothing to do.
// - hidden: the working tree still holds exactly the staged content the hide
//   step wrote, so putting the original back loses nothing.
// - moved: the commit was killed while it replaced the file, which is missing
//   and sits beside its place; it goes back first.
// - gone: the folder no longer has its copy (it was being removed).
// - changed: someone edited the file since; it is never overwritten, and the
//   folder stays so the original can be copied back by hand.
// - unhashable: git could not hash the working-tree file, so whether it was
//   edited is unknown; it is treated as changed.
//
// `workit doctor` reports the folders (unstaged_backups); `workit gc
// --unstaged` lists them and, with --apply, restores the hidden files and
// removes a folder once none of its files is changed. A folder whose
// committing process still runs is a commit in progress and is left alone, and
// so is every folder of a worktree in which any `workit git commit` runs.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
import {
  BACKUP_DIR,
  discard,
  isMoved,
  MANIFEST,
  onlyCopies,
  putBackMoved,
  readManifest,
  restoreSaved,
  restoreTurn,
  runGit,
  type SavedFile,
  stillRuns,
} from "./hide-unstaged";

export type BackupFileState = "restored" | "hidden" | "moved" | "gone" | "changed" | "unhashable";

export type UnstagedBackup = {
  dir: string;
  pid: number;
  ageMs: number;
  /** The committing process still runs: a commit in progress. */
  live: boolean;
  top: string | null;
  files: { file: string; state: BackupFileState }[];
  /** Why the folder cannot be read or checked; it is kept. */
  problem?: string;
};

export type BackupAction = "removed" | "restored" | "kept" | "would remove" | "would restore";

export type UnstagedSweep = {
  apply: boolean;
  backups: (UnstagedBackup & { action: BackupAction; reason: string })[];
};

const listDir = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** Every git dir of the repository at `cwd`: the main one and each linked worktree's. */
const gitDirs = (cwd: string): string[] => {
  const run = runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (run.status !== 0) return [];
  const common = run.stdout.trim();
  const worktrees = path.join(common, "worktrees");
  return [common, ...listDir(worktrees).map((name) => path.join(worktrees, name))];
};

/**
 * The blob git would store for the working-tree file now; null when it is
 * gone, undefined when git could not hash it.
 */
const worktreeBlob = (top: string, file: string): string | null | undefined => {
  const target = path.join(top, file);
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return null;
  const run = stat.isSymbolicLink()
    ? runGit(top, ["hash-object", "--stdin"], readlinkSync(target))
    : runGit(top, ["hash-object", `--path=${file}`, "--", file]);
  return run.status === 0 ? run.stdout.trim() : undefined;
};

const isOriginal = (dir: string, top: string, entry: SavedFile): boolean => {
  const target = path.join(top, entry.file);
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (entry.link !== undefined)
    return !!stat?.isSymbolicLink() && readlinkSync(target) === entry.link;
  if (entry.copy === null) return !stat;
  if (!stat?.isFile()) return false;
  return readFileSync(target).equals(readFileSync(path.join(dir, entry.copy)));
};

const fileState = (dir: string, top: string, entry: SavedFile): BackupFileState => {
  if (isMoved(dir, top, entry)) return "moved";
  if (
    entry.link === undefined &&
    entry.copy !== null &&
    !lstatSync(path.join(dir, entry.copy), { throwIfNoEntry: false })?.isFile()
  )
    return "gone";
  if (isOriginal(dir, top, entry)) return "restored";
  const blob = worktreeBlob(top, entry.file);
  if (blob === undefined) return "unhashable";
  return blob === entry.staged ? "hidden" : "changed";
};

const inspect = (dir: string, pid: number, startedAt: number, now: number): UnstagedBackup => {
  const base = {
    dir,
    pid,
    ageMs: Math.max(0, now - startedAt),
    live: stillRuns(pid, startedAt),
    top: null,
    files: [],
  };
  try {
    // The manifest is written before a file is touched and removed first once
    // all are back: without one there is nothing to put back.
    if (!existsSync(path.join(dir, MANIFEST))) return base;
    const manifest = readManifest(dir);
    if (!manifest) return { ...base, problem: `no readable ${MANIFEST} in the folder` };
    const { top } = manifest;
    if (!existsSync(top))
      return {
        ...base,
        top,
        files: manifest.files.map((entry) => ({ file: entry.file, state: "changed" as const })),
        problem: `its worktree ${top} is gone`,
      };
    return {
      ...base,
      top,
      files: manifest.files.map((entry) => ({
        file: entry.file,
        state: fileState(dir, top, entry),
      })),
    };
  } catch (error) {
    return { ...base, problem: `could not be checked: ${(error as Error).message}` };
  }
};

/** The backup folders in one git dir's `workit/`. */
const backupsIn = (store: string, now = Date.now()): UnstagedBackup[] =>
  listDir(store).flatMap((name) => {
    const match = BACKUP_DIR.exec(name);
    return match ? [inspect(path.join(store, name), Number(match[1]), Number(match[2]), now)] : [];
  });

const stores = (cwd: string): string[] => gitDirs(cwd).map((dir) => path.join(dir, "workit"));

/** The backup folders under every git dir of the repository at `cwd`. */
export const findUnstagedBackups = (cwd: string, now = Date.now()): UnstagedBackup[] =>
  stores(cwd).flatMap((store) => backupsIn(store, now));

const summary = (backup: UnstagedBackup, state: BackupFileState): string[] =>
  backup.files.filter((entry) => entry.state === state).map((entry) => entry.file);

type Swept = UnstagedSweep["backups"][number];

/** Put one folder's hidden files back (with `apply`), or say what would be done. */
const sweepOne = (found: UnstagedBackup, apply: boolean): Swept => {
  let backup = found;
  if (backup.live)
    return { ...backup, action: "kept", reason: `commit in progress (pid ${backup.pid})` };
  const manifest = backup.problem ? null : readManifest(backup.dir);
  if (apply && manifest) {
    putBackMoved(backup.dir, manifest);
    const again = Date.now();
    backup = inspect(backup.dir, backup.pid, again - backup.ageMs, again);
  }
  if (backup.problem) return { ...backup, action: "kept", reason: backup.problem };
  const hidden = [...summary(backup, "hidden"), ...summary(backup, "moved")];
  const changed = summary(backup, "changed");
  const unhashable = summary(backup, "unhashable");
  const copies = manifest ? onlyCopies(backup.dir, manifest) : [];
  const kept = [
    ...(changed.length ? [`changed since the commit: ${changed.join(", ")}; not overwritten`] : []),
    ...(unhashable.length ? [`could not hash: ${unhashable.join(", ")}; not overwritten`] : []),
    ...(copies.length
      ? [`only copy of what a hook staged or of an edit: ${copies.join(", ")}`]
      : []),
  ];
  const keep = kept.length ? `${kept.join("; ")}; the folder stays: ${backup.dir}` : null;
  const nothing = backup.files.length ? "every file already restored" : "no file to put back";
  if (!apply) {
    if (hidden.length)
      return {
        ...backup,
        action: "would restore",
        reason: `would put back ${hidden.join(", ")}${keep ? `; ${keep}` : ""}`,
      };
    return keep
      ? { ...backup, action: "kept", reason: keep }
      : { ...backup, action: "would remove", reason: nothing };
  }
  const failed: string[] = [];
  const files = backup.files.map((entry) => {
    if (entry.state !== "hidden") return entry;
    const saved = manifest!.files.find((item) => item.file === entry.file)!;
    try {
      restoreSaved(backup.dir, manifest!.top, saved);
      return { ...entry, state: "restored" as const };
    } catch {
      failed.push(entry.file);
      return entry;
    }
  });
  if (failed.length || keep) {
    const back = hidden.filter((file) => !failed.includes(file));
    return {
      ...backup,
      files,
      action: back.length ? "restored" : "kept",
      reason: [
        ...(back.length ? [`put back ${back.join(", ")}`] : []),
        ...(failed.length ? [`could not put back ${failed.join(", ")}`] : []),
        ...(keep ? [keep] : []),
      ].join("; "),
    };
  }
  discard(backup.dir);
  return {
    ...backup,
    files,
    action: "removed",
    reason: hidden.length ? `put back ${hidden.join(", ")}` : nothing,
  };
};

/**
 * List the backup folders and, with `apply`, put each hidden file back and
 * remove a folder once none of its files is changed and it holds no only
 * copy. Never writes over a
 * changed file, and leaves a worktree alone while a commit runs in it.
 */
export function sweepUnstagedBackups(cwd: string, options: { apply: boolean }): UnstagedSweep {
  const { apply } = options;
  const backups = stores(cwd).flatMap((store): Swept[] => {
    const found = backupsIn(store);
    if (!apply || !found.length) return found.map((backup) => sweepOne(backup, false));
    const turn = restoreTurn(store);
    if ("busy" in turn)
      return found.map((backup) => ({ ...backup, action: "kept", reason: turn.busy }));
    try {
      // Read again: another gc may have been here first.
      return backupsIn(store).map((backup) => {
        try {
          return sweepOne(backup, true);
        } catch (error) {
          return { ...backup, action: "kept", reason: (error as Error).message };
        }
      });
    } finally {
      turn.leave();
    }
  });
  return { apply, backups };
}
