// Where old notes live, `<state>/old-notes` (#1545): one packed file for each
// scratch folder, `<repo>/<slice>.tar.zst`, with a small index beside it,
// `<repo>/<slice>.json`, so that a list and a first search open no packed file.
// Beside `<state>/scratch`, not in it: an older Workit looks only there.
//
// The packed file is what counts: it gets its name last, so an index without
// one means nothing, and one without an index is listed and never deleted.
//
// A trash entry that is purged and a slice that is released hand their scratch
// folder over with one rename (`handOver`), to `<repo>/.waiting/<id>/<slice>`.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PackFormat } from "../store/pack";
import { claimIn, textOf, writeWhole } from "./claim";
import { stateDir } from "./workit-paths.mjs";

export const DAY_MS = 24 * 60 * 60 * 1000;

const WAITING = ".waiting";
const ORIGIN_FILE = "from.json";
/** A packed file before it has its name, and a folder on its way back: copies, and nothing else is called so. */
export const PACK_DRAFT = /^\.draft-pack-[\da-f]{8}$/u;
export const BACK_DRAFT = /^\.draft-back-[\da-f]{8}$/u;
export const draftName = (kind: "pack" | "back"): string =>
  `.draft-${kind}-${randomUUID().slice(0, 8)}`;

/** What was known of the work when its folder was handed over. */
export type Origin = {
  /** The place the folder had. */
  from: string;
  repo: string | null;
  branch: string | null;
  /** Its work is on the trunk. */
  landed: boolean;
};

export type NoteHead = { path: string; lines: string[] };

/** `packages`: only so many packages in it, each proven by itself; the rest was packed. */
export type LeftOut = { path: string; files: number; bytes: number; packages?: number };

/** `.git` files in it, or worktrees of a repository in it, whose other side is gone; `first` names some. */
export type GoneGit = { count: number; first: { path: string; target: string }[] };

export type OldNote = {
  version: 1;
  /** `<repo>/<slice>`; a later folder of that name gets an ending. */
  name: string;
  from: string;
  repo: string | null;
  branch: string | null;
  pr: number | null;
  /** Its work is on the trunk. */
  landed: boolean;
  /** The session that the folder was made in. */
  session: string | null;
  /** Its slice had ended, or its worktree had left the trash, before it was packed. */
  released?: true;
  /** When a person said that this work is over. */
  ended?: string;
  packedAt: string;
  /** The last use: of the folder before it was packed, then a list, a search or a restore. */
  used: string;
  format: PackFormat;
  /** The packed file, beside this index. */
  file: string;
  /** Its parts in bytes, each readable alone: notes and pictures, scripts and logs, the end. */
  parts: [number, number, number];
  files: number;
  /** Size of the files before. */
  bytes: number;
  scripts: { files: number; bytes: number };
  /** Each folder that a tool made, as its own mark proves, and that was not packed. */
  leftOut: LeftOut[];
  goneGit?: GoneGit;
  notes: NoteHead[];
  /** What goes in a week (old-notes-expire.ts): all of it for its age, or its scripts and logs for the size limit. */
  notice?: { what: "age" | "size"; at: string; seen?: string };
  /** Its scripts and logs went for the size limit. */
  dropped?: { at: string; files: number; bytes: number };
  /** The folder may still be there, in part: every file of it is in the packed one. */
  clearing?: true;
};

export const oldNotesRoot = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(stateDir(env), "old-notes");

