// Packing one scratch folder and taking it away (#1545). Nothing may be lost:
// the packed file is written as a draft and read back, and the folder is looked
// at again; only when every file in it is in the packed one, byte for byte,
// does the packed file get its name. Then each file goes by itself, if it is
// still the one that was compared. A kill at any point leaves the folder, or
// the packed file, or both. Links are kept as links and never followed.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { gitRun } from "../fanout";
import { packer, packRuntime, unpacker, type PackFormat } from "../store/pack";
import {
  fileBytes,
  FolderChanged,
  readTar,
  TAR_END,
  tarOf,
  type TarItem,
  type TarSink,
} from "../store/tar";
import { redactText } from "../forge/redact";
import { nameNew, syncToDisk, textOf } from "./claim";
import {
  draftName,
  packedFile,
  packedName,
  updateNote,
  type GoneGit,
  type LeftOut,
  type NoteHead,
  type OldNote,
} from "./old-notes-store";
import { removeTree } from "./remove-tree";
import { SCRATCH_MARK, SCRATCH_OWNER_FILE } from "./scratch-names";
import { userHome } from "./workit-paths.mjs";

/** Level 19 halves what gzip makes of notes, at 3 MB a second; above this size a tenth of the time is worth 3%. */
const SMALLEST_UP_TO = 512 * 1024 ** 2;
const levelFor = (bytes: number): number => (bytes <= SMALLEST_UP_TO ? 19 : 6);

/** The first line of a CACHEDIR.TAG (bford.info/cachedir): a tool can make the folder again. Cargo writes one. */
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";
/** What npm, pnpm, yarn 1 and yarn 2 and later leave in each `node_modules` that they fill. Bun leaves nothing (`bunPackages`). */
const INSTALLED = [".package-lock.json", ".modules.yaml", ".yarn-integrity", ".yarn-state.yml"];

/**
 * Whether a tool made the folder, by the mark that the tool itself left in it.
 * Never by its name: `build`, `dist` or `.cache` may be somebody's.
 */
const isProven = (dir: string, name: string): boolean => {
  const has = (file: string) =>
    fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isFile() === true;
  return (
    (name === "node_modules" && INSTALLED.some(has)) ||
    (has("CACHEDIR.TAG") && textOf(path.join(dir, "CACHEDIR.TAG"))?.startsWith(CACHE_TAG)) ||
    (has("pyvenv.cfg") && /^home\s*=/mu.test(textOf(path.join(dir, "pyvenv.cfg")) ?? "")) ||
    isTestHome(dir, name)
  );
};

/** What a test run of Workit makes for all its temp files (test/shared/run-temp.ts), with its owner in it. */
const isTestHome = (dir: string, name: string): boolean =>
  /^wkt-\w{6}$/u.test(name) && /^\d+\.\d+$/u.test(textOf(path.join(dir, ".owner")) ?? "");

/** The packages in a `node_modules` without a mark that the `bun.lock` of its project names with that version. */
const bunPackages = (root: string, modules: string): string[] => {
  let at = modules;
  let lock: string | null = null;
  while (lock === null && at !== root) {
    at = path.dirname(at);
    lock = textOf(path.join(at, "bun.lock"));
  }
  if (lock === null) return [];
  const names = fs.readdirSync(modules, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    return entry.name.startsWith("@")
      ? fs
          .readdirSync(path.join(modules, entry.name), { withFileTypes: true })
          .flatMap((one) => (one.isDirectory() ? [`${entry.name}/${one.name}`] : []))
      : [entry.name];
  });
  return names.filter((name) => {
    try {
      const own = JSON.parse(textOf(path.join(modules, name, "package.json")) ?? "") as Record<
        string,
        unknown
      >;
      return lock.includes(`["${String(own.name)}@${String(own.version)}"`);
    } catch {
      return false;
    }
  });
};

/** What a size limit may take before its time. Everything that is not here counts as a note. */
const SCRIPT_OR_LOG =
  /\.(?:log|out|err|trace|jsonl|ndjson|sh|bash|zsh|fish|ps1|psm1|bat|cmd|[cm]?[jt]s|[jt]sx|py|rb|pl|lua|rs|go|java|kt|c|h|cc|cpp|hpp|cs|php|sql|css|scss|map|lock)$/iu;
const NOTE_TEXT = /\.(?:md|markdown|txt|rst|adoc|org)$/iu;

