// A tar archive as a stream, written and read without a program: a folder of
// old notes stays a file that `tar` opens, on a machine without Workit too.
// Files, directories and symbolic links; a name ustar has no room for, or that
// is not plain ASCII, goes into a pax header.
import fs from "node:fs";
import path from "node:path";

export type TarItem = {
  /** Relative to the folder, `/`-separated. */
  path: string;
  kind: "file" | "dir" | "link";
  size: number;
  mode: number;
  mtimeMs: number;
  /** Where a symbolic link points; never followed. */
  link?: string;
};

const BLOCK = 512;
/** Two empty blocks: the archive is whole. */
export const TAR_END = Buffer.alloc(2 * BLOCK);
const CHUNK = 256 * 1024;
const MAX_OCTAL_SIZE = 8 ** 11;
const TYPES = { file: "0", dir: "5", link: "2" } as const;

const padding = (size: number): number => (BLOCK - (size % BLOCK)) % BLOCK;

const block = (name: string, item: TarItem, type: string, size: number): Buffer => {
  const out = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, length: number) =>
    out.write(
      `${Math.floor(value)
        .toString(8)
        .padStart(length - 1, "0")}\0`,
      at,
      "latin1",
    );
  out.write(name, 0, 100, "latin1");
  octal(item.mode & 0o7777, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size < MAX_OCTAL_SIZE ? size : 0, 124, 12);
  octal(Math.max(0, item.mtimeMs / 1000), 136, 12);
  out.write("        ", 148, "latin1");
  out.write(type, 156, "latin1");
  if (type === TYPES.link) out.write(item.link ?? "", 157, 100, "latin1");
  out.write("ustar\x0000", 257, "latin1");
  const sum = out.reduce((total, byte) => total + byte, 0);
  out.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return out;
};

const isPlain = (text: string): boolean => /^[\x20-\x7e]{1,100}$/u.test(text);

/** One pax record: its own length, the digits of that length included. */
const record = (key: string, value: string): string => {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let length = rest + String(rest).length;
  if (String(length).length !== String(rest).length) length = rest + String(length).length;
  return `${length} ${key}=${value}\n`;
};

const headersOf = (item: TarItem): Buffer[] => {
  const name = item.kind === "dir" ? `${item.path}/` : item.path;
  const long = [
    ...(isPlain(name) ? [] : [record("path", name)]),
    ...(item.link === undefined || isPlain(item.link) ? [] : [record("linkpath", item.link)]),
    ...(item.size < MAX_OCTAL_SIZE ? [] : [record("size", String(item.size))]),
  ].join("");
  const own = block(name.replace(/[^\x20-\x7e]/gu, "_"), item, TYPES[item.kind], item.size);
  if (!long) return [own];
  const text = Buffer.from(long);
  return [
    block("pax", { ...item, mode: 0o600 }, "x", text.length),
    text,
    Buffer.alloc(padding(text.length)),
    own,
  ];
};

/** What a caller says when the folder is not as it was listed. */
export class FolderChanged extends Error {}

/**
 * The archive of `items` of the folder `root`, without TAR_END, in large pieces:
 * a folder may have 100,000 small files. A file must be as long as its item
 * says, or FolderChanged: one that grows or shrinks is in use.
 */
export async function* tarOf(root: string, items: readonly TarItem[]): AsyncGenerator<Buffer> {
  // Filled in turn: a new one for each piece piles up faster than it is collected. Each is above
  // what a stream holds, so it waits for one before it asks for the next.
  const pieces = Array.from({ length: 4 }, () => Buffer.allocUnsafe(CHUNK));
  let piece = pieces[0];
  let used = 0;
  const full = (): Buffer | null => {
    if (used < CHUNK) return null;
    const out = piece;
    piece = pieces[(pieces.indexOf(piece) + 1) % pieces.length];
    used = 0;
    return out;
  };
  for (const item of items) {
    for (const head of headersOf(item))
      for (let at = 0; at < head.length;) {
        const length = head.copy(piece, used, at);
        at += length;
        used += length;
        const out = full();
        if (out) yield out;
      }
    if (item.kind !== "file") continue;
    const file = path.join(root, item.path);
    // A link put in its place meanwhile is not followed (Windows has no such flag).
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      for (let left = item.size; left > 0;) {
        const length = fs.readSync(fd, piece, used, Math.min(left, CHUNK - used), null);
        if (!length) throw new FolderChanged(`${file} changed while it was read`);
        left -= length;
        used += length;
        const out = full();
        if (out) yield out;
      }
      if (fs.fstatSync(fd).size !== item.size)
        throw new FolderChanged(`${file} changed while it was read`);
    } finally {
      fs.closeSync(fd);
    }
    for (let left = padding(item.size); left > 0;) {
      const length = Math.min(left, CHUNK - used);
      piece.fill(0, used, used + length);
      left -= length;
      used += length;
      const out = full();
      if (out) yield out;
    }
  }
  if (used) yield piece.subarray(0, used);
}

