// Hide the unstaged rest of the files a path-form commit takes in part (#907).
//
// `workit git commit -- <paths>` commits a file staged in part through a
// private index that holds its staged hunks. The pre-commit hooks would see
// that file as staged in part (`MM`) and run their own stash of the unstaged
// rest: lefthook before 2.2 does it with `git diff --output <file> --`, which
// git reads as `--no-index` in a linked worktree (the patch file sits in the
// main checkout's git dir, outside the worktree) and fails with "Not a git
// repository" (exit 129). So workit hides the rest itself: each such file
// gets its staged content in the working tree while the commit runs, and its
// exact bytes and mode back afterwards. Hooks then check what is committed
// and find nothing staged in part to stash.
//
// The originals are copied to `<git dir>/workit/unstaged-<pid>-<ms>/` with a
// manifest first and removed only once restored, so an interrupted commit
// leaves them there: the next commit names such a folder, `workit doctor`
// reports it and `workit gc --unstaged` puts them back
// (git/unstaged-backups.ts).
//
// Hooks can take minutes, and an agent, an editor or a formatter may write
// the file meanwhile. So neither step ever writes over a file: the one there
// is moved aside (a rename, so whatever it holds at that moment is what is
// looked at), put back when it is not what was expected, and replaced by an
// exclusive create. What an edit leaves is merged with the unstaged rest, or
// both are kept and named.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
// The default import: the tests stop the process at each of these calls.
import fs from "node:fs";
import path from "node:path";
import { callGit, callGitBytes, stoppedText } from "./run";

/** A stopped call has no status and no output, and says so in `stderr`: every caller undoes its step then. */
export const runGit = (cwd: string, args: string[], input?: string, index?: string) => {
  const call = callGit(cwd, args, {
    input,
    ...(index ? { env: { ...process.env, PATH: process.env.PATH, GIT_INDEX_FILE: index } } : {}),
  });
  return call.stopped ? { status: null, stdout: "", stderr: stoppedText(call) } : call;
};

const gitLine = (cwd: string, args: string[]): string | null => {
  const run = runGit(cwd, args);
  return run.status === 0 ? run.stdout.trim() : null;
};

/** A backup folder's name: the committing process and when it started. */
export const BACKUP_DIR = /^unstaged-(\d+)-(\d+)$/u;
export const MANIFEST = "files.json";
/** In the backup folder: the staged content exactly as it was put in the working tree. */
const STAGED = "staged";
/** In the backup folder: what the hooks left staged, in its working-tree form. */
const COMMITTED = "committed";
/** How often a file that changes under a step is looked at again. */
const TRIES = 10;

/**
 * One file set aside. `copy` (a name in the folder) holds its bytes; null
 * with no `link`: the file was gone from the working tree. `staged` is the
 * blob the hide step wrote to the working tree.
 */
export type SavedFile = {
  file: string;
  copy: string | null;
  mode: number;
  link?: string;
  staged: string;
};

export type BackupManifest = {
  version: 1;
  pid: number;
  createdAt: number;
  /** The worktree's top directory. */
  top: string;
  files: SavedFile[];
  /** The commit ended and told the user why the folder stays. */
  settled?: true;
};

export const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists under another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The process `pid` that was at work at `at` still runs. One that started later only got its number,
 * which Windows gives out again at once; when the system does not say when it started, it counts as the same.
 */
