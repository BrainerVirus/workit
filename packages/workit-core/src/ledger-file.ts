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
  isRecord,
  ledgerPath,
  renameAwareBranch,
  str,
  supersedeAllowed,
  type BranchScope,
  type LedgerActor,
  type LedgerIntegrity,
  type LedgerRead,
  type LedgerResult,
  type ReadRow,
  type RowIntegrity,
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

function* linesIn(buffer: Buffer, from: number, to: number, at: number): Generator<Line> {
  for (let start = from; start < to;) {
    const found = buffer.indexOf(NEWLINE, start);
    const end = found < 0 || found > to ? to : found;
    const text = buffer.toString("utf8", start, end).trim();
    if (text) yield { text, offset: at + start, length: end - start };
    start = end + 1;
  }
}

/** Every non-blank line, first to last. */
function* forward(fd: number, size: number): Generator<Line> {
  let buffer = Buffer.allocUnsafe(Math.min(BLOCK, size));
  for (let at = 0; at < size;) {
    const got = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - at), at);
    if (!got) return;
    const end = at + got < size ? buffer.lastIndexOf(NEWLINE, got - 1) + 1 : got;
    if (end) yield* linesIn(buffer, 0, end, at);
    else buffer = Buffer.allocUnsafe(buffer.length * 2);
    at += end;
  }
}

/** Every non-blank line, last to first; the first blocks are small, since the newest rows often answer. */
function* backward(fd: number, size: number): Generator<Line> {
  let span = BLOCK / 16;
  for (let end = size; end > 0;) {
    const at = Math.max(0, end - span);
    const buffer = Buffer.allocUnsafe(end - at);
    const got = fs.readSync(fd, buffer, 0, buffer.length, at);
    // Up to its first newline the block holds the end of a line that starts before it.
    const from = at ? buffer.indexOf(NEWLINE) + 1 : 0;
    span = Math.min(span * 2, BLOCK);
    if (at && (from === 0 || from === buffer.length)) {
      span = buffer.length * 2;
      continue;
    }
    yield* [...linesIn(buffer, from, got, at)].toReversed();
    end = at + from;
  }
}

/** `read` on the open file; null when there is none. */
function withFile<T>(
  file: string,
  read: (fd: number, stat: fs.Stats) => T,
): LedgerResult<T | null> {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    return { ok: true, value: read(fd, fs.fstatSync(fd)) };
  } catch (error) {
    if (fd === null && (error as NodeJS.ErrnoException).code === "ENOENT")
      return { ok: true, value: null };
    return {
      ok: false,
      code: "unavailable",
      error: `cannot read ${file}: ${(error as Error).message}`,
    };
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
  superseded: boolean;
  supersedeIgnored: boolean;
  integrity?: RowIntegrity;
  reason?: UnverifiedReason;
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
};

const indexes = new Map<string, { stamp: string; settled: boolean; index: LedgerIndex }>();

