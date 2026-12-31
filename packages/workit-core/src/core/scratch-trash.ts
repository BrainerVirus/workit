// The trash for a scratch dir that no worktree takes along: its worktree is
// gone, or it never had one. A cleanup nobody watches deletes no notes for
// good (#1540). An entry is `<state>/scratch/.trash/<id>/`: the dir under its
// own name, and `entry.json`, which says where it was. Kept as long as a
// trashed worktree, under the same size limit (core/cleanup.ts). The scratch
// dirs of a trashed worktree go with that one, not here.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SCRATCH_OWNER_FILE, scratchRoot } from "../fanout-worktree";
import { removeTree } from "./remove-tree";

export const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a merged worktree, a deleted branch and a scratch dir can be restored. */
export const TRASH_DAYS = 14;
/** The size one repository's trash, or that of the scratch dirs, may reach before its oldest entries go early. */
export const TRASH_BYTES = 5 * 1024 ** 3;
/** A file of this name anywhere in a worker's scratch dir keeps the whole dir. */
export const KEEP_FILE = "KEEP";
/** In a scratch dir that came back: no sweep takes it for a day. */
const RESTORED_FILE = ".workit-restored";
const ENTRY_FILE = "entry.json";
/** What tells an entry's name from that of a worktree or a branch: git allows no colon in a branch. */
const PREFIX = "scratch:";

/** `dir` holds a KEEP file, or a directory that cannot be read; dependencies and git dirs are not searched. */
export const holdsKeep = (dir: string): boolean => {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  return (
    entries.some((entry) => entry.name === KEEP_FILE) ||
    entries.some(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== "node_modules" &&
        entry.name !== ".git" &&
        holdsKeep(path.join(dir, entry.name)),
    )
  );
};

/** Bytes under a directory, symlinks not followed. */
export function directoryBytes(dir: string): number {
  let total = 0;
  const pending = [dir];
  while (pending.length) {
    const current = pending.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else
        try {
          total += fs.lstatSync(file).size;
        } catch {
          // gone meanwhile
        }
    }
  }
  return total;
}

/** A file or a link somebody put into `dir`, at any depth; what cannot be read counts as one. */
const hasContent = (dir: string, own: readonly string[] = []): boolean => {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .some((entry) =>
        entry.isDirectory() ? hasContent(path.join(dir, entry.name)) : !own.includes(entry.name),
      );
  } catch {
    return true;
  }
};

const namesIn = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

export type ScratchEntryInTrash = {
  /** What `workit gc --restore` takes. */
  name: string;
  path: string;
  from: string;
  at: string;
  until: string;
};

const trashDir = (env: NodeJS.ProcessEnv): string => path.join(scratchRoot(env), ".trash");

/** The entries, oldest first. */
export const trashedScratches = (env: NodeJS.ProcessEnv = process.env): ScratchEntryInTrash[] => {
  return namesIn(trashDir(env))
    .flatMap((id) => {
      try {
        const file = path.join(trashDir(env), id, ENTRY_FILE);
        const { from, at } = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        if (typeof from !== "string" || typeof at !== "string") return [];
        const place = path.join(trashDir(env), id, path.basename(from));
        if (!fs.existsSync(place)) return [];
        const until = new Date(Date.parse(at) + TRASH_DAYS * DAY_MS).toISOString().slice(0, 10);
        return [{ name: `${PREFIX}${id}`, path: place, from, at, until }];
      } catch {
        return [];
      }
    })
    .toSorted((a, b) => a.at.localeCompare(b.at));
};

/**
 * Take the scratch dir `dir` away: to the trash, or for good when nobody put
 * anything into it (null). Throws when it cannot be moved; it is whole in its
 * place then. The caller has checked that it is a scratch dir of this user.
 */
