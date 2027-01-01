// Old notes of finished work (#1545): a scratch folder that nobody used for 7
// days is packed small, stays readable, and is brought back by one command.
// Which folder may be packed is cleanup-scratch.ts's answer, how it is packed
// old-notes-pack.ts's, where it lies old-notes-store.ts's.
//
// Order of importance: nothing lost, then easy to read again, then space. So
// what is in doubt is packed or left alone, and a restore keeps the packed file.
import fs from "node:fs";
import path from "node:path";
import { redactText } from "../forge/redact";
import { isWorkerScratch, scratchProblem, scratchRoot } from "../fanout-worktree";
import { packRuntime } from "../store/pack";
import { nameNew, syncToDisk, textOf, WHOLE_DRAFT, writeWhole } from "./claim";
import {
  PACK_AFTER_MS,
  readScratchOwner,
  isSafeScratch,
  scratchJudge,
  tidyScratchParent,
  type ScratchDir,
  type ScratchEntry,
  type ScratchJudge,
} from "./cleanup-scratch";
import { isBareScratch } from "./old-notes-back";
import {
  freeMemory,
  isAllIn,
  packFolder,
  readPacked,
  removeFolder,
  scanFolder,
  toolFolderOf,
  unpackInto,
} from "./old-notes-pack";
import {
  claimStore,
  DAY_MS,
  BACK_DRAFT,
  draftName,
  PACK_DRAFT,
  packedName,
  dropWaiting,
  freeName,
  markUsed,
  oldNotesRoot,
  packedFile,
  readOldNotes,
  updateNote,
  waitingFolders,
  writeNote,
  type OldNote,
} from "./old-notes-store";
import { removeTree } from "./remove-tree";
import { OWN_SCRATCH_FILES, SCRATCH_MARK, SCRATCH_OWNER_FILE } from "./scratch-names";
import { worktreesDir } from "./workit-paths.mjs";

/** No new folder is begun after this much of a background run; the next run goes on. */
const RUN_MS = 2 * 60 * 1000;
/** A folder that could not be packed is not tried again unasked for a day. */
const RETRY_MS = DAY_MS;
/** No index is called so: those end in `.json`. */
const LEFT_FILE = "workit-left";

export type PackedFolder = {
  path: string;
  /** Its name in the store; null when it held nothing. */
  name: string | null;
  /** Size of its files, and of the packed file. */
  bytes: number;
  packed: number;
  /** What came free: less than `bytes` where a file has another name elsewhere, as Bun and pnpm do it. */
  freed: number;
};

export type PackReport = {
  packed: PackedFolder[];
  left: { path: string; reason: string }[];
  /** How many a later run takes. */
  later: number;
  /** Another run is at work. */
  busy: string | null;
};

export type PackOptions = {
  env?: NodeJS.ProcessEnv;
  callerSession?: string | null;
  now?: number;
  /** Nobody asked for it (`gc --auto`). */
  automatic?: boolean;
  /** Only these folders; all that are due without it. */
  only?: readonly string[];
  /** The person says that the work of `only` is over: 7 days without use are not asked for. */
  isEnded?: boolean;
  runMs?: number;
};

/** `begun`: how many runs were stopped (a shutdown, a kill) while they packed it. */
type Left = Record<string, { at: number; reason: string; begun?: number }>;
/** After so many it is not begun again unasked: each time it would start from nothing. */
const MAX_BEGUN = 3;
const STOPPED = `${MAX_BEGUN} runs were stopped before they had packed it, so no cleanup tries it again by itself; workit gc --scratch --apply packs it`;

const readLeft = (root: string): Left => {
  try {
    return (JSON.parse(textOf(path.join(root, LEFT_FILE)) ?? "{}") as Left | null) ?? {};
  } catch {
    return {};
  }
};

/** Delete the drafts of runs that were killed. A restore has no claim, so its draft gets a day. */
const dropDrafts = (root: string): void => {
  const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  for (const dir of [root, ...dirs.map(({ name }) => path.join(root, name))])
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const file = path.join(dir, name);
      const isOld = () => {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        return stat !== undefined && Date.now() - stat.mtimeMs > DAY_MS;
      };
      if (PACK_DRAFT.test(name)) fs.rmSync(file, { force: true });
      else if (WHOLE_DRAFT.test(name) && isOld()) fs.rmSync(file, { force: true });
      else if (dir === root && BACK_DRAFT.test(name) && isOld()) removeTree(file);
    }
};