export const stillRuns = (pid: number, at: number): boolean => {
  if (!processAlive(pid)) return false;
  const windows = process.platform === "win32";
  // Only these two keep the time of the start. Elsewhere it is worked out from the clock of now, so a
  // clock put ahead would make a commit that runs look dead, and a pid is not given out again soon there.
  if (pid === process.pid || !(windows || process.platform === "darwin")) return true;
  const [command, args] = windows
    ? [
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`,
        ],
      ]
    : ["ps", ["-o", "lstart=", "-p", String(pid)]];
  const run = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
    env: { ...process.env, PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC0" },
  });
  const said = String(run.stdout).trim();
  // Nothing said is NaN, which is not later: it runs, unless it ended while the system was asked.
  return !(Date.parse(windows ? said : `${said} UTC`) > at) && processAlive(pid);
};

type Content =
  | { kind: "none" }
  | { kind: "link"; link: string }
  | { kind: "file"; bytes: Buffer; mode: number }
  /** A directory or a special file: never moved, never written over. */
  | { kind: "other" };

const contentOf = (file: string): Content => {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { kind: "none" };
  if (stat.isSymbolicLink()) return { kind: "link", link: fs.readlinkSync(file) };
  if (!stat.isFile()) return { kind: "other" };
  return { kind: "file", bytes: fs.readFileSync(file), mode: stat.mode & 0o7777 };
};

const sameBytes = (a: Content, b: Content): boolean => {
  if (a.kind === "file") return b.kind === "file" && a.bytes.equals(b.bytes);
  if (a.kind === "link") return b.kind === "link" && a.link === b.link;
  return a.kind === "none" && b.kind === "none";
};

const same = (a: Content, b: Content): boolean =>
  sameBytes(a, b) && (a.kind !== "file" || b.kind !== "file" || a.mode === b.mode);

/** What a file set aside held; null when its copy is gone from the folder. */
const savedContent = (dir: string, entry: SavedFile): Content | null => {
  if (entry.link !== undefined) return { kind: "link", link: entry.link };
  if (entry.copy === null) return { kind: "none" };
  const copy = contentOf(path.join(dir, entry.copy));
  return copy.kind === "file" ? { ...copy, mode: entry.mode } : null;
};

/** Remove a folder nothing needs: the manifest first, so a kill in between leaves one that names no file. */
export const discard = (dir: string): void => {
  fs.rmSync(path.join(dir, MANIFEST), { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
};

/**
 * The two names beside a file a step uses: `taken` holds the file moved
 * aside, `fresh` the bytes about to replace it. Beside it, so a rename never
 * crosses a filesystem; named after the backup folder, so `putBackMoved`
 * finds what a kill between the two calls left.
 */
const besides = (dir: string, target: string, file: string) => {
  const key = `${path.basename(dir)}-${createHash("sha256").update(file).digest("hex").slice(0, 8)}`;
  return {
    taken: path.join(path.dirname(target), `.workit-taken-${key}`),
    fresh: path.join(path.dirname(target), `.workit-fresh-${key}`),
  };
};

/** Create `target` as a copy of `from`; false when something is already there. */
const createFrom = (from: string, target: string): boolean => {
  try {
    const stat = fs.lstatSync(from);
    if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), target);
    else
      try {
        fs.linkSync(from, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
        // A filesystem without hard links.
        fs.copyFileSync(from, target, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(target, stat.mode & 0o7777);
      }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
};

/**
 * Put a file moved aside back. When a newer one took its place meanwhile that
 * one stays, and the one moved aside is kept in the backup folder.
 */
const putBack = (dir: string, taken: string, target: string): void => {
  if (contentOf(taken).kind === "other") {
    fs.renameSync(taken, target);
    return;
  }
  if (!createFrom(taken, target)) {
    let n = 0;
    while (!createFrom(taken, path.join(dir, `${DISPLACED}${n}`))) n += 1;
  }
  fs.rmSync(taken, { force: true });
};

const DISPLACED = "displaced-";
const displacedIn = (dir: string): string[] =>
  fs.readdirSync(dir).filter((name) => name.startsWith(DISPLACED));

/**
 * Replace `target` by `next` if it still is `expected`; false, with the file
 * as somebody else left it, when it is not.
 */
function swap(dir: string, target: string, file: string, expected: Content, next: Content) {
  const { taken, fresh } = besides(dir, target, file);
  try {
    if (next.kind === "link") fs.symlinkSync(next.link, fresh);
    else if (next.kind === "file") {
      fs.writeFileSync(fresh, next.bytes);
      fs.chmodSync(fresh, next.mode);
    }
    if (expected.kind === "none") return next.kind === "none" || createFrom(fresh, target);
    try {
      fs.renameSync(target, taken);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    let placed = false;
    try {
      placed =
        same(contentOf(taken), expected) && (next.kind === "none" || createFrom(fresh, target));
    } finally {
      if (!placed) putBack(dir, taken, target);
    }
    if (placed) fs.rmSync(taken, { force: true });
    return placed;
  } finally {
    fs.rmSync(fresh, { force: true });
  }
}

/** `now` (an edit of `base`) and `original` (the unstaged rest of `base`) in one file; null when they overlap. */
const merged = (dir: string, base: Content, original: Content, now: Content): Buffer | null => {
  if (base.kind !== "file" || original.kind !== "file" || now.kind !== "file") return null;
  const names = ["merge-original", "merge-base", "merge-now"].map((name) => path.join(dir, name));
  [original, base, now].forEach((content, index) => fs.writeFileSync(names[index], content.bytes));
  const run = callGitBytes(dir, ["merge-file", "-p", "-q", ...names], { maxBuffer: 1024 ** 3 });
  for (const name of names) fs.rmSync(name, { force: true });
  // Above 0: how many conflicts, or an error (binary content).
  return !run.stopped && run.ok ? run.stdout : null;
};

/**
 * Put one file's original back. `restored`: the file is as it was. `merged`:
 * it was edited meanwhile and now holds the edit and the original's unstaged
 * rest. `kept`: the two overlap, so the edit stays and the original is only in
 * the backup folder. What the hooks staged themselves (`committed`) is no edit.
 */
function putOriginal(
  dir: string,
  top: string,
  entry: SavedFile,
  committed: Content = { kind: "none" },
): "restored" | "merged" | "kept" {
  const target = path.join(top, entry.file);
  const original = savedContent(dir, entry);
  if (!original) throw new Error(`the copy of ${entry.file} is gone from ${dir}`);
  const staged = contentOf(path.join(dir, STAGED, entry.file));
  for (let tries = 0; tries < TRIES; tries += 1) {
    const now = contentOf(target);
    if (same(now, original)) return "restored";
    if (now.kind === "other") return "kept";
    let next: Content | null = null;
    // A folder an older Workit made has no staged copy: its caller compared the blob.
    if (staged.kind === "none" || same(now, staged)) next = original;
    // The hooks rewrote and staged it (a formatter).
    else if (sameBytes(now, committed) && !sameBytes(committed, staged)) next = original;
    if (next) {
      if (swap(dir, target, entry.file, now, next)) return "restored";
      continue;
    }
    const base = committed.kind === "none" ? staged : committed;
    const bytes = merged(dir, base, original, now);
    if (!bytes || now.kind !== "file" || original.kind !== "file") return "kept";
    const chmodded = staged.kind === "file" && now.mode !== staged.mode;
    const mode = chmodded ? now.mode : original.mode;
    if (swap(dir, target, entry.file, now, { kind: "file", bytes, mode })) return "merged";
  }
  return "kept";
}

/** Put one saved file back as it was; throws when it could not, or not without losing an edit. */
export function restoreSaved(dir: string, top: string, entry: SavedFile): void {
  if (putOriginal(dir, top, entry) === "kept" || displacedIn(dir).length)
    throw new Error(`${entry.file} was edited meanwhile; its original stays in ${dir}`);
}

export type HiddenUnstaged = {
  /**
   * Put every file's working-tree bytes and mode back, keeping what was edited
   * meanwhile. `index` is the index the commit used, `refused` that nothing
   * was committed. Null when every file is as it was, else what to tell the user.
   */
  restore: (index?: string, refused?: boolean) => string | null;
};

/** `path -> staged blob` from the real index (top-relative paths). */
const stagedBlobs = (top: string, files: readonly string[]): Map<string, string> => {
  const blobs = new Map<string, string>();
  const run = runGit(top, ["ls-files", "-s", "-z", "--", ...files.map((f) => `:(literal)${f}`)]);
  for (const entry of (run.stdout ?? "").split("\0")) {
    const match = /^\d+ ([0-9a-f]+) 0\t(.+)$/u.exec(entry);
    if (match) blobs.set(match[2], match[1]);
  }
  return blobs;
};

/** Write `files` from an index into `<dir>/<name>/` as a checkout would; the error, or null. */
const checkoutInto = (
  dir: string,
  name: string,
  top: string,
  files: readonly string[],
  index?: string,
): string | null => {
  const into = path.join(dir, name);
  fs.mkdirSync(into, { recursive: true });
  // The folder's path comes on top of the file's own: past 260 characters on Windows.
  const run = runGit(
    top,
    ["-c", "core.longpaths=true", "checkout-index", `--prefix=${into}/`, "--", ...files],
    undefined,
    index,
  );
  return run.status === 0 ? null : (run.stderr ?? "").trim() || "git checkout-index failed";
};

const writeManifest = (dir: string, manifest: BackupManifest): void => {
  const temp = path.join(dir, `${MANIFEST}.tmp`);
  fs.writeFileSync(temp, JSON.stringify(manifest));
  fs.renameSync(temp, path.join(dir, MANIFEST));
};

export const readManifest = (dir: string): BackupManifest | null => {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8")) as BackupManifest;
    return value.version === 1 &&
      typeof value.top === "string" &&
      value.files.every((entry) => typeof entry.file === "string")
      ? value
      : null;
  } catch {
    return null;
  }
};

/** The first parent folder of `file` that is a symlink: git tracks nothing below one. */
const linkedParent = (top: string, file: string): string | null => {
  const parts = file.split("/").slice(0, -1);
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const parent = parts.slice(0, depth).join("/");
    if (fs.lstatSync(path.join(top, parent), { throwIfNoEntry: false })?.isSymbolicLink())
      return parent;
  }
  return null;
};

/**
 * Replace each of `files` (top-relative, each staged in part) in the working
 * tree with its staged content from the real index. Returns the restorer, or
 * an error when a file could not be saved or replaced (nothing is left
 * changed then).
 */
export function hideUnstaged(
  cwd: string,
  files: readonly string[],
): HiddenUnstaged | { error: string } {
  const top = gitLine(cwd, ["rev-parse", "--show-toplevel"]);
  const createdAt = Date.now();
  const store = gitLine(cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    `workit/unstaged-${process.pid}-${createdAt}`,
  ]);
  if (!top || !store)
    return { error: "could not locate the worktree to set the unstaged changes aside" };
  const blobs = stagedBlobs(top, files);
  const missing = files.filter((file) => !blobs.has(file));
  if (missing.length) return { error: `no staged content to commit for ${missing.join(", ")}` };
  const manifest: BackupManifest = {
    version: 1,
    pid: process.pid,
    createdAt,
    top,
    files: [],
  };
  /** Copy the file as it is now to the folder; what was copied. */
  const save = (file: string, index: number): Content => {
    const now = contentOf(path.join(top, file));
    if (now.kind === "other") throw new Error(`${file} is not a file`);
    const entry: SavedFile = { file, copy: null, mode: 0, staged: blobs.get(file)! };
    if (now.kind === "link") entry.link = now.link;
    if (now.kind === "file") {
      entry.copy = String(index);
      entry.mode = now.mode;
      fs.writeFileSync(path.join(store, entry.copy), now.bytes);
    }
    manifest.files[index] = entry;
    return now;
  };
  const restore = (index?: string, refused = false): string | null => {
    // What a formatter hook staged is in the commit, not an edit to keep.
    if (index) checkoutInto(store, COMMITTED, top, files, index);
    const failed: string[] = [];
    const mergedFiles: string[] = [];
    const kept: SavedFile[] = [];
    const rewritten: string[] = [];
    for (const entry of manifest.files) {
      try {
        const committed = contentOf(path.join(store, COMMITTED, entry.file));
        const outcome = putOriginal(store, top, entry, committed);
        if (outcome === "merged") mergedFiles.push(entry.file);
        if (outcome === "kept") kept.push(entry);
        else if (
          refused &&
          committed.kind !== "none" &&
          !sameBytes(committed, contentOf(path.join(store, STAGED, entry.file)))
        )
          rewritten.push(entry.file);
      } catch {
        failed.push(entry.file);
      }
    }
    const displaced = displacedIn(store).map((name) => path.join(store, name));
    // Staged by a hook and committed nowhere: it may hold somebody's edit.
    const copies = path.join(path.dirname(store), `refused-${process.pid}-${createdAt}`);
    if (rewritten.length) fs.renameSync(path.join(store, COMMITTED), copies);
    const lines = [
      ...rewritten.map(
        (file) =>
          `the hooks changed and staged ${file} before the commit was refused; that version is ${path.join(copies, file)}`,
      ),
      ...(mergedFiles.length
        ? [
            `${mergedFiles.join(", ")} was edited while the commit ran: the working tree holds that edit and the unstaged changes, merged`,
          ]
        : []),
      ...kept.map(
        (entry) =>
          `${entry.file} was edited while the commit ran and the edit overlaps its unstaged changes: the working tree holds the edit, the version with the unstaged changes is ${
            entry.copy === null
              ? entry.link === undefined
                ? "the file deleted"
                : `a symlink to ${entry.link}`
              : path.join(store, entry.copy)
          }; combine them, then delete ${store}`,
      ),
      ...(displaced.length
        ? [
            `a file was written twice while it was put back; the first version is ${displaced.join(", ")}`,
          ]
        : []),
      ...(failed.length
        ? [
            `could not put back the unstaged changes of ${failed.join(", ")}; the originals are in ${store} (workit gc --unstaged --apply restores them)`,
          ]
        : []),
    ];
    if (!kept.length && !displaced.length && !failed.length) discard(store);
    else if (!failed.length) writeManifest(store, { ...manifest, settled: true });
    return lines.length ? lines.join("\n") : null;
  };
  let contents: Content[];
  try {
    for (const file of files) {
      const link = linkedParent(top, file);
      if (link) throw new Error(`${link}, a parent folder of ${file}, is a symlink`);
    }
    fs.mkdirSync(store, { recursive: true });
    contents = files.map(save);
    const failure = checkoutInto(store, STAGED, top, files);
    if (failure) throw new Error(failure);
    writeManifest(store, manifest);
  } catch (error) {
    fs.rmSync(store, { recursive: true, force: true });
    return {
      error: `could not set the unstaged changes aside: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    files.forEach((file, index) => {
      const target = path.join(top, file);
      const staged = contentOf(path.join(store, STAGED, file));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      for (let tries = 1; !swap(store, target, file, contents[index], staged); tries += 1) {
        if (tries === TRIES) throw new Error(`${file} keeps changing`);
        // Edited since it was copied: the original is what is there now.
        contents[index] = save(file, index);
        writeManifest(store, manifest);
      }
    });
  } catch (error) {
    const restored = restore();
    return {
      error: `could not put the staged content of ${files.join(", ")} in the working tree: ${error instanceof Error ? error.message : String(error)}${restored ? `; ${restored}` : ""}`,
    };
  }
  return { restore };
}

