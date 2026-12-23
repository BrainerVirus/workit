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
// leaves them there; `workit doctor` reports such a folder, and
// `workit gc --unstaged` or the next commit puts them back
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

const GIT_TIMEOUT_MS = 20_000;

export const runGit = (cwd: string, args: string[], input?: string, index?: string) =>
  spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    ...(index ? { env: { ...process.env, PATH: process.env.PATH, GIT_INDEX_FILE: index } } : {}),
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    windowsHide: true,
  });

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

const savedContent = (dir: string, entry: SavedFile): Content => {
  if (entry.link !== undefined) return { kind: "link", link: entry.link };
  if (entry.copy === null) return { kind: "none" };
  return {
    kind: "file",
    bytes: fs.readFileSync(path.join(dir, entry.copy)),
    mode: entry.mode,
  };
};

/**
 * The two names beside a file a step uses: `taken` holds the file moved
 * aside, `fresh` the bytes about to replace it. Beside it, so a rename never
 * crosses a filesystem; named after the backup folder, so `recoverKilled`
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
  const run = spawnSync("git", ["merge-file", "-p", "-q", ...names], {
    cwd: dir,
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: 1024 ** 3,
    windowsHide: true,
  });
  for (const name of names) fs.rmSync(name, { force: true });
  // Above 0: how many conflicts, or an error (binary content).
  return run.status === 0 ? run.stdout : null;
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
   * meanwhile. `index` is the index the commit used. Null when every file is
   * as it was, else what to tell the user.
   */
  restore: (index?: string) => string | null;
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

const readManifest = (dir: string): BackupManifest | null => {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8")) as BackupManifest;
    return value.version === 1 && Array.isArray(value.files) ? value : null;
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
  const restore = (index?: string): string | null => {
    // What a formatter hook staged is in the commit, not an edit to keep.
    if (index) checkoutInto(store, COMMITTED, top, files, index);
    const failed: string[] = [];
    const mergedFiles: string[] = [];
    const kept: SavedFile[] = [];
    for (const entry of manifest.files) {
      try {
        const committed = contentOf(path.join(store, COMMITTED, entry.file));
        const outcome = putOriginal(store, top, entry, committed);
        if (outcome === "merged") mergedFiles.push(entry.file);
        if (outcome === "kept") kept.push(entry);
      } catch {
        failed.push(entry.file);
      }
    }
    const displaced = displacedIn(store).map((name) => path.join(store, name));
    const lines = [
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
    if (!kept.length && !displaced.length && !failed.length)
      fs.rmSync(store, { recursive: true, force: true });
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
 * After a commit killed between moving a file aside and putting the next one
 * in its place: put the file back, so the folder reads like any other killed
 * commit's. Returns whether this worktree has a killed commit's folder.
 */
export function recoverKilled(cwd: string): boolean {
  const store = gitLine(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "workit"]);
  if (!store) return false;
  let names: string[];
  try {
    names = fs.readdirSync(store);
  } catch {
    return false;
  }
  let found = false;
  for (const name of names) {
    const match = BACKUP_DIR.exec(name);
    if (!match || processAlive(Number(match[1]))) continue;
    found = true;
    const dir = path.join(store, name);
    const manifest = readManifest(dir);
    for (const entry of manifest?.files ?? []) {
      const target = path.join(manifest!.top, entry.file);
      const { taken, fresh } = besides(dir, target, entry.file);
      try {
        fs.rmSync(fresh, { force: true });
        const left = contentOf(taken);
        if (left.kind === "none") continue;
        const known =
          same(left, savedContent(dir, entry)) ||
          same(left, contentOf(path.join(dir, STAGED, entry.file)));
        // The kill came after the next file was in place: nothing to put back.
        if (known && contentOf(target).kind !== "none") fs.rmSync(taken, { force: true });
        else putBack(dir, taken, target);
      } catch {
        // Left as it is: the folder stays, and the next commit tries again.
      }
    }
  }
  return found;
}