const errorText = (error: unknown): string => (error as Error).message;

/** The worktree that the folder's work was done in, by its name. */
const worktreeOf = (dir: ScratchDir, env: NodeJS.ProcessEnv): string | null => {
  if (!dir.origin) return dir.worktreePath;
  const [repoDir, slice] = dir.name.split("/");
  return path.join(worktreesDir(env), repoDir, slice.replace(/\+try\d+$/u, ""));
};

const workOf = (judge: ScratchJudge, dir: ScratchDir, env: NodeJS.ProcessEnv) => {
  const repo = judge.repoOf(dir);
  const worktree = worktreeOf(dir, env);
  const isThere = repo !== null && fs.existsSync(repo);
  const branch = dir.origin?.branch ?? null;
  const known = { branch, pr: null, landed: false };
  const work = isThere && worktree ? judge.factsOf(repo).workOf(worktree, branch) : known;
  return { repo, ...work, landed: work.landed || dir.origin?.landed === true };
};

class StaysAsIs extends Error {}

/** A folder with nothing but these is empty. */
const OWN_MARKS: ReadonlySet<string> = new Set([SCRATCH_MARK, SCRATCH_OWNER_FILE]);

const packOne = async (
  judge: ScratchJudge,
  dir: ScratchDir,
  entry: ScratchEntry,
  options: { env: NodeJS.ProcessEnv; now: number; isEnded: boolean },
): Promise<PackedFolder> => {
  const { env, now, isEnded } = options;
  const root = oldNotesRoot(env);
  const from = dir.origin?.from ?? dir.path;
  const scan = scanFolder(dir.path);
  if ("problem" in scan) throw new StaysAsIs(scan.problem);
  /** Right before it goes: a process, a session or a KEEP file may have come meanwhile. */
  const checkAgain = () => {
    freeMemory(scan);
    if (!isSafeScratch(dir)) throw new StaysAsIs("path is no longer a safe scratch dir");
    const fresh = judge.judge(dir, undefined, true);
    if (fresh.action === "keep") throw new StaysAsIs(fresh.reason);
    freeMemory(scan);
  };
  const done = (name: string | null, packed: number, freed = 0): PackedFolder => {
    tidyScratchParent(dir);
    return { path: dir.path, name, bytes: entry.bytes, packed, freed };
  };
  const holds = scan.items.some(({ kind, path: file }) => kind !== "dir" && !OWN_MARKS.has(file));
  const before = readOldNotes(env).notes.filter((note) => note.from === from);
  const settle = () => {
    for (const note of before)
      if (note.clearing) updateNote(root, note.name, () => ({ clearing: undefined }));
  };
  if (!holds) {
    checkAgain();
    removeFolder(dir.path, scan);
    settle();
    return done(null, 0);
  }
  const used = new Date(now - entry.unusedMs).toISOString();
  // Brought back and not changed, or a cleanup that was cut short: it is packed already.
  for (const note of before) {
    if (!(await isAllIn(dir.path, root, note, scan).catch(() => false))) continue;
    checkAgain();
    const freed = removeFolder(dir.path, scan);
    updateNote(root, note.name, (last) => ({
      clearing: undefined,
      used: last.used > used ? last.used : used,
      ...(isEnded ? { ended: new Date(now).toISOString() } : {}),
    }));
    return done(note.name, 0, freed);
  }
  // A later folder in the place of one that was being taken away: it has its own 7 days.
  settle();
  if (!isEnded && entry.unusedMs < PACK_AFTER_MS) throw new StaysAsIs("used in the last 7 days");
  const size = scan.items.reduce((total, item) => total + item.size, 0);
  const disk = fs.statfsSync(root);
  if (disk.bavail * disk.bsize < size)
    throw new StaysAsIs("the disk has no room for its packed file while the folder is still there");
  const name = freeName(root, dir.name);
  const store = path.join(root, path.dirname(name));
  fs.mkdirSync(store, { recursive: true, mode: 0o700 });
  const draft = path.join(store, draftName("pack"));
  try {
    const format = packRuntime.hasZstd() ? "zstd" : "gzip";
    const contents = await packFolder(dir.path, scan, draft, format);
    checkAgain();
    const note: OldNote = {
      version: 1,
      name,
      from,
      ...workOf(judge, dir, env),
      session: readScratchOwner(dir.path)?.session ?? dir.impliedSession,
      ...(dir.origin ? { released: true } : {}),
      ...(isEnded ? { ended: new Date(now).toISOString() } : {}),
      packedAt: new Date(now).toISOString(),
      used,
      file: packedName(name, format),
      ...contents,
      clearing: true,
    };
    // The packed file gets its name last: with it the folder is packed, without it nothing happened.
    writeNote(root, note);
    nameNew(draft, packedFile(root, note));
    syncToDisk(store);
    let freed = 0;
    try {
      freed = removeFolder(dir.path, scan);
    } catch (error) {
      throw new StaysAsIs(`packed as ${name}, but still there in part: ${errorText(error)}`);
    }
    updateNote(root, name, () => ({ clearing: undefined }));
    return done(
      name,
      note.parts.reduce((total, part) => total + part, 0),
      freed,
    );
  } finally {
    fs.rmSync(draft, { force: true });
  }
};