export type ScanItem = TarItem & { ino: number };
export type Scan = {
  items: ScanItem[];
  /** Folders that a tool made, as their own mark proves; `in`: the `node_modules` of a package that does by itself. */
  again: { path: string; files: number; bytes: number; in?: string }[];
  /** Sockets, pipes and the trash's own mark: they hold nothing. */
  empty: string[];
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

/** What a person or an agent puts down beside the files of a tool. */
const BY_HAND =
  /\.(?:md|markdown|txt|rst|adoc|org|pdf|png|jpe?g|gif|webp|avif|heic|bmp|tiff?|svg|patch|diff|db3?|sqlite3?)$/iu;

/**
 * Size of `dir`; null when it is somebody's, whatever mark it has: it holds a
 * repository, an `.env` or another user's file, or a note, a picture, a patch
 * or a database lies directly in it.
 */
const sizeOfAgain = (
  root: string,
  dir: string,
  gone: GoneGit["first"],
  /** What a package or a test brought along is theirs. */
  { env = false, git = false, byHand = false },
): { files: number; bytes: number } | null => {
  let [files, bytes] = [0, 0];
  const pending = [dir];
  while (pending.length) {
    const at = pending.pop() as string;
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name);
      if (!git && entry.name === ".git") return null;
      if (!byHand && at === dir && !entry.isDirectory() && BY_HAND.test(entry.name)) return null;
      const tied = gitAt(at, entry.name, entry.isDirectory());
      if (tied) {
        if (!git && gitElsewhere(tied).length) return null;
        refuseTied(root, tied, gone);
      }
      if (!env && /^\.env(?:\.|$)/u.test(entry.name)) return null;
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

/** Whether git has files of `name` in `parent`; what it cannot say is yes. */
const isTracked = (parent: string, name: string): boolean => {
  for (let at = parent; !fs.existsSync(path.join(at, ".git")); at = path.dirname(at))
    if (path.dirname(at) === at) return false;
  const listed = gitRun(parent, ["-c", "core.fsmonitor=false", "ls-files", "-z", "--", name]);
  return !listed.ok || listed.stdout !== "";
};

/** Everything in `root`; an Unfit error says why it must stay as it is. */
const scan = (root: string): Scan => {
  const out: Scan = { items: [], again: [], empty: [], gone: [] };
  const proven = new Set<string>();
  const pending = [""];
  while (pending.length) {
    const dir = pending.pop() as string;
    for (const { name } of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${name}` : name;
      const full = path.join(root, rel);
      if (proven.has(rel)) continue;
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
      } else if (rel === SCRATCH_MARK) out.empty.push(rel);
      else if (stat.isFile()) out.items.push({ ...item, kind: "file", size: stat.size });
      else if (stat.isSocket() || stat.isFIFO()) out.empty.push(rel);
      else if (!stat.isDirectory()) throw new Unfit(`${full} is a device`);
      else {
        const isDeps = name === "node_modules";
        const isInGit = () => isTracked(path.join(root, dir), name);
        const allow = { env: isDeps, git: isTestHome(full, name) };
        const size =
          isProven(full, name) && !isInGit() ? sizeOfAgain(root, full, out.gone, allow) : null;
        if (size) {
          out.again.push({ path: rel, ...size });
          continue;
        }
        out.items.push({ ...item, kind: "dir" });
        pending.push(rel);
        if (!isDeps || isInGit()) continue;
        for (const one of bunPackages(root, full)) {
          const found = sizeOfAgain(root, path.join(full, one), out.gone, {
            env: true,
            byHand: true,
          });
          if (!found) continue;
          proven.add(`${rel}/${one}`);
          out.again.push({ path: `${rel}/${one}`, ...found, in: rel });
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
const HEAD_BYTES = 16 * 1024;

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
  if (format === "zstd" && !packRuntime.hasZstd())
    throw new Error("this runtime has no zstd: use Node 24, or open the file with tar -xf");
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
  "format" | "parts" | "files" | "bytes" | "scripts" | "leftOut" | "goneGit" | "notes"
>;

/** What was left out, each `node_modules` of Bun as one. */
export const leftOutOf = ({ again }: Scan): LeftOut[] => {
  const out: LeftOut[] = [];
  const modules = new Map<string, LeftOut>();
  for (const { path: dir, files, bytes, in: parent } of again) {
    if (parent === undefined) {
      out.push({ path: dir, files, bytes });
      continue;
    }
    const all = modules.get(parent) ?? { path: parent, files: 0, bytes: 0, packages: 0 };
    if (!modules.has(parent)) out.push(all);
    modules.set(parent, all);
    all.files += files;
    all.bytes += bytes;
    all.packages = (all.packages ?? 0) + 1;
  }
  return out.toSorted((a, b) => b.bytes - a.bytes);
};

const GONE_SHOWN = 20;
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
      leftOut: leftOutOf(now),
      ...(now.gone.length
        ? { goneGit: { count: now.gone.length, first: now.gone.slice(0, GONE_SHOWN) } }
        : {}),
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
  for (const file of compared.empty) {
    const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
    // A note may have taken the place of a socket.
    if (stat && (file === SCRATCH_MARK || !stat.isFile())) fs.unlinkSync(path.join(root, file));
  }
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

/**
 * Take the scripts and logs out of a packed file, for the size limit. They are a
 * part of their own, so the rest is copied as it is, read back and compared
 * before the index names the new file; the old one goes last. False when
 * `isStill` says at the end that it may not: somebody used it meanwhile.
 */
export const dropScripts = async (
  store: string,
  note: OldNote,
  now: number,
  isStill: () => boolean = () => true,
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
    const before = await packedItems(old, note);
    const after = await packedItems(draft, { format: note.format, parts });
    const kept = [...before.values()].filter((item) => !isScriptOrLog(item));
    if (
      kept.length !== after.size ||
      !kept.every((item) => isDeepStrictEqual(after.get(item.path), item))
    )
      throw new Error(`${old} without its scripts is not what it was`);
    if (!isStill()) return false;
    try {
      nameNew(draft, next);
    } catch (error) {
      // Of a run that was killed right here: the same bytes, or it is not ours.
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        !fs.readFileSync(next).equals(fs.readFileSync(draft))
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