/**
 * Clear what a commit killed inside `swap` left beside its files: one moved
 * aside goes back when nothing took its place. Only under `restoreTurn`.
 */
export function putBackMoved(dir: string, manifest: BackupManifest): void {
  for (const entry of manifest.files) {
    const target = path.join(manifest.top, entry.file);
    const { taken, fresh } = besides(dir, target, entry.file);
    fs.rmSync(fresh, { force: true });
    const left = contentOf(taken);
    if (left.kind === "none") continue;
    const original = savedContent(dir, entry);
    const known =
      (original !== null && same(left, original)) ||
      same(left, contentOf(path.join(dir, STAGED, entry.file)));
    // The kill came after the next file was in place: nothing to put back.
    if (known && contentOf(target).kind !== "none") fs.rmSync(taken, { force: true });
    else putBack(dir, taken, target);
  }
}

/** Whether `entry`'s file is missing because its commit was killed inside `swap`. */
export const isMoved = (dir: string, top: string, entry: SavedFile): boolean => {
  const target = path.join(top, entry.file);
  return (
    contentOf(target).kind === "none" &&
    contentOf(besides(dir, target, entry.file).taken).kind !== "none"
  );
};

/** Whether a commit killed inside `swap` left a file of the folder `dir` beside its place. */
export const swapLeft = (dir: string): boolean => {
  const manifest = readManifest(dir);
  return !!manifest?.files.some((entry) => {
    const beside = besides(dir, path.join(manifest.top, entry.file), entry.file);
    return [beside.taken, beside.fresh].some((file) => contentOf(file).kind !== "none");
  });
};