/** Inode, size, mtime and ctime: `touch -r` can restore an mtime, never a ctime. */
export const fileStamp = (stat: fs.Stats): string =>
  `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

const cachedIndex = (file: string, stat: fs.Stats, integrity: boolean): LedgerIndex | null => {
  const known = indexes.get(file);
  return known?.settled && known.stamp === fileStamp(stat) && (known.index.integrity || !integrity)
    ? known.index
    : null;
};

const ROW_HASH = ',"rowHash":"';
/** Where `,"rowHash":"<64 hex>"}` starts when it ends the line. */
const HASH_TAIL = -(ROW_HASH.length + 66);

/** Whether `rowHash` is the hash of the row. The text the CLI wrote is hashed as it stands; any other is written again. */
const hashMatches = (line: string, parsed: Record<string, unknown>): boolean => {
  const prevHash = str(parsed.prevHash);
  if (
    line.startsWith(ROW_HASH, line.length + HASH_TAIL) &&
    chainHash(prevHash, `${line.slice(0, HASH_TAIL)}}`) === parsed.rowHash
  )
    return true;
  const { rowHash, ...body } = parsed;
  return chainHash(prevHash, JSON.stringify(body)) === rowHash;
};

function buildIndex(cwd: string, fd: number, size: number, verify: boolean): LedgerIndex {
  const places: Place[] = [];
  const ids = new Map<string, number>();
  const repeats: LedgerIndex["repeats"] = [];
  const integrity: LedgerIntegrity = { chained: 0, legacy: 0, unverified: [] };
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
    if (text === null) return null;
    const known = names.get(text);
    if (known === undefined) names.set(text, text);
    return known ?? text;
  };
  const links: { row: StoredRow; place: Place; target: Place | undefined }[] = [];
  for (const { text, offset, length } of forward(fd, size)) {
    if (verify) earlier.add(sha256(text));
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
      superseded: false,
      supersedeIgnored: false,
    };
    if (verify) {
      let reason: UnverifiedReason | undefined;
      let legacy = false;
      if (typeof parsed.rowHash === "string") {
        chainStarted = true;
        if (!hashMatches(text, parsed)) reason = "hash_mismatch";
        else if (!earlier.has(str(parsed.prevHash))) reason = "broken_link";
      } else if (chainStarted) reason = "unsigned";
      else legacy = true;
      // A replayed copy of an earlier line hashes and links like the original.
      if (!reason && ids.has(id)) reason = "duplicate_id";
      place.integrity = reason ? "unverified" : legacy ? "legacy" : "verified";
      if (reason) {
        place.reason = reason;
        integrity.unverified.push({ seq, id, type: place.type, branch: place.branch, reason });
      } else integrity[legacy ? "legacy" : "chained"] += 1;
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
  for (const { row, place, target } of links)
    if (
      target &&
      place.integrity !== "unverified" &&
      supersedeAllowed(row, line(target), renameAwareBranch(scopeOf, row.branch)) === null
    )
      target.superseded = true;
    else place.supersedeIgnored = true;
  return { places, ids, repeats, skipped, integrity: verify ? integrity : null };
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
    if (!row) throw new Error("the ledger changed while it was read");
    return normalize(row);
  };
};

/** `file`'s index, from memory while the file is unchanged. */
function indexOf(
  cwd: string,
  file: string,
  fd: number,
  stat: fs.Stats,
  verify: boolean,
): LedgerIndex {
  const known = cachedIndex(file, stat, verify);
  if (known) return known;
  const settled = Date.now() - stat.mtimeMs > RACY_MS;
  const index = buildIndex(cwd, fd, stat.size, verify);
  indexes.set(file, { stamp: fileStamp(stat), settled, index });
  return index;
}

const EMPTY: LedgerIndex = {
  places: [],
  ids: new Map(),
  repeats: [],
  skipped: 0,
  integrity: { chained: 0, legacy: 0, unverified: [] },
};

/** The places of a ledger file's rows, for a question no row has to be read for. */
export function indexedPlaces(
  cwd: string,
  file: string,
  options: { integrity?: boolean },
): LedgerResult<LedgerIndex> {
  const read = withFile(file, (fd, stat) =>
    indexOf(cwd, file, fd, stat, Boolean(options.integrity)),
  );
  return read.ok ? { ok: true, value: read.value ?? EMPTY } : read;
}

/** What `selectRows` read: the chosen rows, and the facts that are about the whole file. */
export type Selected = LedgerRead;

/**
 * The rows whose numbers `choose` returns (ascending), from the ledger file at
 * `file` (branch renames read in `cwd`). A missing file is empty. `integrity`
 * verifies the hash chain too; other readers skip that cost.
 */
export function selectRows(
  cwd: string,
  file: string,
  options: { integrity?: boolean },
  choose: (index: LedgerIndex) => Iterable<number>,
): LedgerResult<Selected> {
  const verify = options.integrity === true;
  const read = withFile(file, (fd, stat) => {
    const index = indexOf(cwd, file, fd, stat, verify);
    const line = lineReader(fd);
    const rows: ReadRow[] = [];
    for (const seq of choose(index)) {
      const place = index.places[seq - 1];
      rows.push({
        ...line(place),
        seq,
        superseded: place.superseded,
        supersedeIgnored: place.supersedeIgnored,
        ...(verify ? { integrity: place.integrity } : {}),
        ...(verify && place.reason ? { integrityReason: place.reason } : {}),
      });
    }
    return {
      path: file,
      rows,
      skipped: index.skipped,
      integrity: verify ? index.integrity : null,
    };
  });
  if (!read.ok) return read;
  return {
    ok: true,
    value: read.value ?? {
      path: file,
      rows: [],
      skipped: 0,
      integrity: verify ? EMPTY.integrity : null,
    },
  };
}

/** Which rows `newestRows` looks for; each field given must match. */
export type Want = {
  /** Row types; one ending in a dot stands for every type that starts with it. */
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
): LedgerResult<unknown> {
  const { types, branch, heads, text } = want;
  const matches = (row: Pick<StoredRow, "type" | "branch" | "head">): boolean =>
    types.some((type) => (type.endsWith(".") ? row.type.startsWith(type) : row.type === type)) &&
    (branch === undefined || row.branch === branch) &&
    (heads === undefined || (row.head !== null && heads.includes(row.head)));
  const quoted = (value: string): string => JSON.stringify(value);
  const needles = [
    types.map((type) => (type.endsWith(".") ? quoted(type).slice(0, -1) : quoted(type))),
    ...[branch, heads, text].flatMap((value) =>
      value === undefined ? [] : [[value].flat().map(quoted)],
    ),
  ];
  const possible = (line: string): boolean =>
    needles.every((any) => any.some((needle) => line.includes(needle))) ||
    line.includes("\\u") ||
    line.includes("\\/");
  return withFile(file, (fd, stat) => {
    const index = cachedIndex(file, stat, false);
    if (index) {
      const line = lineReader(fd);
      for (const place of index.places.toReversed())
        if (matches(place) && visit(line(place))) return;
      return;
    }
    for (const line of backward(fd, stat.size)) {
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
  selectRows(cwd, file, options, ({ places }) => places.map((_, at) => at + 1));
