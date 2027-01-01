// What is kept for a long time, small. The words of sessions, in a SQLite table (docs/specs/session-words.md):
// one row for each owner and month, its texts as one zstd body. Each change of a row is one write of
// the caller's transaction, so a kill leaves the old body or the new one. And whole folders as streams
// (core/old-notes-pack.ts). Knows nothing of what is kept.
import type { Transform } from "node:stream";
// The namespace: a name that a runtime lacks is undefined here, and stops the load as a named import.
import * as zlib from "node:zlib";
import type { SqlDb } from "./threads/sqlite";

/** `gzip` where the runtime has no zstd. */
export type PackFormat = "zstd" | "gzip";

export const packRuntime = {
  hasZstd: (): boolean => typeof zlib.createZstdCompress === "function",
};

/** As small as possible; the checksum finds a byte that changed on the disk (gzip always has one). */
export const packer = (format: PackFormat, level: number): Transform =>
  format === "zstd"
    ? zlib.createZstdCompress({
        params: {
          [zlib.constants.ZSTD_c_compressionLevel]: level,
          [zlib.constants.ZSTD_c_checksumFlag]: 1,
        },
      })
    : zlib.createGzip({ level: 9 });

export const unpacker = (format: PackFormat): Transform =>
  format === "zstd" ? zlib.createZstdDecompress() : zlib.createGunzip();

export type Piece = { at: number; kind: string; text: string };

export const PACK_TABLE = `CREATE TABLE packs (
     owner INTEGER NOT NULL,
     month INTEGER NOT NULL,
     last_ms INTEGER NOT NULL,
     body BLOB NOT NULL,
     PRIMARY KEY (owner, month)
   ) STRICT;`;

/** Measured on 35 MB of real texts: 3% larger than level 19, in a sixth of its time. */
const LEVEL = 6;

const monthOf = (at: number): number => {
  const day = new Date(at);
  return day.getUTCFullYear() * 12 + day.getUTCMonth();
};

const pack = (pieces: readonly Piece[]): Uint8Array =>
  zlib.zstdCompressSync(
    Buffer.from(JSON.stringify(pieces.map(({ at, kind, text }) => [at, kind, text]))),
    { params: { [zlib.constants.ZSTD_c_compressionLevel]: LEVEL } },
  );

export const unpack = (body: unknown): Piece[] =>
  (
    JSON.parse(zlib.zstdDecompressSync(body as Uint8Array).toString("utf8")) as [
      number,
      string,
      string,
    ][]
  ).map(([at, kind, text]) => ({ at, kind, text }));

/** Adds what is not there yet, so the same text read twice is kept once. Runs in the caller's transaction. */
export const addPieces = (db: SqlDb, owner: number, pieces: readonly Piece[]): void => {
  for (const month of new Set(pieces.map(({ at }) => monthOf(at)))) {
    const added = pieces.filter(({ at }) => monthOf(at) === month);
    const row = db.get("SELECT body FROM packs WHERE owner = $owner AND month = $month", {
      owner,
      month,
    });
    const all = new Map(
      [...(row ? unpack(row.body) : []), ...added].map((piece) => [
        `${piece.at} ${piece.kind} ${piece.text}`,
        piece,
      ]),
    );
    const sorted = [...all.values()].toSorted((a, b) => a.at - b.at);
    db.run(
      "INSERT INTO packs (owner, month, last_ms, body) VALUES ($owner, $month, $last, $body) " +
        "ON CONFLICT (owner, month) DO UPDATE SET last_ms = excluded.last_ms, body = excluded.body",
      { owner, month, last: sorted.at(-1)?.at ?? 0, body: pack(sorted) },
    );
  }
};

export const dropBefore = (db: SqlDb, cutoff: number): number =>
  db.run("DELETE FROM packs WHERE last_ms < $cutoff", { cutoff });
export const dropOwner = (db: SqlDb, owner: number): number =>
  db.run("DELETE FROM packs WHERE owner = $owner", { owner });
