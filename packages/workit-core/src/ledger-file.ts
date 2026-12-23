// How the ledger file is read. Only the named queries (ledger-queries.ts) and
// the three readers that need every row (the integrity check, `ledger check`'s
// copy, `gc --store`) come here; the repo rule `ledger-queries` keeps it so.
//
// Two ways in, both a block at a time, so the file never sits in memory:
//   - `newestRows`: from the last line back, parsing only lines that can match,
//     for a caller that needs no row number and may stop at the first hit;
//   - `selectRows`: one pass numbers every row, checks its supersede link (and
//     its place in the hash chain when asked) and keeps where each line is, not
//     what it says. The caller's rows are then read by position. The places are
//     kept per file until it changes, so a process passes over it once.
import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  LEDGER_VERSION,
  branchScope,
  chainHash,
  err,
  isRecord,
  ledgerPath,
  renameAwareBranch,
  str,
  supersedeAllowed,
  type BranchScope,
  type LedgerActor,
  type LedgerError,
  type LedgerIntegrity,
  type LedgerRead,
  type LedgerResult,
  type ReadRow,
  type StoredRow,
  type UnverifiedReason,
} from "./ledger";

const BLOCK = 1024 * 1024;
const NEWLINE = 0x0a;
/** A stat this close to the file's last write may miss another one in the same clock tick. */
const RACY_MS = 20;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const normalizeActor = (value: unknown): LedgerActor => {
  const actor = isRecord(value) ? value : {};
  return {
    host: str(actor.host) ?? "unknown",
    session: str(actor.session),
    agentId: str(actor.agentId),
  };
};

/** The line as an object when it is a row (D17), else null: it is skipped and counted. */
const parseRow = (line: string): Record<string, unknown> | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  return isRecord(parsed) && str(parsed.id) && str(parsed.type) && str(parsed.at) ? parsed : null;
};

const prOf = (row: Record<string, unknown>): number | undefined =>
  typeof row.pr === "number" && Number.isInteger(row.pr) ? row.pr : undefined;

const normalize = (parsed: Record<string, unknown>): StoredRow => {
  const pr = prOf(parsed);
  return {
    ...parsed,
    v: typeof parsed.v === "number" ? parsed.v : LEDGER_VERSION,
    id: parsed.id as string,
    at: parsed.at as string,
    type: parsed.type as string,
    actor: normalizeActor(parsed.actor),
    branch: str(parsed.branch),
    head: str(parsed.head),
    base: str(parsed.base),
    baseSha: str(parsed.baseSha),
    patchId: str(parsed.patchId),
    diffHash: str(parsed.diffHash),
    tree: str(parsed.tree),
    dirty: typeof parsed.dirty === "boolean" ? parsed.dirty : null,
    ...(pr === undefined ? {} : { pr }),
    ...(str(parsed.supersedes) ? { supersedes: parsed.supersedes as string } : {}),
  };
};

// ---------------------------------------------------------------------------
// lines

type Line = { text: string; offset: number; length: number };

/**
 * Every non-blank line, first to last, or last to first with `newestFirst`:
 * then the first blocks are small, since the newest rows often answer.
 */
function* linesOf(fd: number, size: number, newestFirst = false): Generator<Line> {
  let span = newestFirst ? BLOCK / 16 : BLOCK;
  let buffer = Buffer.allocUnsafe(BLOCK);
  for (let from = 0, to = size; from < to;) {
    if (buffer.length < span) buffer = Buffer.allocUnsafe(span);
    const at = newestFirst ? Math.max(0, to - span) : from;
    const block = buffer.subarray(0, fs.readSync(fd, buffer, 0, Math.min(span, to - at), at));
    // Whole lines only: a block may start or end inside one.
    const start = newestFirst && at ? block.indexOf(NEWLINE) + 1 : 0;
    const end =
      newestFirst || at + block.length >= size ? block.length : block.lastIndexOf(NEWLINE) + 1;
    if (!block.length) return;
    const cut = start === end || (newestFirst && at > 0 && !start);
    span = cut ? span * 2 : Math.min(span * 2, BLOCK);
    if (cut) continue;
    const lines: Line[] = [];
    for (let head = start; head < end;) {
      const found = block.indexOf(NEWLINE, head);
      const tail = found < 0 ? end : found;
      const text = block.toString("utf8", head, tail).trim();
      if (text) lines.push({ text, offset: at + head, length: tail - head });
      head = tail + 1;
    }
    if (newestFirst) to = at + start;
    else from = at + end;
    yield* newestFirst ? lines.toReversed() : lines;
  }
}