export const trashScratch = (
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): ScratchEntryInTrash | null => {
  if (!hasContent(dir, [SCRATCH_OWNER_FILE, RESTORED_FILE])) {
    removeTree(dir);
    return null;
  }
  const from = path.resolve(dir);
  const slug = path.basename(from);
  const root = trashDir(env);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  let id = slug;
  for (;;)
    try {
      fs.mkdirSync(path.join(root, id), { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      id = `${slug}-${randomUUID().slice(0, 8)}`;
    }
  const at = new Date().toISOString();
  const place = path.join(root, id, slug);
  const record = () =>
    fs.writeFileSync(path.join(root, id, ENTRY_FILE), JSON.stringify({ from, at }), {
      mode: 0o600,
    });
  try {
    try {
      // Where it was is written first: a cleanup killed after the move leaves an entry that is whole.
      record();
      fs.renameSync(from, place);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      // A checkout on another volume. Until the copy is whole there is no entry.
      fs.rmSync(path.join(root, id, ENTRY_FILE));
      fs.cpSync(from, place, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
      record();
      removeTree(from);
    }
  } catch (error) {
    if (fs.existsSync(from)) removeTree(path.join(root, id));
    throw error;
  }
  const entry = trashedScratches(env).find(({ path: there }) => there === place);
  if (!entry) throw new Error(`${from} is not in the trash after the move`);
  return entry;
};

/** Put a trashed scratch dir back in its place, never over what is there now. Null: no entry has that name. */
export const restoreScratch = (
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): { path: string } | { error: string } | null => {
  if (!name.startsWith(PREFIX)) return null;
  const entry = trashedScratches(env).find((item) => item.name === name);
  if (!entry) return null;
  try {
    if (fs.lstatSync(entry.from, { throwIfNoEntry: false })) {
      if (hasContent(entry.from, [SCRATCH_OWNER_FILE]))
        return { error: `${entry.from} is taken; move that away, then restore ${name} again` };
      removeTree(entry.from);
    }
    fs.mkdirSync(path.dirname(entry.from), { recursive: true, mode: 0o700 });
    try {
      fs.renameSync(entry.path, entry.from);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      fs.cpSync(entry.path, entry.from, {
        recursive: true,
        preserveTimestamps: true,
        verbatimSymlinks: true,
      });
    }
    fs.writeFileSync(path.join(entry.from, RESTORED_FILE), "");
    removeTree(path.dirname(entry.path));
    return { path: entry.from };
  } catch (error) {
    return { error: `cannot restore ${name}: ${(error as Error).message}` };
  }
};

/** It came back from the trash less than a day ago. */
export const isRestoredScratch = (dir: string, now = Date.now()): boolean => {
  const at = fs.statSync(path.join(dir, RESTORED_FILE), { throwIfNoEntry: false })?.mtimeMs;
  return at !== undefined && now - at < DAY_MS;
};

/**
 * Delete for good what has been here for `days`, then the oldest while all of
 * it is over `limit`, but none younger than a day; the names. One with a KEEP
 * file stays.
 */
export const purgeScratches = (
  env: NodeJS.ProcessEnv = process.env,
  days = TRASH_DAYS,
  limit = TRASH_BYTES,
  now = Date.now(),
): string[] => {
  const entries = trashedScratches(env).map((entry) => ({
    ...entry,
    bytes: directoryBytes(entry.path),
    age: now - Date.parse(entry.at),
  }));
  let total = entries.reduce((sum, { bytes }) => sum + bytes, 0);
  const out: string[] = [];
  for (const { name, path: place, bytes, age } of entries) {
    if (age < days * DAY_MS && !(total > limit && age >= DAY_MS)) continue;
    if (holdsKeep(place)) continue;
    try {
      // The entry first: a purge killed midway leaves nothing that a restore would take for the whole.
      fs.rmSync(path.join(path.dirname(place), ENTRY_FILE));
      removeTree(path.dirname(place));
      total -= bytes;
      out.push(name);
    } catch {
      // Another purge has it, or it goes next time.
    }
  }
  // What a killed purge, or a copy cut short, left.
  for (const id of namesIn(trashDir(env))) {
    const place = path.join(trashDir(env), id);
    const at = fs.statSync(place, { throwIfNoEntry: false })?.mtimeMs ?? now;
    if (now - at >= DAY_MS && !fs.existsSync(path.join(place, ENTRY_FILE))) removeTree(place);
  }
  return out;
};