/**
 * Pack the folders that are due, the biggest first. One run at a time on this
 * machine; a folder that fails is named and stays as it is.
 */
export async function packOldNotes(cwd: string, options: PackOptions = {}): Promise<PackReport> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const root = oldNotesRoot(env);
  const out: PackReport = { packed: [], left: [], later: 0, busy: null };
  const judge = scratchJudge(cwd, { ...options, env, now });
  const first = judge.snapshot();
  const isEnded = options.isEnded === true;
  const due = judge.dirs
    .filter((dir) => !options.only || options.only.includes(dir.path))
    .map((dir) => ({ dir, entry: judge.judge(dir, first, isEnded) }))
    .filter(({ dir, entry }) => {
      if (entry.action !== "pack" && options.only)
        out.left.push({ path: dir.path, reason: entry.reason });
      return entry.action === "pack";
    })
    .toSorted((a, b) => b.entry.bytes - a.entry.bytes);
  if (!due.length) return out;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const claim = claimStore(root);
  if (typeof claim === "string") return { ...out, busy: claim };
  const until = Date.now() + (options.runMs ?? (options.automatic ? RUN_MS : Infinity));
  try {
    dropDrafts(root);
    const isRecent = ({ at }: Left[string]) => now - at < RETRY_MS && at <= now;
    const left: Left = Object.fromEntries(
      Object.entries(readLeft(root)).filter(
        ([dir, one]) => isRecent(one) || (one.begun !== undefined && fs.existsSync(dir)),
      ),
    );
    const save = () => {
      try {
        writeWhole(path.join(root, LEFT_FILE), JSON.stringify(left), true);
      } catch {
        // A full disk: they are tried again sooner.
      }
    };
    for (const { dir, entry } of due) {
      const last = left[dir.path];
      const begun = last?.begun ?? 0;
      if (options.automatic && last && begun === MAX_BEGUN) {
        // Said once; the person's own call still packs it.
        out.left.push({ path: dir.path, reason: STOPPED });
        left[dir.path] = { ...last, begun: begun + 1 };
      }
      if (options.automatic && last && (isRecent(last) || begun >= MAX_BEGUN)) continue;
      if (Date.now() >= until) {
        out.later += 1;
        continue;
      }
      // Written down first: a run that is killed says nothing.
      left[dir.path] = {
        at: now,
        reason: "a run was stopped while it packed it",
        begun: begun + 1,
      };
      save();
      try {
        out.packed.push(await packOne(judge, dir, entry, { env, now, isEnded }));
        delete left[dir.path];
      } catch (error) {
        const reason = errorText(error);
        out.left.push({ path: dir.path, reason });
        left[dir.path] = { at: now, reason };
      }
    }
    save();
  } finally {
    claim();
  }
  return out;
}