/** Takes the bytes of one entry; `end` once all of them came. */
export type TarSink = {
  write: (bytes: Buffer) => void | Promise<void>;
  end: () => void | Promise<void>;
};

const field = (head: Buffer, at: number, length: number): string =>
  head.toString("latin1", at, at + length).replace(/\0.*$/su, "");

const paxOf = (text: Buffer): Map<string, string> => {
  const out = new Map<string, string>();
  for (let at = 0; at < text.length;) {
    const space = text.indexOf(0x20, at);
    const length = Number(text.toString("latin1", at, space));
    if (space < 0 || !Number.isSafeInteger(length) || length <= space - at)
      throw new Error("the archive has a broken header");
    const [key, ...value] = text.toString("utf8", space + 1, at + length - 1).split("=");
    out.set(key, value.join("="));
    at += length;
  }
  return out;
};

/** Read an archive to its end; throws on a broken header, and when it stops before TAR_END. */
export async function readTar(
  chunks: AsyncIterable<Uint8Array>,
  onEntry: (item: TarItem) => TarSink | null,
): Promise<void> {
  let held = Buffer.alloc(0);
  let pax = new Map<string, string>();
  let isPax = false;
  let open: { sink: TarSink | null; left: number; pad: number } | null = null;
  let isWhole = false;
  const paxText: Buffer[] = [];

  const closeOpen = async () => {
    await open?.sink?.end();
    if (isPax) pax = paxOf(Buffer.concat(paxText.splice(0)));
    isPax = false;
    open = null;
  };
  const start = (head: Buffer) => {
    const sum = head.reduce((all, byte, at) => all + (at >= 148 && at < 156 ? 32 : byte), 0);
    if (sum !== Number.parseInt(field(head, 148, 8), 8))
      throw new Error("the archive has a broken header");
    const type = field(head, 156, 1);
    const size = Number(pax.get("size") ?? Number.parseInt(field(head, 124, 12), 8));
    if (type === "x") {
      isPax = true;
      const sink = { write: (bytes: Buffer) => void paxText.push(Buffer.from(bytes)), end() {} };
      return { sink, left: size, pad: padding(size) };
    }
    const kind = (Object.keys(TYPES) as TarItem["kind"][]).find((name) => TYPES[name] === type);
    if (!kind) throw new Error(`the archive has an entry of an unknown kind (${type})`);
    const item: TarItem = {
      path: (pax.get("path") ?? field(head, 0, 100)).replace(/\/$/u, ""),
      kind,
      size,
      mode: Number.parseInt(field(head, 100, 8), 8),
      mtimeMs: Number.parseInt(field(head, 136, 12), 8) * 1000,
      ...(kind === "link" ? { link: pax.get("linkpath") ?? field(head, 157, 100) } : {}),
    };
    pax = new Map();
    return { sink: onEntry(item), left: size, pad: padding(size) };
  };

  for await (const chunk of chunks) {
    held = held.length ? Buffer.concat([held, chunk]) : Buffer.from(chunk);
    while (!isWhole) {
      if (open) {
        const part = held.subarray(0, open.left);
        if (part.length) await open.sink?.write(part);
        open.left -= part.length;
        held = held.subarray(part.length);
        if (open.left || held.length < open.pad) break;
        held = held.subarray(open.pad);
        await closeOpen();
      }
      if (held.length < BLOCK) break;
      const head = held.subarray(0, BLOCK);
      held = held.subarray(BLOCK);
      if (head.every((byte) => byte === 0)) isWhole = true;
      else open = start(head);
    }
  }
  if (!isWhole) throw new Error("the archive stops before its end");
}
