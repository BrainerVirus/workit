// Packing one scratch folder and taking it away (#1545). One rule: nothing is
// removed that was not compared, byte by byte, with the packed file. So all of
// a folder is packed, also what a tool could make again; the packed file is
// written as a draft, read back and compared before it gets its name. Then each
// file goes by itself, if it is still the one that was compared, and a directory
// only when it is empty. A kill at any point leaves the folder, or the packed
// file, or both. Links are kept as links and never followed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { packer, packRuntime, unpacker, type PackFormat } from "../store/pack";
import { FolderChanged, readTar, TAR_END, tarOf, type TarItem, type TarSink } from "../store/tar";
import { redactText } from "../forge/redact";
import { nameNew, syncToDisk, textOf } from "./claim";
import {
  draftName,
  packedFile,
  packedName,
  updateNote,
  type GoneGit,
  type NoteHead,
  type OldNote,
  type ToolFolders,
} from "./old-notes-store";
import { SCRATCH_OWNER_FILE } from "./scratch-names";
import { userHome } from "./workit-paths.mjs";

/** Level 19 halves what gzip makes of notes, at 3 MB a second; above this size a tenth of the time is worth 3%. */
const SMALLEST_UP_TO = 512 * 1024 ** 2;
const levelFor = (bytes: number): number => (bytes <= SMALLEST_UP_TO ? 19 : 6);

/** What a size limit may take before its time. Everything that is not here counts as a note. */
const SCRIPT_OR_LOG =
  /\.(?:log|out|err|trace|jsonl|ndjson|sh|bash|zsh|fish|ps1|psm1|bat|cmd|[cm]?[jt]s|[jt]sx|py|rb|pl|lua|rs|go|java|kt|c|h|cc|cpp|hpp|cs|php|sql|css|scss|map|lock)$/iu;
const NOTE_TEXT = /\.(?:md|markdown|txt|rst|adoc|org)$/iu;

/** Folders that a tool fills, by name: the index counts them in one line each. It only shows. */
const TOOL_FOLDER = /^(?:.*?\/)??(?:node_modules|\.?venv|__pycache__|\.cache)(?=\/)/u;
export const toolFolderOf = (file: string): string | null => TOOL_FOLDER.exec(file)?.[0] ?? null;

type ScanItem = TarItem & { ino: number };
export type Scan = {
  items: ScanItem[];
  /** What git named elsewhere and is gone for good. */
  gone: GoneGit["first"];
};

const own = typeof process.getuid === "function" ? process.getuid() : null;

class Unfit extends Error {}

/** Where `target`, which nothing has, would lie, its links followed; null when it is there. Throws when that cannot be told. */
const missingPlace = (target: string): string | null => {
  const split = (at: string) => at.split(path.sep).filter(Boolean);
  let { root: at } = path.parse(path.resolve(target));
  let parts = split(path.relative(at, path.resolve(target)));
  for (let links = 0; parts.length;) {
    const next = path.join(at, parts[0]);
    const stat = fs.lstatSync(next, { throwIfNoEntry: false });
    if (!stat) return path.join(fs.realpathSync.native(at), ...parts);
    parts = parts.slice(1);
    if (!stat.isSymbolicLink()) {
      at = next;
      continue;
    }
    links += 1;
    if (links > 40) throw new Error(`too many links on the way to ${target}`);
    const to = path.resolve(at, fs.readlinkSync(next));
    at = path.parse(to).root;
    parts = [...split(path.relative(at, to)), ...parts];
  }
  return null;
};

