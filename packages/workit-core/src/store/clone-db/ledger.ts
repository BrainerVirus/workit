// The ledger's copy in the per-clone store.db (schema.ts v3). `ledger.jsonl`
// stays the only write target and what every reader reads, hooks included:
// hooks append to it lock-free and never load SQLite. The CLI imports the
// rows appended since the stored byte offset, and `ledger check` and
// `ledger verify-integrity` compare the copy with readLedger; while they
// differ the copy is only rebuilt, never read (docs/specs/store-db.md#ledger).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { RowKey } from "../../ledger-file";
import type { SqlDb } from "../threads/sqlite";
import type { ThreadsStore } from "../threads/store";
import { openStoreDb } from "./schema";

const OFFSET = "ledger_offset";
/** The most bytes one import transaction reads (widened for a longer line). */
const STEP_BYTES = 4 * 1024 * 1024;
/** Rows compared per page. */
const PAGE = 2000;

const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const filled = (value: unknown): boolean => typeof value === "string" && value !== "";

/** The parsed row when readLedger keeps `line` (ledger.ts readLedgerAt), else null. */
const rowOf = (line: string): Record<string, unknown> | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  return isRecord(parsed) && filled(parsed.id) && filled(parsed.type) && filled(parsed.at)
    ? parsed
    : null;
};

const storedOffset = (db: SqlDb): number =>
  Number(db.get("SELECT value FROM meta WHERE key = $key", { key: OFFSET })?.value ?? 0);

const storedCount = (db: SqlDb): number =>
  Number(db.get("SELECT max(seq) AS seq FROM ledger")?.seq ?? 0);

const setOffset = (db: SqlDb, offset: number): void => {
  db.run(
    "INSERT INTO meta (key, value) VALUES ($key, $value) " +
      "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    { key: OFFSET, value: String(offset) },
  );
};

const dropCopy = (db: SqlDb): void => {
  db.run("DELETE FROM ledger");
  setOffset(db, 0);
};

/**
 * The bytes of `fd` from `start` through the last newline in STEP_BYTES,
 * widened until one is found; null when no newline follows `start` (a torn
 * row, or an append still in flight).
 */
const nextStep = (fd: number, start: number, size: number): Buffer | null => {
  for (let span = Math.min(STEP_BYTES, size - start); span > 0;) {
    const buffer = Buffer.alloc(span);
    fs.readSync(fd, buffer, 0, span, start);
    const end = buffer.lastIndexOf(0x0a);
    if (end >= 0) return buffer.subarray(0, end + 1);
    if (start + span >= size) return null;
    span = Math.min(span * 2, size - start);
  }
  return null;
};

/** The byte at `position` of `fd`. */
const byteAt = (fd: number, position: number): number => {
  const buffer = Buffer.alloc(1);
  fs.readSync(fd, buffer, 0, 1, position);
  return buffer[0] ?? -1;
};

export type LedgerImport = {
  /** Rows the copy holds. */
  rows: number;
  /** Rows this import stored. */
  added: number;
  /** Where the next import starts: just after the last newline imported. */
  offset: number;
};

/**
 * Stores the rows of `file` (a ledger.jsonl) after the stored offset, the way
 * readLedger reads them: one per valid line, numbered by seq. Only complete
 * lines are imported, so a torn tail waits for its newline. A file shorter
 * than the offset, or one whose byte before it is no newline, was rewritten:
 * the copy is rebuilt from its start. Each step is one transaction holding
 * its rows and the new offset, so running it again, or in two processes,
 * stores each row once.
 */