/** One run packs or deletes at a time on this machine: a function that ends it, or who is at work. */
export const claimStore = (root: string): (() => void) | string => claimIn(root, "workit-claim");

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Lenient on what it does not know (D17); null when what a reader relies on is not there. */
const parseNote = (text: string | null): OldNote | null => {
  try {
    const raw = JSON.parse(text ?? "null") as Partial<OldNote> | null;
    if (
      !raw ||
      typeof raw.name !== "string" ||
      typeof raw.from !== "string" ||
      typeof raw.file !== "string" ||
      path.basename(raw.file) !== raw.file ||
      (raw.format !== "zstd" && raw.format !== "gzip") ||
      !Array.isArray(raw.parts) ||
      raw.parts.length !== 3 ||
      !raw.parts.every(isNumber) ||
      Number.isNaN(Date.parse(raw.used ?? "")) ||
      Number.isNaN(Date.parse(raw.packedAt ?? ""))
    )
      return null;
    const size = (value: unknown) => (isNumber(value) ? value : 0);
    return {
      ...(raw as OldNote),
      repo: typeof raw.repo === "string" ? raw.repo : null,
      branch: typeof raw.branch === "string" ? raw.branch : null,
      pr: isNumber(raw.pr) ? raw.pr : null,
      session: typeof raw.session === "string" ? raw.session : null,
      landed: raw.landed === true,
      files: size(raw.files),
      bytes: size(raw.bytes),
      scripts: { files: size(raw.scripts?.files), bytes: size(raw.scripts?.bytes) },
      leftOut: Array.isArray(raw.leftOut) ? raw.leftOut : [],
      notes: Array.isArray(raw.notes) ? raw.notes : [],
    };
  } catch {
    return null;
  }
};

const indexFile = (root: string, name: string): string => path.join(root, `${name}.json`);

/** The packed file of `note`. */
export const packedFile = (root: string, note: Pick<OldNote, "name" | "file">): string =>
  path.join(root, path.dirname(note.name), note.file);

const packedSize = (root: string, note: OldNote): number | null =>
  fs.lstatSync(packedFile(root, note), { throwIfNoEntry: false })?.size ?? null;

/** A repository may be called `.github`, so a dot alone says nothing. */
const isOwnName = (name: string): boolean =>
  name === WAITING || PACK_DRAFT.test(name) || BACK_DRAFT.test(name);

/** The packed file of the folder `name`; `isNotesOnly`: after its scripts and logs went. No folder's own name ends so. */
export const packedName = (name: string, format: PackFormat, isNotesOnly = false): string =>
  `${path.basename(name)}.tar.${isNotesOnly ? "notes." : ""}${format === "zstd" ? "zst" : "gz"}`;
const IS_PACKED = /\.tar\.(?:notes\.)?(?:zst|gz)$/u;