/** The packed folders, and those that wait for it; who looks at the list uses all of them. */
export const listOldNotes = (env: NodeJS.ProcessEnv = process.env, now = Date.now()) => {
  for (const { name } of readOldNotes(env).notes) markUsed(oldNotesRoot(env), name, now);
  const found = readOldNotes(env);
  return {
    ...found,
    notes: found.notes.map(shown),
    waiting: waitingFolders(env).map((one) => ({ ...one, name: nameOf(one) })),
  };
};

/** An index as it is printed: one of an earlier Workit may still have a secret in its first lines. */
const shown = (note: OldNote): OldNote => ({
  ...note,
  notes: note.notes.map((head) => ({ ...head, lines: head.lines.map((line) => redactText(line)) })),
});

type Waiting = ReturnType<typeof waitingFolders>[number];
const nameOf = (one: Waiting): string => `${one.repoDir}/${path.basename(one.path)}`;

export type Hit = { path: string; line: number | null; text: string };
export type Found = {
  /** `index`: names and first lines only, no packed file was opened. */
  looked: "index" | "files";
  hits: { note: OldNote; hits: Hit[] }[];
  /** Packed files that cannot be read. */
  broken: { name: string; reason: string }[];
};

const HITS_SHOWN = 5;
const SHOWN_CHARS = 200;
/** A file above this is a log nobody reads line by line; the rest of it is not searched. */
const SEARCHED_BYTES = 32 * 1024 ** 2;

const hitsInIndex = (note: OldNote, word: string): Hit[] => {
  const has = (text: string) => text.toLowerCase().includes(word);
  const top = [note.name, note.branch ?? "", note.pr === null ? "" : `#${note.pr}`];
  return [
    ...(top.some(has) ? [{ path: "", line: null, text: top.filter(Boolean).join(" ") }] : []),
    ...note.notes.flatMap(({ path: file, lines }) => {
      const text = [file, ...lines].find(has);
      return text === undefined ? [] : [{ path: file, line: null, text }];
    }),
  ].slice(0, HITS_SHOWN);
};

const hitsInFiles = async (root: string, note: OldNote, word: string): Promise<Hit[]> => {
  const hits: Hit[] = [];
  /** Shown after the others: a word is in many a package. */
  const inTools: Hit[] = [];
  await readPacked(packedFile(root, note), note, (item) => {
    const found = toolFolderOf(item.path) === null ? hits : inTools;
    if (item.kind !== "file" || found.length >= HITS_SHOWN) return null;
    const parts: Buffer[] = [];
    let size = 0;
    return {
      write: (bytes) => {
        if (size < SEARCHED_BYTES) parts.push(Buffer.from(bytes));
        size += bytes.length;
      },
      end: () => {
        const bytes = Buffer.concat(parts);
        if (bytes.subarray(0, 8192).includes(0)) return;
        const text = bytes.toString("utf8");
        let safe: string | null = null;
        for (const [at, line] of text.split("\n").entries()) {
          if (found.length >= HITS_SHOWN || !line.toLowerCase().includes(word)) continue;
          safe ??= redactText(text);
          // In a key of several lines no line is a secret by itself.
          const own = safe.includes(line) ? line : redactText(line);
          const isHidden = own === line && !safe.includes(line);
          const print = isHidden ? "[REDACTED]" : own.trim().slice(0, SHOWN_CHARS);
          found.push({ path: item.path, line: at + 1, text: print });
        }
      },
    };
  });
  return [...hits, ...inTools].slice(0, HITS_SHOWN);
};

/** Search for `word`: in the index first; in the packed files when that finds nothing, or with `all`. */
export async function findOldNotes(
  word: string,
  options: { all?: boolean; env?: NodeJS.ProcessEnv; now?: number } = {},
): Promise<Found> {
  const env = options.env ?? process.env;
  const root = oldNotesRoot(env);
  const { notes } = readOldNotes(env);
  const wanted = word.toLowerCase();
  const out: Found = { looked: "index", hits: [], broken: [] };
  if (!options.all)
    out.hits = notes
      .map((note) => ({ note: shown(note), hits: hitsInIndex(shown(note), wanted) }))
      .filter(({ hits }) => hits.length);
  if (!out.hits.length) {
    out.looked = "files";
    for (const note of notes)
      try {
        const named = hitsInIndex(shown(note), wanted).filter(({ path: file }) => !file);
        const hits = [...named, ...(await hitsInFiles(root, note, wanted))];
        if (hits.length) out.hits.push({ note: shown(note), hits });
      } catch (error) {
        out.broken.push({ name: note.name, reason: errorText(error) });
      }
  }
  for (const { note } of out.hits) markUsed(root, note.name, options.now ?? Date.now());
  return out;
}