const isIn = (dir: string, target: string): boolean => {
  const rel = path.relative(dir, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** Whether what is missing at `place` is gone for good: elsewhere a disk may only not be connected now. */
const isNearby = (place: string): boolean =>
  [
    userHome(process.env),
    os.tmpdir(),
    ...(process.platform === "win32" ? [] : ["/tmp", "/var/tmp"]),
  ].some((dir) => {
    if (!fs.existsSync(dir)) return false;
    const real = fs.realpathSync.native(dir);
    return real !== path.parse(real).root && isIn(real, place);
  });

/** What the `.git` at `at` names of git elsewhere: the repository that it belongs to, or the worktrees of its own. */
const gitElsewhere = (at: string): string[] => {
  if (!fs.lstatSync(at).isDirectory()) {
    const given = /^gitdir:\s*(.+)$/mu.exec(textOf(at) ?? "")?.[1]?.trim();
    return given ? [path.resolve(path.dirname(at), given)] : [];
  }
  const trees = path.join(at, "worktrees");
  return (fs.existsSync(trees) ? fs.readdirSync(trees) : []).flatMap((name) => {
    const given = textOf(path.join(trees, name, "gitdir"))?.trim();
    return given ? [path.dirname(path.resolve(trees, name, given))] : [];
  });
};

/** A folder that git works with from elsewhere loses commits, or breaks them there, when it goes. What is gone for good ties nothing: `gone` gets it. */
const refuseTied = (root: string, at: string, gone: GoneGit["first"]): void => {
  for (const target of gitElsewhere(at)) {
    const place = missingPlace(target);
    if (isIn(fs.realpathSync.native(root), place ?? fs.realpathSync.native(target))) continue;
    const dir = path.basename(at) === ".git" ? path.dirname(at) : at;
    if (place === null)
      throw new Unfit(
        `${dir} ${fs.lstatSync(at).isDirectory() ? "has a git worktree at" : "is a git worktree tied to"} ${target}, outside this folder; remove it with git worktree remove first`,
      );
    if (!isNearby(place))
      throw new Unfit(
        `git in ${dir} points to ${target}, which is not there now; it may be on a disk that is not connected`,
      );
    gone.push({ path: path.relative(root, at).replaceAll(path.sep, "/"), target });
  }
};

/** What `refuseTied` has to look at for `name` in `dir`: a worktree's `.git` file, or a repository, also a bare one, that has worktrees. */
const gitAt = (dir: string, name: string, isDir: boolean): string | null =>
  isDir ? (name === "worktrees" ? dir : null) : name === ".git" ? path.join(dir, name) : null;

/** Everything in `root`; an Unfit error says why it must stay as it is. */
const scan = (root: string): Scan => {
  const out: Scan = { items: [], gone: [] };
  const pending = [""];
  while (pending.length) {
    const dir = pending.pop() as string;
    for (const name of fs.readdirSync(path.join(root, dir))) {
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
      const tied = gitAt(path.join(root, dir), name, stat.isDirectory());
      if (tied) refuseTied(root, tied, out.gone);
      if (stat.isSymbolicLink()) {
        const link = fs.readlinkSync(full, { encoding: "buffer" });
        const text = link.toString("utf8");
        if (!link.equals(Buffer.from(text, "utf8")))
          throw new Unfit(`cannot read where the link ${full} points`);
        out.items.push({ ...item, kind: "link", link: text });
      } else if (stat.isFile()) out.items.push({ ...item, kind: "file", size: stat.size });
      else if (stat.isDirectory()) {
        out.items.push({ ...item, kind: "dir" });
        pending.push(rel);
      } else throw new Unfit(`${full} is a socket, a pipe or a device, which cannot be packed`);
    }
  }
  out.items.sort((a, b) => (a.path < b.path ? -1 : 1));
  return out;
};

const MANY_ITEMS = 20_000;
/** Each step leaves a name and a stat for every file behind: with 150,000 files that is 80 MB until Bun collects it. */
export const freeMemory = ({ items }: Scan): void => {
  const { Bun: bun } = globalThis as { Bun?: { gc: (isNow: boolean) => void } };
  if (items.length > MANY_ITEMS) bun?.gc(true);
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
const HEAD_BYTES = 16 * 1024;

/** The first lines of each note, those nearest to the top first; an empty file is none. */
const headsOf = (root: string, items: readonly ScanItem[]): NoteHead[] =>
  items
    .filter(
      ({ kind, path: file, size }) =>
        kind === "file" && size > 0 && NOTE_TEXT.test(file) && !toolFolderOf(file),
    )
    .map((item) => ({ item, depth: item.path.split("/").length }))
    .toSorted((a, b) => a.depth - b.depth || b.item.mtimeMs - a.item.mtimeMs)
    .slice(0, NOTES_SHOWN)
    .map(({ item }) => {
      const fd = fs.openSync(path.join(root, item.path), "r");
      try {
        const bytes = Buffer.alloc(HEAD_BYTES);
        const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
        const text = bytes.toString("utf8", 0, length);
        // A secret that the end of this piece cuts looks like none.
        const whole = length < item.size ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
        return {
          path: item.path,
          lines: redactText(whole)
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
  if (format === "zstd" && !packRuntime.hasZstd())
    throw new Error("this runtime has no zstd: use Node 24, or open the file with tar -xf");
  const size = fs.statSync(file).size;
  if (size !== parts.reduce((total, part) => total + part, 0))
    throw new Error(`${file} is not as it was written (${size} bytes)`);
  await readTar(unpacked(file, format, parts), onEntry);
};

const COMPARED_AT_ONCE = 256 * 1024;

/** Still the file that was looked at. */
const isStill = (item: ScanItem, stat: fs.Stats): boolean =>
  stat.ino === item.ino &&
  stat.mtimeMs === item.mtimeMs &&
  (item.kind !== "file" || stat.size === item.size);

/** As the packed file has them: its first part, then scripts and logs, each by path. */
const inOrder = (items: readonly ScanItem[]): ScanItem[] => [
  ...items.filter((item) => !isScriptOrLog(item)),
  ...items.filter(isScriptOrLog),
];

/**
 * Compare `items` of the folder with the packed file, each file byte by byte as
 * it is now. The first that is not in it just so, or null.
 */
const notPacked = async (
  root: string,
  items: readonly ScanItem[],
  file: string,
  note: Pick<OldNote, "format" | "parts">,
): Promise<string | null> => {
  const order = inOrder(items);
  /** Both are in the same order, so one place in it says what is still to come. */
  let next = 0;
  const now = Buffer.allocUnsafe(COMPARED_AT_ONCE);
  let fd: number | null = null;
  let isSame = false;
  const close = () => {
    if (fd !== null) fs.closeSync(fd);
    fd = null;
  };
  // One for all of them: a folder may have 100,000 files. Whether a file is still the one that
  // was looked at is asked when it is deleted.
  const sink: TarSink = {
    write: (bytes) => {
      for (let at = 0; isSame && at < bytes.length;) {
        const size = Math.min(now.length, bytes.length - at);
        const length = fs.readSync(fd as number, now, 0, size, null);
        isSame = length > 0 && now.compare(bytes, at, at + length, 0, length) === 0;
        at += length;
      }
    },
    end: () => {
      isSame &&= fs.readSync(fd as number, now, 0, 1, null) === 0;
      close();
      if (isSame) next += 1;
    },
  };
  try {
    await readPacked(file, note, (copy) => {
      const item = order.at(next);
      if (
        copy.path !== item?.path ||
        copy.kind !== item.kind ||
        copy.size !== item.size ||
        copy.link !== item.link
      )
        return null;
      const at = path.join(root, item.path);
      if (item.kind !== "file") {
        const stat = fs.lstatSync(at, { throwIfNoEntry: false });
        // What came into a directory is found by itself (`hasMore`).
        if (stat && (item.kind === "dir" || isStill(item, stat))) next += 1;
        return null;
      }
      if (copy.mode !== item.mode) return null;
      try {
        // A link put in its place meanwhile is not followed (Windows has no such flag).
        fd = fs.openSync(at, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      } catch {
        return null;
      }
      isSame = true;
      return sink;
    });
  } finally {
    close();
  }
  return order.at(next)?.path ?? null;
};

/** Whether something is in the folder that is not among `items`, each of which is there. */
const hasMore = (root: string, items: readonly ScanItem[]): boolean => {
  let count = fs.readdirSync(root).length;
  for (const { kind, path: dir } of items)
    if (kind === "dir") count += fs.readdirSync(path.join(root, dir)).length;
  return count !== items.length;
};

/** What the index says of the files. */
type Contents = Pick<
  OldNote,
  "format" | "parts" | "files" | "bytes" | "scripts" | "tools" | "goneGit" | "notes"
>;

const TOOLS_KEPT = 20;
const toolFolders = (items: readonly ScanItem[]): ToolFolders | null => {
  const all: ToolFolders["first"] = [];
  // Sorted by path, so the files of a folder come one after the other.
  for (const { kind, path: file, size } of items) {
    let one = all.at(-1);
    if (kind === "dir") continue;
    if (!one || !file.startsWith(`${one.path}/`)) {
      const folder = toolFolderOf(file);
      if (folder === null) continue;
      one = { path: folder, files: 0, bytes: 0 };
      all.push(one);
    }
    one.files += 1;
    one.bytes += size;
  }
  const first = all.toSorted((a, b) => b.bytes - a.bytes).slice(0, TOOLS_KEPT);
  return all.length ? { count: all.length, first } : null;
};

const GONE_SHOWN = 20;
const WRITE_SIZE = 1024 * 1024;

/**
 * Write the folder to `draft`, read it back and compare it with the folder as
 * it is then. Throws when they differ; the caller deletes the draft.
 */
export const packFolder = async (
  root: string,
  { items, gone }: Scan,
  draft: string,
  format: PackFormat,
): Promise<Contents> => {
  const files = items.filter(({ kind }) => kind === "file");
  const scripts = files.filter(isScriptOrLog);
  const level = levelFor(sum(files));
  const handle = await fs.promises.open(draft, "wx", 0o600);
  const parts: Parts = [0, 0, 0];
  try {
    const sources = [
      tarOf(
        root,
        items.filter((item) => !isScriptOrLog(item)),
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
  freeMemory({ items, gone });
  const other = await notPacked(root, items, draft, { format, parts });
  if (other !== null || hasMore(root, items))
    throw new FolderChanged(`${path.join(root, other ?? "")} changed while it was packed`);
  const tools = toolFolders(items);
  return {
    format,
    parts,
    files: files.length,
    bytes: sum(files),
    scripts: { files: scripts.length, bytes: sum(scripts) },
    ...(tools ? { tools } : {}),
    ...(gone.length ? { goneGit: { count: gone.length, first: gone.slice(0, GONE_SHOWN) } } : {}),
    notes: headsOf(root, items),
  };
};

/** Whether every file of the folder is in the packed file of `note` already. */
export const isAllIn = async (
  root: string,
  store: string,
  note: OldNote,
  { items }: Scan,
): Promise<boolean> => (await notPacked(root, items, packedFile(store, note), note)) === null;

/**
 * Take the folder away: each file that was compared, while it is still that
 * file, then the directories, which go only when they are empty. What came
 * meanwhile stays, and so does its folder. Its owner file goes last, so a folder
 * that could go only in part is still known. Gives the bytes that came free: a
 * file that has another name elsewhere (a package manager's cache) frees none.
 */
export const removeFolder = (root: string, { items }: Scan): number => {
  let freed = 0;
  const drop = (item: ScanItem) => {
    const file = path.join(root, item.path);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!isStill(item, stat)) throw new FolderChanged(`${file} changed after it was packed`);
    fs.unlinkSync(file);
    if (stat.nlink === 1) freed += stat.size;
  };
  const isOwnerFile = (item: ScanItem) => item.path === SCRATCH_OWNER_FILE;
  for (const item of items) if (item.kind !== "dir" && !isOwnerFile(item)) drop(item);
  // Sorted by path, so what is inside comes after: from the end, the inner ones first.
  for (const { kind, path: dir } of items.toReversed())
    if (kind === "dir") fs.rmdirSync(path.join(root, dir));
  for (const item of items.filter(isOwnerFile)) drop(item);
  fs.rmdirSync(root);
  return freed;
};

/** Put the packed folder into the empty directory `to`; throws when anything of it is missing or broken. */
export const unpackInto = async (store: string, note: OldNote, to: string): Promise<void> => {
  const links: TarItem[] = [];
  const dirs: TarItem[] = [];
  let files = 0;
  await readPacked(packedFile(store, note), note, (item) => {
    const target = path.join(to, item.path);
    const inner = path.relative(to, target);
    if (!inner || inner === ".." || inner.startsWith(`..${path.sep}`) || path.isAbsolute(inner))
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

/** Whether `length` bytes of two files are the same, from `start` and from `at` on. */
const isSameBytes = (
  [one, start]: [string, number],
  [other, at]: [string, number],
  length: number,
): boolean => {
  const [a, b] = [fs.openSync(one, "r"), fs.openSync(other, "r")];
  try {
    const [left, right] = [0, 0].map(() => Buffer.allocUnsafe(COMPARED_AT_ONCE));
    for (let done = 0; done < length;) {
      const size = Math.min(COMPARED_AT_ONCE, length - done);
      const count = fs.readSync(a, left, 0, size, start + done);
      if (!count || fs.readSync(b, right, 0, count, at + done) !== count) return false;
      if (left.compare(right, 0, count, 0, count)) return false;
      done += count;
    }
    return true;
  } finally {
    fs.closeSync(a);
    fs.closeSync(b);
  }
};

/**
 * Take the scripts and logs out of a packed file, for the size limit. They are a
 * part of their own, so the rest is copied as it is, read back and compared
 * before the index names the new file; the old one goes last. False when
 * `isUnused` says at the end that it may not: somebody used it meanwhile.
 */
export const dropScripts = async (
  store: string,
  note: OldNote,
  now: number,
  isUnused: () => boolean = () => true,
): Promise<boolean> => {
  const old = packedFile(store, note);
  const file = packedName(note.name, note.format, true);
  const next = packedFile(store, { name: note.name, file });
  const draft = path.join(path.dirname(next), draftName("pack"));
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
    // All of the old one can be read, the rest of it is in the new one, and only scripts are not.
    await readPacked(old, note, () => null);
    let files = 0;
    await readPacked(draft, { format: note.format, parts }, (item) => {
      if (item.kind === "file") files += isScriptOrLog(item) ? Number.NaN : 1;
      return null;
    });
    if (
      files !== note.files - note.scripts.files ||
      !isSameBytes([old, 0], [draft, 0], notes) ||
      !isSameBytes([old, notes + scripts], [draft, notes], end)
    )
      throw new Error(`${old} without its scripts is not what it was`);
    if (!isUnused()) return false;
    try {
      nameNew(draft, next);
    } catch (error) {
      // Of a run that was killed right here: the same bytes, or it is not ours.
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        fs.statSync(next).size !== notes + end ||
        !isSameBytes([next, 0], [draft, 0], notes + end)
      )
        throw error;
    }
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
  return true;
};