/**
 * What only the folder `dir` still holds: files displaced by a second save,
 * and what a hook staged where neither the staged nor the working-tree file
 * has it (the commit may have been refused, so it may be nowhere else).
 */
export const onlyCopies = (dir: string, manifest: BackupManifest): string[] => [
  ...displacedIn(dir).map((name) => path.join(dir, name)),
  ...manifest.files.flatMap(({ file }) => {
    const copy = path.join(dir, COMMITTED, file);
    const committed = contentOf(copy);
    const elsewhere = [path.join(dir, STAGED, file), path.join(manifest.top, file)];
    return committed.kind === "none" ||
      elsewhere.some((other) => sameBytes(committed, contentOf(other)))
      ? []
      : [copy];
  }),
];

// ---------------------------------------------------------------------------
// One at a time in a worktree: commits, or a restore of killed commits' files.
//
// Each writes its marker (`<git dir>/workit/<kind>-<pid>-<ms>`) first and
// looks for the other's second, so of two that start at the same moment at
// least one sees the other. The restore always gives way to a commit; a commit
// waits for the restore it sees, which takes milliseconds. Of several restores
// the oldest marker stays and waits, the newer ones go and come again when no
// other is there: else slow looks (Windows) keep them meeting until they give up.

const COMMITTING = /^committing-(\d+)-(\d+)$/u;
const RESTORING = /^restoring-(\d+)-(\d+)$/u;
/** Past these a live pid is another process that got the number (hooks get 10 minutes). */
const COMMIT_TTL_MS = 60 * 60_000;
const RESTORE_TTL_MS = 60_000;
const TURN_WAIT_MS = 10_000;

