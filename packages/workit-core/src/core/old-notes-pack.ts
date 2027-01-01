// Packing one scratch folder and taking it away (#1545). Nothing may be lost:
// the packed file is written as a draft and read back, and the folder is looked
// at again; only when every file in it is in the packed one, byte for byte,
// does the packed file get its name. Then each file goes by itself, if it is
// still the one that was compared. A kill at any point leaves the folder, or
// the packed file, or both. Links are kept as links and never followed.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { gitRun } from "../fanout";
import { packer, unpacker, type PackFormat } from "../store/pack";
import {
  fileBytes,
  FolderChanged,
  readTar,
  TAR_END,
  tarOf,
  type TarItem,
  type TarSink,
} from "../store/tar";
import { syncToDisk, textOf } from "./claim";
import { REGENERABLE } from "./cleanup";
import { DRAFT, packedFile, updateNote, type NoteHead, type OldNote } from "./old-notes-store";
import { removeTree } from "./remove-tree";
import { SCRATCH_MARK, SCRATCH_OWNER_FILE } from "./scratch-names";

/** Level 19 halves what gzip makes of notes, at 3 MB a second; above this size a tenth of the time is worth 3%. */
const SMALLEST_UP_TO = 512 * 1024 ** 2;
const levelFor = (bytes: number): number => (bytes <= SMALLEST_UP_TO ? 19 : 6);

/** Folders a tool fills by itself in any home: a download cache, or what it installed. */
const CACHES = [
  ".bun/install/cache",
  ".npm/_cacache",
  ".yarn/cache",
  ".cargo/registry",
  ".rustup/toolchains",
  ".angular/cache",
  ".cache",
];
/** Of cleanup.ts's list, what a person or a reviewer may have put something into: packed, not dropped. */
const MAY_BE_NOTES = new Set([
  ".workit-scratch",
  "bin",
  "test-results",
  "playwright-report",
  "node_modules",
  ".cache",
]);
/** Build output, only where git ignores it. */
const BUILD_OUTPUT = new Set([...REGENERABLE].filter((name) => !MAY_BE_NOTES.has(name)));
/** The first line of a CACHEDIR.TAG (bford.info/cachedir): a tool can make the folder again. Cargo writes one. */
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";

/** What a size limit may take before its time. Everything that is not here counts as a note. */
const SCRIPT_OR_LOG =
  /\.(?:log|out|err|trace|jsonl|ndjson|sh|bash|zsh|fish|ps1|psm1|bat|cmd|[cm]?[jt]s|[jt]sx|py|rb|pl|lua|rs|go|java|kt|c|h|cc|cpp|hpp|cs|php|sql|css|scss|map|diff|patch|lock)$/iu;
const NOTE_TEXT = /\.(?:md|markdown|txt|rst|adoc|org)$/iu;

export type ScanItem = TarItem & { ino: number };
export type Scan = {
  items: ScanItem[];
  /** Folders a command makes again, relative. */
  again: { path: string; files: number; bytes: number }[];
  /** Sockets, pipes and the trash's own mark: they hold nothing. */
  empty: string[];
};

const own = typeof process.getuid === "function" ? process.getuid() : null;

class Unfit extends Error {}

/** Size of `dir`, or null when it holds a repository, an `.env` or another user's file: somebody's, whatever the folder is called. */
const sizeOfAgain = (dir: string, isDeps: boolean): { files: number; bytes: number } | null => {
  let [files, bytes] = [0, 0];
  const pending = [dir];
  while (pending.length) {
    const at = pending.pop() as string;
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      if (entry.name === ".git" || (!isDeps && /^\.env(?:\.|$)/u.test(entry.name))) return null;
      const file = path.join(at, entry.name);
      const { size, uid } = fs.lstatSync(file);
      // It could go only in part; `scan` then finds and names it.
      if (own !== null && uid !== own) return null;
      if (entry.isDirectory()) pending.push(file);
      else {
        files += 1;
        bytes += size;
      }
    }
  }
  return { files, bytes };
};

const isInRepository = (dir: string): boolean => {
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, ".git"))) return true;
    if (path.dirname(at) === at) return false;
  }
};