export const importLedger = (store: ThreadsStore, file: string): LedgerImport => {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    let added = 0;
    for (;;) {
      const step = store.write((db) => {
        const size = fd === null ? 0 : fs.fstatSync(fd).size;
        let offset = storedOffset(db);
        if (offset > size || (offset > 0 && fd !== null && byteAt(fd, offset - 1) !== 0x0a)) {
          dropCopy(db);
          offset = 0;
        }
        let seq = storedCount(db);
        const bytes = fd === null || offset >= size ? null : nextStep(fd, offset, size);
        if (!bytes) return { rows: seq, offset, more: false };
        for (const raw of bytes.toString("utf8").split("\n")) {
          const line = raw.trim();
          const row = line ? rowOf(line) : null;
          if (!row) continue;
          seq += 1;
          added += 1;
          db.run("INSERT INTO ledger (seq, id, hash, body) VALUES ($seq, $id, $hash, $body)", {
            seq,
            id: Buffer.from(row.id as string, "utf8"),
            hash: sha256(line),
            body: zstdCompressSync(Buffer.from(line, "utf8")),
          });
        }
        offset += bytes.length;
        setOffset(db, offset);
        return { rows: seq, offset, more: offset < size };
      });
      if (!step.more) return { rows: step.rows, added, offset: step.offset };
    }
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
};

export type LedgerMismatch = {
  seq: number;
  /** missing: the copy lacks the row; id: it holds another row there; content: its line differs. */
  reason: "missing" | "id" | "content";
};

export type LedgerParity =
  | {
      parity: "match" | "mismatch";
      jsonl_rows: number;
      stored_rows: number;
      mismatch?: LedgerMismatch;
      /** Where ledger reads come from: the JSONL, in step 10 whatever the parity. */
      reads: "jsonl";
    }
  | { parity: "unavailable"; error: string; reads: "jsonl" };

const sameValue = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The first row where the copy differs from `rows`, or null. */
const firstMismatch = (db: SqlDb, rows: readonly RowKey[]): LedgerMismatch | null => {
  for (let from = 0; from < rows.length; from += PAGE) {
    const page = db.all(
      "SELECT seq, id, hash, body FROM ledger WHERE seq > $from AND seq <= $to ORDER BY seq",
      { from, to: Math.min(from + PAGE, rows.length) },
    );
    for (const [index, row] of rows.slice(from, from + PAGE).entries()) {
      const copy = page[index];
      if (!copy || Number(copy.seq) !== row.seq) return { seq: row.seq, reason: "missing" };
      if (Buffer.from(copy.id as Uint8Array).toString("utf8") !== row.id)
        return { seq: row.seq, reason: "id" };
      const line = zstdDecompressSync(copy.body as Uint8Array).toString("utf8");
      const parsed = rowOf(line);
      if (
        !sha256(line).equals(Buffer.from(copy.hash as Uint8Array)) ||
        !parsed ||
        parsed.at !== row.at ||
        parsed.type !== row.type ||
        !sameValue(parsed.rowHash, row.rowHash)
      )
        return { seq: row.seq, reason: "content" };
    }
  }
  return null;
};

/**
 * Imports `file` (`<store root>/ledger/ledger.jsonl`) into its store.db and
 * compares the copy with `rows`, readLedger's read of it: the count, each
 * seq's id, and each line's hash, time, type and chain hash. Rows past
 * `rows` were appended since that read. On a mismatch the copy is dropped,
 * so the next import rebuilds it. Never throws: a store.db that cannot open
 * is `unavailable`.
 */
export const checkLedgerCopy = (file: string, rows: readonly RowKey[]): LedgerParity => {
  let store: ThreadsStore;
  try {
    store = openStoreDb(path.dirname(path.dirname(file)));
  } catch (error) {
    return { parity: "unavailable", error: (error as Error).message, reads: "jsonl" };
  }
  try {
    const stored = importLedger(store, file).rows;
    const mismatch = firstMismatch(store.db, rows);
    if (mismatch) store.write(dropCopy);
    return {
      parity: mismatch ? "mismatch" : "match",
      jsonl_rows: rows.length,
      stored_rows: stored,
      ...(mismatch ? { mismatch } : {}),
      reads: "jsonl",
    };
  } catch (error) {
    return { parity: "unavailable", error: (error as Error).message, reads: "jsonl" };
  } finally {
    store.close();
  }
};