const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const names = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/** The live processes that `kind` names in `store`, `own` aside; dead markers are removed. */
function* allLiveIn(store: string, kind: RegExp, ttlMs: number, own?: string) {
  for (const name of names(store)) {
    const match = kind.exec(name);
    if (!match || name === own) continue;
    const pid = Number(match[1]);
    const at = Number(match[2]);
    if (Date.now() - at < ttlMs && stillRuns(pid, at)) yield { pid, at };
    else if (kind !== BACKUP_DIR) fs.rmSync(path.join(store, name), { force: true });
  }
}

/** The pid of the first of them, or null. */
const liveIn = (store: string, kind: RegExp, ttlMs: number): number | null => {
  for (const { pid } of allLiveIn(store, kind, ttlMs)) return pid;
  return null;
};

const mark = (store: string, kind: string): string => {
  const name = `${kind}-${process.pid}-${Date.now()}`;
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, name), "");
  return name;
};

/** The pid of a commit that runs in the worktree of `store`; an older Workit's shows by its folder. */
const committing = (store: string): number | null =>
  liveIn(store, COMMITTING, COMMIT_TTL_MS) ?? liveIn(store, BACKUP_DIR, COMMIT_TTL_MS);

export type Turn = { leave: () => void };

/**
 * A commit's turn in the worktree of `cwd`, with the folders killed commits
 * left there (nothing of them is touched); an error when a restore holds on.
 */