/** Whether a command makes `name` in `parent` again, and git tracks nothing in it. What git cannot say is no. */
const isMadeAgain = (parent: string, rel: string, name: string): boolean => {
  const isBuild = BUILD_OUTPUT.has(name);
  const isTagged = () =>
    textOf(path.join(parent, name, "CACHEDIR.TAG"))?.startsWith(CACHE_TAG) === true;
  const isKnown =
    name === "node_modules" ||
    CACHES.some((cache) => `/${rel}`.endsWith(`/${cache}`)) ||
    isTagged();
  if (!isKnown && !isBuild) return false;
  if (!isInRepository(parent)) return isKnown;
  const git = ["-c", "core.fsmonitor=false"];
  const tracked = gitRun(parent, [...git, "ls-files", "-z", "--", name]);
  if (!tracked.ok || tracked.stdout !== "") return false;
  return isKnown || gitRun(parent, [...git, "check-ignore", "-q", "--", name]).ok;
};

/** Everything in `root`; an Unfit error says why it must stay as it is. */
const scan = (root: string): Scan => {
  const out: Scan = { items: [], again: [], empty: [] };
  const pending = [""];
  while (pending.length) {
    const dir = pending.pop() as string;
    for (const { name } of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${name}` : name;
      const full = path.join(root, rel);
      // A name that is no UTF-8 cannot be opened again by what readdir made of it.
      if (name.includes("\uFFFD")) throw new Unfit(`cannot read the name of ${full}`);
      const stat = fs.lstatSync(full);
      if (own !== null && stat.uid !== own) throw new Unfit(`${full} belongs to another user`);
      const item = {
        path: rel,
        size: 0,
        mode: stat.mode & 0o7777,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
      };
      if (stat.isSymbolicLink())
        out.items.push({ ...item, kind: "link", link: fs.readlinkSync(full) });
      else if (rel === SCRATCH_MARK) out.empty.push(rel);
      else if (stat.isFile()) out.items.push({ ...item, kind: "file", size: stat.size });
      else if (stat.isSocket() || stat.isFIFO()) out.empty.push(rel);
      else if (!stat.isDirectory()) throw new Unfit(`${full} is a device`);
      else {
        const size = isMadeAgain(path.join(root, dir), rel, name)
          ? sizeOfAgain(full, name === "node_modules")
          : null;
        if (size) out.again.push({ path: rel, ...size });
        else {
          out.items.push({ ...item, kind: "dir" });
          pending.push(rel);
        }
      }
    }
  }
  out.items.sort((a, b) => (a.path < b.path ? -1 : 1));
  return out;
};

/** `scan`, or why the folder stays: a file that cannot be read, or is somebody else's. */
export const scanFolder = (root: string): Scan | { problem: string } => {
  try {
    return scan(root);
  } catch (error) {
    return { problem: (error as Error).message };
  }
};

export const isScriptOrLog = (item: Pick<TarItem, "kind" | "path">): boolean =>
  item.kind === "file" && SCRIPT_OR_LOG.test(item.path);

const sum = (items: readonly TarItem[]): number =>
  items.reduce((total, { size }) => total + size, 0);

const NOTES_SHOWN = 40;
const LINES_SHOWN = 3;
const LINE_CHARS = 160;

/** The first lines of each note, those nearest to the top first; an empty file is none. */
const headsOf = (root: string, items: readonly ScanItem[]): NoteHead[] =>
  items
    .filter(({ kind, path: file, size }) => kind === "file" && size > 0 && NOTE_TEXT.test(file))
    .map((item) => ({ item, depth: item.path.split("/").length }))
    .toSorted((a, b) => a.depth - b.depth || b.item.mtimeMs - a.item.mtimeMs)
    .slice(0, NOTES_SHOWN)
    .map(({ item }) => {
      const fd = fs.openSync(path.join(root, item.path), "r");
      try {
        const bytes = Buffer.alloc(4096);
        const text = bytes.toString("utf8", 0, fs.readSync(fd, bytes, 0, bytes.length, 0));
        return {
          path: item.path,
          lines: text
            .split(/\r?\n/u)
            .map((line) => line.trim().slice(0, LINE_CHARS))
            .filter((line) => /[\p{L}\p{N}]/u.test(line))
            .slice(0, LINES_SHOWN),
        };
      } finally {
        fs.closeSync(fd);
      }
    });

type Parts = OldNote["parts"];
/** What a packed file says of a folder: enough to compare, nothing of the content. */
type Packed = Map<string, TarItem & { sha: string }>;

/** The bytes of a packed file, its parts one after the other: Node stops at the end of the first one by itself. */
async function* unpacked(file: string, format: PackFormat, parts: Parts): AsyncGenerator<Buffer> {
  let start = 0;
  for (const length of parts) {
    if (!length) continue;
    const out = unpacker(format);
    const read = pipeline(fs.createReadStream(file, { start, end: start + length - 1 }), out);
    // Its error comes out of the loop as well.
    read.catch(() => {});
    for await (const chunk of out) yield chunk as Buffer;
    await read;
    start += length;
  }
}

/** Read `note`'s packed file whole; throws when a byte of it is not as it was written. */
export const readPacked = async (
  file: string,
  { format, parts }: Pick<OldNote, "format" | "parts">,
  onEntry: (item: TarItem) => TarSink | null,
): Promise<void> => {
  const size = fs.statSync(file).size;
  if (size !== parts.reduce((total, part) => total + part, 0))
    throw new Error(`${file} is not as it was written (${size} bytes)`);
  await readTar(unpacked(file, format, parts), onEntry);
};

const packedItems = async (
  file: string,
  note: Pick<OldNote, "format" | "parts">,
): Promise<Packed> => {
  const out: Packed = new Map();
  await readPacked(file, note, (item) => {
    const hash = createHash("sha256");
    return {
      write: (bytes) => void hash.update(bytes),
      end: () => void out.set(item.path, { ...item, sha: hash.digest("hex") }),
    };
  });
  return out;
};

/** Every item of the folder is in the packed file as it is now; the first that is not, or null. */
const notPacked = async (root: string, now: Scan, packed: Packed): Promise<string | null> => {
  for (const item of now.items) {
    const copy = packed.get(item.path);
    if (copy?.kind !== item.kind || copy.size !== item.size || copy.link !== item.link)
      return item.path;
    if (item.kind !== "file") continue;
    if (copy.mode !== item.mode) return item.path;
    const hash = createHash("sha256");
    for await (const bytes of fileBytes(path.join(root, item.path), item.size)) hash.update(bytes);
    if (hash.digest("hex") !== copy.sha) return item.path;
  }
  return null;
};

/** What the index says of the files. */
type Contents = Pick<
  OldNote,
  "format" | "parts" | "files" | "bytes" | "scripts" | "again" | "notes"
>;

const WRITE_SIZE = 1024 * 1024;

/**
 * Write the folder to `draft`, read it back and compare it with the folder as
 * it is then. Throws when they differ; the caller deletes the draft.
 */
export const packFolder = async (
  root: string,
  before: Scan,
  draft: string,
  format: PackFormat,
): Promise<{ contents: Contents; now: Scan }> => {
  const files = before.items.filter(({ kind }) => kind === "file");
  const scripts = files.filter(isScriptOrLog);
  const level = levelFor(sum(files));
  const handle = await fs.promises.open(draft, "wx", 0o600);
  const parts: Parts = [0, 0, 0];
  try {
    const sources = [
      tarOf(
        root,
        before.items.filter((item) => !isScriptOrLog(item)),
      ),
      tarOf(root, scripts),
      [TAR_END],
    ];
    for (const [at, source] of sources.entries()) {
      if (at === 1 && !scripts.length) continue;
      await pipeline(
        source,
        packer(format, level),
        new Writable({
          highWaterMark: WRITE_SIZE,
          write(bytes: Buffer, _encoding, done) {
            handle
              .appendFile(bytes)
              .then(() => void (parts[at] += bytes.length))
              .then(() => done(), done);
          },
        }),
      );
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  const packed = await packedItems(draft, { format, parts });
  const now = scan(root);
  const other = await notPacked(root, now, packed);
  if (other !== null)
    throw new FolderChanged(`${path.join(root, other)} changed while it was packed`);
  return {
    now,
    contents: {
      format,
      parts,
      files: files.length,
      bytes: sum(files),
      scripts: { files: scripts.length, bytes: sum(scripts) },
      again: {
        files: now.again.reduce((total, dir) => total + dir.files, 0),
        bytes: now.again.reduce((total, dir) => total + dir.bytes, 0),
        dirs: now.again.slice(0, 20).map((dir) => dir.path),
      },
      notes: headsOf(root, before.items),
    },
  };
};

/** The folder as it is now, when every file of it is in the packed file of `note`; else null. */
export const isAllIn = async (
  root: string,
  store: string,
  note: OldNote,
  now: Scan,
): Promise<boolean> =>
  (await notPacked(root, now, await packedItems(packedFile(store, note), note))) === null;

/**
 * Take the folder away, file by file: only what was compared, and only while
 * it is still that file. What came meanwhile stays, and so does its folder. Its
 * owner file goes last, so a folder that could go only in part is still known.
 */
export const removeFolder = (root: string, compared: Scan): void => {
  const isOwnerFile = (item: ScanItem) => item.path === SCRATCH_OWNER_FILE;
  const drop = (item: ScanItem) => {
    const file = path.join(root, item.path);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (
      stat.ino !== item.ino ||
      stat.mtimeMs !== item.mtimeMs ||
      (item.kind === "file" && stat.size !== item.size)
    )
      throw new FolderChanged(`${file} changed after it was packed`);
    fs.unlinkSync(file);
  };
  const rest = compared.items.filter(({ kind }) => kind !== "dir");
  for (const item of rest) if (!isOwnerFile(item)) drop(item);
  for (const { path: dir } of compared.again) removeTree(path.join(root, dir));
  for (const file of compared.empty) fs.rmSync(path.join(root, file), { force: true });
  // Sorted by path, so what is inside comes after: from the end, the inner ones first.
  for (const { path: dir } of compared.items.filter(({ kind }) => kind === "dir").toReversed())
    fs.rmdirSync(path.join(root, dir));
  for (const item of rest) if (isOwnerFile(item)) drop(item);
  fs.rmdirSync(root);
};

/** Put the packed folder into the empty directory `to`; throws when anything of it is missing or broken. */
export const unpackInto = async (store: string, note: OldNote, to: string): Promise<void> => {
  const links: TarItem[] = [];
  const dirs: TarItem[] = [];
  let files = 0;
  await readPacked(packedFile(store, note), note, (item) => {
    const target = path.join(to, item.path);
    const inner = path.relative(to, target);
    if (!inner || inner.startsWith("..") || path.isAbsolute(inner))
      throw new Error(`the archive names a place outside the folder: ${item.path}`);
    if (item.kind === "dir") {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      dirs.push(item);
      return null;
    }
    // Last, so that no file is written through one.
    if (item.kind === "link") {
      links.push(item);
      return null;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(target, "wx", 0o600);
    files += 1;
    return {
      write: (bytes) => {
        for (let at = 0; at < bytes.length;) at += fs.writeSync(fd, bytes, at);
      },
      end: () => {
        fs.closeSync(fd);
        fs.chmodSync(target, item.mode);
        // Read today: a folder that came back is not due again at once.
        fs.utimesSync(target, new Date(), item.mtimeMs / 1000);
      },
    };
  });
  if (files !== note.files) throw new Error(`${files} of ${note.files} files came back`);
  for (const { path: link, link: at } of links) fs.symlinkSync(at ?? "", path.join(to, link));
  for (const { path: dir, mode } of dirs.toReversed()) fs.chmodSync(path.join(to, dir), mode);
  syncToDisk(to);
};

/**
 * Take the scripts and logs out of a packed file, for the size limit. They are a
 * part of their own, so the rest is copied as it is, read back and compared
 * before the index names the new file; the old one goes last.
 */
export const dropScripts = async (store: string, note: OldNote, now: number): Promise<void> => {
  const old = packedFile(store, note);
  const file = `${path.basename(note.name)}.notes.tar.${note.format === "zstd" ? "zst" : "gz"}`;
  const next = packedFile(store, { name: note.name, file });
  const draft = path.join(path.dirname(next), `${DRAFT}pack-${randomUUID().slice(0, 8)}`);
  const [notes, scripts, end] = note.parts;
  const parts: Parts = [notes, 0, end];
  try {
    for (const [start, length] of [
      [0, notes],
      [notes + scripts, end],
    ])
      if (length)
        await pipeline(
          fs.createReadStream(old, { start, end: start + length - 1 }),
          fs.createWriteStream(draft, { flags: "a", mode: 0o600 }),
        );
    syncToDisk(draft);
    const before = await packedItems(old, note);
    const after = await packedItems(draft, { format: note.format, parts });
    const kept = [...before.values()].filter((item) => !isScriptOrLog(item));
    if (
      kept.length !== after.size ||
      !kept.every((item) => isDeepStrictEqual(after.get(item.path), item))
    )
      throw new Error(`${old} without its scripts is not what it was`);
    fs.renameSync(draft, next);
  } finally {
    fs.rmSync(draft, { force: true });
  }
  updateNote(store, note.name, () => ({
    file,
    parts,
    files: note.files - note.scripts.files,
    bytes: note.bytes - note.scripts.bytes,
    scripts: { files: 0, bytes: 0 },
    dropped: { at: new Date(now).toISOString(), ...note.scripts },
    notice: undefined,
  }));
  fs.rmSync(old, { force: true });
};