const namesIn = (dir: string, kind: "isFile" | "isDirectory"): string[] => {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry[kind]() && !isOwnName(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
};
const dirsIn = (dir: string): string[] => namesIn(dir, "isDirectory");
const filesIn = (dir: string): string[] => namesIn(dir, "isFile");

/** Every packed folder, by name; `strays` are packed files that no index names. */
export const readOldNotes = (
  env: NodeJS.ProcessEnv = process.env,
): { notes: OldNote[]; strays: string[] } => {
  const root = oldNotesRoot(env);
  const notes: OldNote[] = [];
  const strays: string[] = [];
  for (const dir of ["", ...dirsIn(root)]) {
    const files = filesIn(path.join(root, dir));
    const known = new Set<string>();
    for (const file of files.filter((name) => name.endsWith(".json"))) {
      const name = path.posix.join(dir, file.slice(0, -".json".length));
      const note = parseNote(textOf(path.join(root, dir, file)));
      if (!note || note.name !== name || packedSize(root, note) === null) continue;
      known.add(note.file);
      notes.push(note);
    }
    for (const file of files)
      if (IS_PACKED.test(file) && !known.has(file)) strays.push(path.join(root, dir, file));
  }
  return { notes: notes.toSorted((a, b) => a.name.localeCompare(b.name)), strays };
};

export const writeNote = (root: string, note: OldNote): void =>
  writeWhole(indexFile(root, note.name), `${JSON.stringify(note)}\n`, true);

/** Change the index of `name` as it is now; null when it is gone. */
export const updateNote = (
  root: string,
  name: string,
  change: (note: OldNote) => Partial<OldNote>,
): OldNote | null => {
  const note = parseNote(textOf(indexFile(root, name)));
  if (!note) return null;
  const next = { ...note, ...change(note) };
  writeNote(root, next);
  return next;
};

/** Delete a packed folder for good; its index last, so that a kill leaves no file without one. */
export const deleteNote = (root: string, note: OldNote): void => {
  fs.rmSync(packedFile(root, note), { force: true });
  fs.rmSync(indexFile(root, note.name), { force: true });
  try {
    fs.rmdirSync(path.dirname(indexFile(root, note.name)));
  } catch {
    // Others are in it.
  }
};

/** A list, a search that found it and a restore count as use. */
export const markUsed = (root: string, name: string, now: number): void => {
  try {
    updateNote(root, name, ({ used }) => ({
      used: new Date(Math.max(now, Date.parse(used))).toISOString(),
    }));
  } catch {
    // A full disk: reading still works.
  }
};

/** A free name for the folder `folder`; where the system ignores case, `A` takes the place of `a`. */
export const freeName = (root: string, folder: string): string => {
  const isTaken = (name: string) => {
    const dir = path.join(root, path.dirname(name));
    const start = `${path.basename(name)}.tar.`.toLowerCase();
    return filesIn(dir).some((file) => file.toLowerCase().startsWith(start));
  };
  let name = folder;
  while (isTaken(name)) name = `${folder}-${randomUUID().slice(0, 8)}`;
  return name;
};

/**
 * Take the scratch folder `dir` from a trash entry or a slice that ends, with
 * one rename. The cleanup packs it once nobody has used it for a while.
 */
export const handOver = (
  dir: string,
  repoDir: string,
  origin: Origin,
  env: NodeJS.ProcessEnv,
): string => {
  const place = path.join(oldNotesRoot(env), repoDir, WAITING, randomUUID().slice(0, 8));
  fs.mkdirSync(place, { recursive: true, mode: 0o700 });
  const to = path.join(place, path.basename(origin.from));
  try {
    writeWhole(path.join(place, ORIGIN_FILE), JSON.stringify(origin), true);
    fs.renameSync(dir, to);
  } catch (error) {
    dropWaiting(to);
    throw error;
  }
  return to;
};

/** Remove what is left around a folder that waited, once it is gone. */
export const dropWaiting = (folder: string): void => {
  if (fs.existsSync(folder)) return;
  const place = path.dirname(folder);
  fs.rmSync(path.join(place, ORIGIN_FILE), { force: true });
  for (const dir of [place, path.dirname(place), path.dirname(path.dirname(place))])
    try {
      fs.rmdirSync(dir);
    } catch {
      return;
    }
};

/** The folders that wait to be packed. */
export const waitingFolders = (
  env: NodeJS.ProcessEnv = process.env,
): { path: string; repoDir: string; origin: Origin }[] => {
  const root = oldNotesRoot(env);
  return dirsIn(root).flatMap((repoDir) =>
    dirsIn(path.join(root, repoDir, WAITING)).flatMap((id) => {
      const place = path.join(root, repoDir, WAITING, id);
      let origin: Partial<Origin> = {};
      try {
        origin = JSON.parse(textOf(path.join(place, ORIGIN_FILE)) ?? "{}") as Partial<Origin>;
      } catch {
        // Unknown work then.
      }
      return dirsIn(place).map((name) => ({
        path: path.join(place, name),
        repoDir,
        origin: {
          from:
            typeof origin.from === "string"
              ? origin.from
              : path.join(stateDir(env), "scratch", repoDir, name),
          repo: typeof origin.repo === "string" ? origin.repo : null,
          branch: typeof origin.branch === "string" ? origin.branch : null,
          landed: origin.landed === true,
        },
      }));
    }),
  );
};