/** Runs `read` on the open file, or not at all when there is none; the error when it cannot be read. */
function withFile(file: string, read: (fd: number, stat: fs.Stats) => void): LedgerError | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    read(fd, fs.fstatSync(fd));
    return null;
  } catch (error) {
    return fd === null && (error as NodeJS.ErrnoException).code === "ENOENT"
      ? null
      : err("unavailable", `cannot read ${file}: ${(error as Error).message}`);
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// the index

/** What the index knows of a row without its line: enough to choose rows by. */
export type Place = {
  type: string;
  branch: string | null;
  head: string | null;
  fanout: string | null;
  pr: number | undefined;
  /** Epoch ms of `at`. */
  at: number;
  /** Imported from the verdict mirror (#311). */
  mirrored: boolean;
  offset: number;
  length: number;
  /** What the rest of the file says of the row. */
  marks: Pick<ReadRow, "superseded" | "supersedeIgnored" | "integrity" | "integrityReason">;
};

export type LedgerIndex = {
  /** By row number: `places[seq - 1]`. */
  places: Place[];
  /** The number of the first row with an id. */
  ids: Map<string, number>;
  /** The rows whose id an earlier one already has: a line written twice. */
  repeats: { id: string; seq: number }[];
  skipped: number;
  integrity: LedgerIntegrity | null;
  /** An unverified row names a row to supersede: the link counts only where the chain is not verified. */
  disputed: boolean;
};

const indexes = new Map<string, { stamp: string; index: LedgerIndex }>();

/** Inode, size, mtime and ctime: `touch -r` can restore an mtime, never a ctime. */
export const fileStamp = (stat: fs.Stats): string =>
  `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

const cachedIndex = (file: string, stat: fs.Stats): LedgerIndex | null => {
  const known = indexes.get(file);
  return known?.stamp === fileStamp(stat) ? known.index : null;
};

/** Passes over the whole file once; the hash chain is verified when there is an `integrity` to count into. */
function buildIndex(
  cwd: string,
  fd: number,
  size: number,
  integrity: LedgerIntegrity | null,
): LedgerIndex {
  const places: Place[] = [];
  const ids = new Map<string, number>();
  const repeats: LedgerIndex["repeats"] = [];
  let skipped = 0;
  // Hashes of every earlier line; null stands for the start of the file.
  // Lock-free appenders racing on one file chain onto whatever line they saw
  // last, which can be dozens of lines back, so any earlier line is a valid
  // link. An edited row fails its own hash and breaks every link to it.
  const earlier = new Set<string | null>([null]);
  let chainStarted = false;
  // The same few names on every row: one string each.
  const names = new Map<string, string>();
  const name = (value: unknown): string | null => {
    const text = str(value);
    return text && (names.get(text) ?? (names.set(text, text), text));
  };
  const links: { row: StoredRow; place: Place; target: Place | undefined }[] = [];
  for (const { text, offset, length } of linesOf(fd, size)) {
    if (integrity) earlier.add(sha256(text));
    const parsed = parseRow(text);
    if (!parsed) {
      skipped += 1;
      continue;
    }
    const id = parsed.id as string;
    const seq = places.length + 1;
    const place: Place = {
      type: name(parsed.type) as string,
      branch: name(parsed.branch),
      head: name(parsed.head),
      fanout: name(parsed.fanout),
      pr: prOf(parsed),
      at: Date.parse(parsed.at as string),
      mirrored: typeof parsed.mirroredFrom === "string",
      offset,
      length,
      marks: { superseded: false, supersedeIgnored: false },
    };
    if (integrity) {
      let reason: UnverifiedReason | undefined;
      const signed = typeof parsed.rowHash === "string";
      if (signed) {
        chainStarted = true;
        const { rowHash, ...body } = parsed;
        const prevHash = str(parsed.prevHash);
        if (chainHash(prevHash, JSON.stringify(body)) !== rowHash) reason = "hash_mismatch";
        else if (!earlier.has(prevHash)) reason = "broken_link";
      } else if (chainStarted) reason = "unsigned";
      // A replayed copy of an earlier line hashes and links like the original.
      if (!reason && ids.has(id)) reason = "duplicate_id";
      place.marks.integrity = reason ? "unverified" : signed ? "verified" : "legacy";
      if (reason) {
        place.marks.integrityReason = reason;
        integrity.unverified.push({ seq, id, type: place.type, branch: place.branch, reason });
      } else integrity[signed ? "chained" : "legacy"] += 1;
    }
    places.push(place);
    if (str(parsed.supersedes))
      links.push({
        row: normalize(parsed),
        place,
        target: places[(ids.get(parsed.supersedes as string) ?? 0) - 1],
      });
    if (ids.has(id)) repeats.push({ id, seq });
    else ids.set(id, seq);
  }
  // Only a well-formed supersede link counts; anything else is ignored. A
  // link across branch names is checked against the renames (reflog read
  // only for such links, once per branch). An unverified row's link never
  // counts: a hand-appended row cannot retire another one (N13).
  const scopes = new Map<string, BranchScope>();
  const scopeOf = (branch: string): BranchScope => {
    let scope = scopes.get(branch);
    if (!scope) scopes.set(branch, (scope = branchScope(cwd, branch)));
    return scope;
  };
  const line = lineReader(fd);
  let disputed = false;
  for (const { row, place, target } of links) {
    disputed ||= place.marks.integrity === "unverified";
    if (
      target &&
      place.marks.integrity !== "unverified" &&
      supersedeAllowed(row, line(target), renameAwareBranch(scopeOf, row.branch)) === null
    )
      target.marks.superseded = true;
    else place.marks.supersedeIgnored = true;
  }
  return { places, ids, repeats, skipped, integrity, disputed };
}

/** Reads the rows at places of `fd`; ones close together share a read. */
const lineReader = (fd: number): ((place: Place) => StoredRow) => {
  let buffer = Buffer.allocUnsafe(BLOCK / 64);
  let at = 0;
  let held = 0;
  return ({ offset, length }) => {
    if (offset < at || offset + length > at + held) {
      if (length > buffer.length) buffer = Buffer.allocUnsafe(length);
      at = offset;
      held = fs.readSync(fd, buffer, 0, buffer.length, at);
    }
    const row = parseRow(buffer.toString("utf8", offset - at, offset - at + length).trim());
    if (!row) throw new Error("the ledger changed");
    return normalize(row);
  };
};

/**
 * The rows whose numbers `choose` returns (ascending), from the ledger file at
 * `file` (branch renames read in `cwd`). A missing file is empty, and `choose`
 * is not asked. `verify` checks the hash chain too; other readers skip that
 * cost.
 */
export function selectRows(
  cwd: string,
  file: string,
  verify: boolean,
  choose: (index: LedgerIndex) => Iterable<number>,
): LedgerResult<LedgerRead> {
  const out: LedgerRead = {
    path: file,
    rows: [],
    skipped: 0,
    integrity: verify ? { chained: 0, legacy: 0, unverified: [] } : null,
  };
  const error = withFile(file, (fd, stat) => {
    let index = cachedIndex(file, stat);
    if (!index || (verify ? !index.integrity : index.integrity && index.disputed)) {
      const settled = Date.now() - stat.mtimeMs > RACY_MS;
      index = buildIndex(cwd, fd, stat.size, out.integrity);
      if (settled) indexes.set(file, { stamp: fileStamp(stat), index });
    }
    out.skipped = index.skipped;
    if (verify) out.integrity = index.integrity;
    const line = lineReader(fd);
    for (const seq of choose(index)) {
      const place = index.places[seq - 1];
      const { integrity: _integrity, integrityReason: _reason, ...marks } = place.marks;
      out.rows.push({ ...line(place), seq, ...(verify ? place.marks : marks) });
    }
  });
  return error ?? { ok: true, value: out };
}

/** Which rows `newestRows` looks for; each field given must match. */
export type Want = {
  types: readonly string[];
  branch?: string;
  heads?: readonly string[];
  /** A string value a match holds in some field; the caller checks which. */
  text?: string;
};

/**
 * The rows matching `want`, newest first; `visit` returns true to stop. A line
 * without the wanted values is not parsed. JSON writes a string in one way
 * unless it escapes a character it need not (`\u`, `\/`), so a line with such
 * an escape is parsed whatever it holds.
 */
export function newestRows(
  file: string,
  want: Want,
  visit: (row: StoredRow) => boolean,
): LedgerError | null {
  const { types, branch, heads, text } = want;
  const matches = (row: Pick<StoredRow, "type" | "branch" | "head">): boolean =>
    types.includes(row.type) &&
    (branch === undefined || row.branch === branch) &&
    (heads === undefined || (row.head !== null && heads.includes(row.head)));
  const needles = [types, branch, heads, text].flatMap((value) =>
    value === undefined ? [] : [[value].flat().map((each) => JSON.stringify(each))],
  );
  const possible = (line: string): boolean =>
    needles.every((any) => any.some((needle) => line.includes(needle))) ||
    line.includes("\\u") ||
    line.includes("\\/");
  return withFile(file, (fd, stat) => {
    const index = cachedIndex(file, stat);
    if (index) {
      const line = lineReader(fd);
      for (const place of index.places.toReversed())
        if (matches(place) && visit(line(place))) return;
      return;
    }
    for (const line of linesOf(fd, stat.size, true)) {
      const parsed = possible(line.text) ? parseRow(line.text) : null;
      const row = parsed && normalize(parsed);
      if (row && matches(row) && visit(row)) return;
    }
  });
}

/**
 * Every valid row in append order: for the readers that need the whole file.
 * Anything else asks ledger-queries.ts.
 */
export function readLedger(
  cwd: string,
  options: { integrity?: boolean } = {},
): LedgerResult<LedgerRead> {
  const file = ledgerPath(cwd);
  return file.ok ? readLedgerAt(cwd, file.value, options) : file;
}

/** readLedger of the ledger file at `file`. */
export const readLedgerAt = (
  cwd: string,
  file: string,
  options: { integrity?: boolean },
): LedgerResult<LedgerRead> =>
  selectRows(cwd, file, options.integrity === true, ({ places }) => places.map((_, at) => at + 1));