/** Where a folder goes back to: only ever into the scratch root of now, wherever it was. */
const placeOf = (
  from: string,
  name: string,
  env: NodeJS.ProcessEnv,
): string | { error: string } => {
  const to = isWorkerScratch(from, env) ? from : path.join(scratchRoot(env), ...name.split("/"));
  const problem = scratchProblem(to, env);
  if (problem) return { error: problem };
  return !isBareScratch(to) ? { error: `${to} is there already; move it away first` } : to;
};

/** Free the place of a folder that comes back: only files of Workit itself go, and the directory only when it is empty then. */
const freePlace = (to: string): void => {
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(to, { throwIfNoEntry: false })) return;
  for (const name of OWN_SCRATCH_FILES) fs.rmSync(path.join(to, name), { force: true });
  fs.rmdirSync(to);
};

/** A folder that was not packed yet: one rename, and it counts as used now. */
const bringWaiting = (one: Waiting, env: NodeJS.ProcessEnv): Back => {
  const claim = claimStore(oldNotesRoot(env));
  if (typeof claim === "string") return { error: claim };
  try {
    const to = placeOf(one.origin.from, nameOf(one), env);
    if (typeof to !== "string") return to;
    freePlace(to);
    fs.utimesSync(one.path, new Date(), new Date());
    fs.renameSync(one.path, to);
    dropWaiting(one.path);
    return { path: to, note: null };
  } catch (error) {
    return { error: `${nameOf(one)} did not come back: ${errorText(error)}` };
  } finally {
    claim();
  }
};

/** Bring a packed folder back to its place, whole or not at all. The packed file stays. */
const bringPacked = async (note: OldNote, env: NodeJS.ProcessEnv, now: number): Promise<Back> => {
  const root = oldNotesRoot(env);
  const draft = path.join(root, draftName("back"));
  try {
    const to = placeOf(note.from, note.name, env);
    if (typeof to !== "string") return to;
    // First, so that no expiry takes the file while it is read. Nothing of a cut-short removal
    // is left in that place, so what comes back is not taken for it.
    const fresh = updateNote(root, note.name, ({ used }) => ({
      used: new Date(Math.max(now, Date.parse(used))).toISOString(),
      clearing: undefined,
    }));
    if (!fresh) throw new Error("its index is gone or cannot be read");
    fs.mkdirSync(draft, { mode: 0o700 });
    await unpackInto(root, fresh, draft);
    freePlace(to);
    fs.renameSync(draft, to);
    return { path: to, note: shown(note) };
  } catch (error) {
    return { error: `${note.name} did not come back: ${errorText(error)}` };
  } finally {
    if (fs.existsSync(draft)) removeTree(draft);
  }
};

/** `note` is null for a folder that was not packed yet. */
type Back = { path: string; note: OldNote | null } | { error: string };

/**
 * Bring back the folder that `name` means: its whole name, or the last part when
 * only one has it. Null when none is called so.
 */
export async function restoreOldNotes(
  name: string,
  options: { env?: NodeJS.ProcessEnv; now?: number } = {},
): Promise<Back | null> {
  const env = options.env ?? process.env;
  // One that waits is newer than a packed one of that name.
  const all = [
    ...waitingFolders(env).map((one) => ({
      name: nameOf(one),
      back: () => bringWaiting(one, env),
    })),
    ...readOldNotes(env).notes.map((note) => ({
      name: note.name,
      back: () => bringPacked(note, env, options.now ?? Date.now()),
    })),
  ];
  const exact = all.find((one) => one.name === name);
  if (exact) return exact.back();
  const some = all.filter((one) => path.posix.basename(one.name) === name);
  const names = [...new Set(some.map((one) => one.name))];
  if (names.length > 1)
    return { error: `${names.length} packed folders are called ${name}: ${names.join(", ")}` };
  return some[0]?.back() ?? null;
}