export function commitTurn(cwd: string): (Turn & { killed: string[] }) | { error: string } {
  const store = gitLine(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "workit"]);
  if (!store) return { killed: [], leave: () => {} };
  let own: string;
  try {
    own = mark(store, "committing");
  } catch {
    // A git dir nothing can be written to: git itself says so.
    return { killed: [], leave: () => {} };
  }
  const leave = () => fs.rmSync(path.join(store, own), { force: true });
  const deadline = Date.now() + TURN_WAIT_MS;
  for (;;) {
    const pid = liveIn(store, RESTORING, RESTORE_TTL_MS);
    if (pid === null) break;
    if (Date.now() >= deadline) {
      leave();
      return { error: `workit gc --unstaged (pid ${pid}) is still putting files back` };
    }
    pause(20);
  }
  const killed = names(store).filter((name) => {
    const match = BACKUP_DIR.exec(name);
    if (!match || stillRuns(Number(match[1]), Number(match[2]))) return false;
    const dir = path.join(store, name);
    // Gone when that commit ended by itself just now.
    return fs.existsSync(dir) && !readManifest(dir)?.settled;
  });
  return { killed: killed.map((name) => path.join(store, name)), leave };
}

/** A restore's turn in the worktree of `store`, or why it cannot have it now. */
export function restoreTurn(store: string): Turn | { busy: string } {
  const deadline = Date.now() + TURN_WAIT_MS;
  for (;;) {
    let own: string;
    try {
      own = mark(store, "restoring");
    } catch (error) {
      return { busy: `cannot write to ${store}: ${(error as Error).message}` };
    }
    const leave = () => fs.rmSync(path.join(store, own), { force: true });
    const since = Number(RESTORING.exec(own)?.[2]);
    for (;;) {
      const commit = committing(store);
      if (commit !== null) {
        leave();
        return { busy: `commit in progress (pid ${commit})` };
      }
      const others = [...allLiveIn(store, RESTORING, RESTORE_TTL_MS, own)];
      // Past its time (the machine slept) the others take the own marker for a dead one.
      if (!others.length && Date.now() - since < RESTORE_TTL_MS) return { leave };
      if (Date.now() >= deadline) {
        leave();
        return { busy: "another workit gc --unstaged is at work" };
      }
      if (others.some(({ at, pid }) => at < since || (at === since && pid < process.pid))) break;
      pause(20);
    }
    leave();
    // Back only when no other is there: a new marker at once would hold up the one that waits.
    do pause(10 + Math.random() * 60);
    while (Date.now() < deadline && liveIn(store, RESTORING, RESTORE_TTL_MS) !== null);
  }
}
