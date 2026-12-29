// How the ledger file is read. Only the named queries (ledger-queries.ts) and
// the three readers that need every row (the integrity check, `ledger check`'s
// copy, `gc --store`) come here; the repo rule `ledger-queries` keeps it so.
//
// Two ways in, both a block at a time, so the file never sits in memory:
//   - `newestRows`: from the last line back, parsing only lines that can match,
//     for a caller that needs no row number and may stop at the first hit;
//   - `selectRows`: one pass numbers every row (and checks its place in the hash
//     chain when asked) and keeps where each line is, not what it says. The
//     caller's rows are then read by position. The places are kept per file
//     until it changes, so a process passes over it once. Only what the file
//     alone says is kept: a supersede link can depend on branch renames, which
//     git knows and the file's stamp does not, so links are settled per read.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { writeFileAtomic } from "./core/safe-write";
import { headSha } from "./git/rev";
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
  verdictVoids,
  withLedgerLock,
  type BranchScope,
  type LedgerActor,
  type LedgerIntegrity,
  type LedgerRead,
  type LedgerResult,
  type ReadRow,
  type StoredRow,
  type UnverifiedReason,
  type VerdictVoid,
} from "./ledger";

const BLOCK = 1024 * 1024;
const NEWLINE = 0x0a;
/** A stat this close to the file's last write may miss another one in the same clock tick. */
const RACY_MS = 20;
const CHANGED = "the ledger changed";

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
    if (!block.length) throw new Error(CHANGED);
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

/**
 * What `read` makes of the open file, or `none` when there is none. An append
 * meanwhile is past what `read` was told to look at; a file cut shorter
 * meanwhile is read again, once.
 */
function withFile<T>(
  file: string,
  none: T,
  read: (fd: number, stat: fs.Stats) => T,
  again = true,
): LedgerResult<T> {
  let fd: number | null = null;
  let size = 0;
  try {
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd);
    ({ size } = stat);
    if (!stat.isFile()) throw new Error("not a regular file");
    const value = read(fd, stat);
    if (fs.fstatSync(fd).size >= size) return { ok: true, value };
    if (!again) throw new Error(CHANGED);
  } catch (error) {
    if (fd === null && (error as NodeJS.ErrnoException).code === "ENOENT")
      return { ok: true, value: none };
    if (!again || fd === null || fs.fstatSync(fd).size >= size)
      return err("unavailable", `cannot read ${file}: ${(error as Error).message}`);
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  return withFile(file, none, read, false);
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
  /** Its place in the hash chain, when verified. */
  chain: Pick<ReadRow, "integrity" | "integrityReason">;
};

/** A row that names one to supersede; whether it may is settled at each read. */
type Link = { seq: number; row: StoredRow; target: number; targetRow: StoredRow | null };

export type LedgerIndex = {
  /** By row number: `places[seq - 1]`. */
  places: Place[];
  /** The number of the first row with an id. */
  ids: Map<string, number>;
  /** The rows whose id an earlier one already has: a line written twice. */
  repeats: { id: string; seq: number }[];
  skipped: number;
  integrity: LedgerIntegrity | null;
  links: Link[];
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
  fd: number,
  size: number,
  integrity: LedgerIntegrity | null,
  visit?: (key: RowKey) => void,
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
  const links: Link[] = [];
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
      chain: {},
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
      place.chain.integrity = reason ? "unverified" : signed ? "verified" : "legacy";
      if (reason) {
        place.chain.integrityReason = reason;
        integrity.unverified.push({ seq, id, type: place.type, branch: place.branch, reason });
      } else integrity[signed ? "chained" : "legacy"] += 1;
    }
    places.push(place);
    if (str(parsed.supersedes))
      links.push({
        seq,
        row: normalize(parsed),
        target: ids.get(parsed.supersedes as string) ?? 0,
        targetRow: null,
      });
    if (ids.has(id)) repeats.push({ id, seq });
    else ids.set(id, seq);
    visit?.({ seq, id, at: parsed.at as string, type: place.type, rowHash: parsed.rowHash });
  }
  const line = lineReader(fd);
  for (const link of links) if (link.target) link.targetRow = line(places[link.target - 1]);
  return { places, ids, repeats, links, skipped, integrity };
}

/**
 * The links that count for the rows `chosen`, as [the row, the one it retires].
 * Only a well-formed link does; anything else is ignored. A link across branch
 * names is checked against the renames (reflog read only for such links, once
 * per branch). With the chain verified an unverified row's link never counts:
 * a hand-appended row cannot retire another one (N13).
 */
function linksOf(cwd: string, index: LedgerIndex, chosen: ReadonlySet<number>, verify: boolean) {
  const scopes = new Map<string, BranchScope>();
  const scopeOf = (branch: string): BranchScope => {
    let scope = scopes.get(branch);
    if (!scope) scopes.set(branch, (scope = branchScope(cwd, branch)));
    return scope;
  };
  return index.links.filter(
    ({ seq, row, target, targetRow }) =>
      targetRow &&
      (chosen.has(seq) || chosen.has(target)) &&
      !(verify && index.places[seq - 1].chain.integrity === "unverified") &&
      supersedeAllowed(row, targetRow, renameAwareBranch(scopeOf, row.branch)) === null,
  );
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
    if (!row) throw new Error(CHANGED);
    return normalize(row);
  };
};

/** Passes over the file, and keeps its index for as long as the file stays as it is. */
function scanFile(
  file: string,
  fd: number,
  stat: fs.Stats,
  verify: boolean,
  visit?: (key: RowKey) => void,
): LedgerIndex {
  const settled = Date.now() - stat.mtimeMs > RACY_MS;
  const index = buildIndex(
    fd,
    stat.size,
    verify ? { chained: 0, legacy: 0, unverified: [] } : null,
    visit,
  );
  if (settled) indexes.set(file, { stamp: fileStamp(stat), index });
  return index;
}

const nothing = (file: string, verify: boolean): LedgerRead => ({
  path: file,
  rows: [],
  skipped: 0,
  integrity: verify ? { chained: 0, legacy: 0, unverified: [] } : null,
});

/**
 * The rows whose numbers `choose` returns (ascending), from the ledger file at
 * `file` (branch renames read in `cwd`). A missing file is empty, and `choose`
 * is not asked. `verify` checks the hash chain too; other readers skip that
 * cost.
 */
export const selectRows = (
  cwd: string,
  file: string,
  verify: boolean,
  choose: (index: LedgerIndex) => Iterable<number>,
): LedgerResult<LedgerRead> =>
  withFile(file, nothing(file, verify), (fd, stat) => {
    let index = cachedIndex(file, stat);
    if (!index || (verify && !index.integrity)) index = scanFile(file, fd, stat, verify);
    const { places, skipped, integrity } = index;
    const chosen = new Set(choose(index));
    const links = linksOf(cwd, index, chosen, verify);
    const retired = new Set(links.map((link) => link.target));
    const counted = new Set(links.map((link) => link.seq));
    const line = lineReader(fd);
    const rows = [...chosen].map((seq): ReadRow => {
      const row = line(places[seq - 1]);
      return {
        ...row,
        seq,
        superseded: retired.has(seq),
        supersedeIgnored: Boolean(row.supersedes) && !counted.has(seq),
        ...(verify ? places[seq - 1].chain : {}),
      };
    });
    return { path: file, rows, skipped, integrity: verify ? integrity : null };
  });

/** What tells a row apart from its copy in store.db. */
export type RowKey = Pick<ReadRow, "seq" | "id" | "at" | "type"> & { rowHash?: unknown };

type LedgerKeys = Omit<LedgerRead, "rows"> & { rows: RowKey[] };
/** Every row's key and the state of the hash chain, from one pass that later reads share. */
export function ledgerKeys(cwd: string): LedgerResult<LedgerKeys> {
  const file = ledgerPath(cwd);
  if (!file.ok) return file;
  return withFile<LedgerKeys>(file.value, nothing(file.value, true), (fd, stat) => {
    const rows: RowKey[] = [];
    const { skipped, integrity } = scanFile(file.value, fd, stat, true, (key) => rows.push(key));
    return { path: file.value, rows, skipped, integrity };
  });
}

/** Which rows `newestRows` looks for; each field given must match. */
export type Want = {
  types: readonly string[];
  branch?: string;
  heads?: readonly string[];
  /** A string value a match holds in some field; the caller checks which. */
  text?: string;
};

/** Options for reading from the end of a ledger file without scanning or parsing all of it. */
type LedgerTailOptions = {
  /** Stop reading backwards once this many matching rows are collected. */
  limit?: number;
  /** Only rows whose `type` is in this list. */
  types?: readonly string[];
  /** Only rows whose `type` starts with this prefix (e.g. `"release."`). */
  typePrefix?: string;
  /** Skip rows whose `type` is in this list (ignored when `types` or `typePrefix` is given). */
  excludeTypes?: readonly string[];
  /** Only rows on this exact branch. */
  branch?: string;
  /** Only rows with this exact PR number. */
  pr?: number;
  /** Only rows whose `head` is in this list. */
  heads?: readonly string[];
  /** A string value a match holds in some field; the caller checks which in `test`. */
  text?: string;
  /** Extra predicate applied after parsing candidate lines. */
  test?: (row: StoredRow) => boolean;
  /** Return newest-first instead of oldest-first (default: false -> oldest-first). */
  newestFirst?: boolean;
};

const TYPE_NEEDLE = '"type":"';
const hasJsonEscape = (line: string): boolean => line.includes("\\u") || line.includes("\\/");

/** Fast extraction of `"type":"..."` from a standard CLI-written line, or null when formatted otherwise. */
const quickTypeOf = (line: string): string | null => {
  const at = line.indexOf(TYPE_NEEDLE);
  if (at < 0) return null;
  const from = at + TYPE_NEEDLE.length;
  const end = line.indexOf('"', from);
  return end > from ? line.slice(from, end) : null;
};

/**
 * Reads from the end of `file` in chunks (starting at 64 KB) without loading or
 * parsing the whole file, stopping as soon as `options.limit` matching rows are
 * collected. Lines that cannot match the requested filters are skipped before
 * `JSON.parse` (lines containing `\u` or `\/` escapes are always parsed).
 * Returns oldest-first by default, matching `readLedger().rows.filter(...).slice(-limit)`.
 */
export function readLedgerTail(
  file: string,
  options: LedgerTailOptions = {},
): LedgerResult<StoredRow[]> {
  const {
    limit,
    types,
    typePrefix,
    excludeTypes,
    branch,
    pr,
    heads,
    text,
    test,
    newestFirst = false,
  } = options;
  if (limit !== undefined && limit <= 0) return { ok: true, value: [] };
  const exclude =
    !types && !typePrefix && excludeTypes?.length ? new Set<string>(excludeTypes) : null;
  const matches = (row: Pick<StoredRow, "type" | "branch" | "head" | "pr">): boolean =>
    (types === undefined || types.includes(row.type)) &&
    (typePrefix === undefined || row.type.startsWith(typePrefix)) &&
    (exclude === null || !exclude.has(row.type)) &&
    (branch === undefined || row.branch === branch) &&
    (pr === undefined || row.pr === pr) &&
    (heads === undefined || (row.head !== null && heads.includes(row.head)));
  const needles = [types, branch, heads, text].flatMap((value) =>
    value === undefined ? [] : [[value].flat().map((each) => JSON.stringify(each))],
  );
  const prefixNeedle = typePrefix === undefined ? null : JSON.stringify(typePrefix).slice(0, -1);
  const prNeedle = pr === undefined ? null : String(pr);
  const possible = (line: string): boolean => {
    if (hasJsonEscape(line)) return true;
    if (prefixNeedle !== null && !line.includes(prefixNeedle)) return false;
    if (prNeedle !== null && !line.includes(prNeedle)) return false;
    if (!needles.every((any) => any.some((needle) => line.includes(needle)))) return false;
    if (exclude !== null) {
      const quick = quickTypeOf(line);
      if (quick !== null && exclude.has(quick)) return false;
    }
    return true;
  };
  function* candidates(fd: number, stat: fs.Stats): Generator<StoredRow> {
    const index = cachedIndex(file, stat);
    if (index) {
      const line = lineReader(fd);
      for (const place of index.places.toReversed()) if (matches(place)) yield line(place);
      return;
    }
    for (const line of linesOf(fd, stat.size, true)) {
      const parsed = possible(line.text) ? parseRow(line.text) : null;
      const row = parsed && normalize(parsed);
      if (row && matches(row)) yield row;
    }
  }
  return withFile(file, [], (fd, stat) => {
    const rows: StoredRow[] = [];
    for (const row of candidates(fd, stat)) {
      if (!test || test(row)) rows.push(row);
      if (rows.length === limit) break;
    }
    return newestFirst ? rows : rows.toReversed();
  });
}

/**
 * The rows matching `want` that `test` accepts, newest first, at most `limit`.
 * A line without the wanted values is not parsed. JSON writes a string in one
 * way unless it escapes a character it need not (`\u`, `\/`), so a line with
 * such an escape is parsed whatever it holds.
 */
export function newestRows(
  file: string,
  want: Want,
  test: (row: StoredRow) => boolean,
  limit?: number,
): LedgerResult<StoredRow[]> {
  return readLedgerTail(file, { ...want, test, limit, newestFirst: true });
}

export type TailListResult = {
  path: string;
  /** Valid rows (oldest first). `seq` is 1-based when the whole file fit in the scan, else 0. */
  rows: ReadRow[];
  /** Damaged lines counted when the whole file was read, else 0. */
  skipped: number;
  /** Hidden non-step rows counted when no step matched, else 0. */
  hidden: number;
  /** Active verdict voids covering any returned verdict row. */
  voids: Map<string, VerdictVoid>;
};

/**
 * Reverse-tail listing for `workit ledger list`: reads from EOF in 64 KB chunks
 * and stops as soon as `filter.last` matching rows are found. Small ledgers
 * (<= 64 KB, or already indexed in memory) reuse `selectRows` so `seq` and
 * `skipped` stay exact at negligible cost; large ledgers avoid parsing the file.
 */
export function tailListAt(
  cwd: string,
  file: string,
  filter: { branch?: string; pr?: number; type?: string; last: number },
  isStepType: (type: string) => boolean,
): LedgerResult<TailListResult> {
  const empty: TailListResult = { path: file, rows: [], skipped: 0, hidden: 0, voids: new Map() };
  if (filter.last <= 0) return { ok: true, value: empty };
  const smallChunk = BLOCK / 16;
  return withFile(file, empty, (fd, stat) => {
    if (stat.size <= smallChunk || cachedIndex(file, stat) !== null) {
      let index = cachedIndex(file, stat);
      if (!index) index = scanFile(file, fd, stat, false);
      const matched = index.places
        .flatMap((place, at) =>
          (filter.branch === undefined || place.branch === filter.branch) &&
          (filter.pr === undefined || place.pr === filter.pr) &&
          (filter.type === undefined ? isStepType(place.type) : place.type === filter.type)
            ? [at + 1]
            : [],
        )
        .slice(-filter.last);
      const chosen = new Set(matched);
      const links = linksOf(cwd, index, chosen, false);
      const retired = new Set(links.map((link) => link.target));
      const counted = new Set(links.map((link) => link.seq));
      const line = lineReader(fd);
      const rows = matched.map((seq): ReadRow => {
        const row = line(index.places[seq - 1]);
        return {
          ...row,
          seq,
          superseded: retired.has(seq),
          supersedeIgnored: Boolean(row.supersedes) && !counted.has(seq),
        };
      });
      const voidSeqs = rows.some((row) => row.type === "verdict")
        ? index.places.flatMap((place, at) => (place.type === "verdict.voided" ? [at + 1] : []))
        : [];
      const voids = verdictVoids(
        voidSeqs.map((seq): ReadRow => ({
          ...line(index.places[seq - 1]),
          seq,
          superseded: false,
          supersedeIgnored: false,
        })),
      );
      const hidden =
        filter.type || rows.length
          ? 0
          : index.places.filter((place) => !isStepType(place.type)).length;
      return { path: file, rows, skipped: index.skipped, hidden, voids };
    }
    const { branch, pr, type, last } = filter;
    const branchNeedle = branch === undefined ? null : JSON.stringify(branch);
    const typeNeedle = type === undefined ? null : JSON.stringify(type);
    const prNeedle = pr === undefined ? null : String(pr);
    type Positioned = { pos: number; row: StoredRow };
    const matched: Positioned[] = [];
    // Because we scan backwards from EOF, `pos` increases going older:
    // row A is strictly later than row B iff A.pos < B.pos. Every row that could
    // void or supersede a matched row is seen before the matched row itself.
    const voidRowsSeen: StoredRow[] = [];
    const superseders: Positioned[] = [];
    let hidden = 0;
    let pos = 0;
    const stream = linesOf(fd, stat.size, true);
    // Manual `.next()` loop so `break` does not close the generator: if any
    // returned row has an unresolved `supersedes` target, we resume seamlessly.
    for (;;) {
      const step = stream.next();
      if (step.done) break;
      const { text } = step.value;
      const currentPos = pos++;
      const escaped = hasJsonEscape(text);
      const hasVoid = escaped || text.includes('"verdict.voided"');
      const hasSupersedes = escaped || text.includes('"supersedes"');
      const quick = escaped ? null : quickTypeOf(text);
      const mayMatch =
        (typeNeedle === null
          ? quick === null || isStepType(quick)
          : escaped || text.includes(typeNeedle)) &&
        (branchNeedle === null || escaped || text.includes(branchNeedle)) &&
        (prNeedle === null || escaped || text.includes(prNeedle));
      const countHidden = !type && matched.length === 0 && quick !== null && !isStepType(quick);
      if (!mayMatch && !hasVoid && !hasSupersedes && !countHidden) continue;
      const parsed = parseRow(text);
      if (!parsed) continue;
      const row = normalize(parsed);
      if (row.type === "verdict.voided") voidRowsSeen.push(row);
      if (row.supersedes) superseders.push({ pos: currentPos, row });
      if (!type && !isStepType(row.type)) hidden += 1;
      const hit =
        (branch === undefined || row.branch === branch) &&
        (pr === undefined || row.pr === pr) &&
        (type === undefined ? isStepType(row.type) : row.type === type);
      if (hit) {
        matched.push({ pos: currentPos, row });
        if (matched.length === last) break;
      }
    }
    const ordered = matched.toReversed();
    const earliestInMatched = new Map<string, Positioned>();
    for (const entry of ordered)
      if (!earliestInMatched.has(entry.row.id)) earliestInMatched.set(entry.row.id, entry);

    // If any returned row (or a superseder targeting a returned row) names a
    // `supersedes` target not found strictly earlier in `ordered`, continue
    // scanning backwards with fast ID substring filtering so `supersedeIgnored`
    // and duplicate-ID target resolution match `selectRows` exactly.
    const needTargets = new Set<string>();
    for (const entry of ordered) {
      const targetId = entry.row.supersedes;
      if (!targetId) continue;
      const inMatched = earliestInMatched.get(targetId);
      if (!inMatched || inMatched.pos <= entry.pos) needTargets.add(targetId);
    }
    const earlierTargets = new Map<string, Positioned>();
    if (needTargets.size > 0) {
      const targetNeedles = [...needTargets].map((id) => JSON.stringify(id));
      for (const { text } of stream) {
        const currentPos = pos++;
        if (!hasJsonEscape(text) && !targetNeedles.some((needle) => text.includes(needle)))
          continue;
        const parsed = parseRow(text);
        if (!parsed) continue;
        const id = parsed.id as string;
        if (!needTargets.has(id)) continue;
        // Reverse scan: later iteration is older, so overwriting keeps the file's first occurrence.
        earlierTargets.set(id, { pos: currentPos, row: normalize(parsed) });
      }
    }

    const scopes = new Map<string, BranchScope>();
    const scopeOf = (name: string): BranchScope => {
      let scope = scopes.get(name);
      if (!scope) scopes.set(name, (scope = branchScope(cwd, name)));
      return scope;
    };
    const retiredPos = new Set<number>();
    const countedPos = new Set<number>();
    if (superseders.length && ordered.length) {
      for (const later of superseders) {
        const targetId = later.row.supersedes;
        if (!targetId) continue;
        const target = earlierTargets.get(targetId) ?? earliestInMatched.get(targetId);
        // Must target a strictly earlier row (larger `pos`), never self or a later row.
        if (!target || later.pos >= target.pos) continue;
        if (
          supersedeAllowed(later.row, target.row, renameAwareBranch(scopeOf, later.row.branch)) ===
          null
        ) {
          countedPos.add(later.pos);
          if (!earlierTargets.has(targetId)) retiredPos.add(target.pos);
        }
      }
    }
    const rows: ReadRow[] = ordered.map(({ pos: rowPos, row }) => ({
      ...row,
      seq: 0,
      superseded: retiredPos.has(rowPos),
      supersedeIgnored: Boolean(row.supersedes) && !countedPos.has(rowPos),
    }));
    const voids = rows.some((row) => row.type === "verdict")
      ? verdictVoids(
          voidRowsSeen.toReversed().map((row): ReadRow => ({
            ...row,
            seq: 0,
            superseded: false,
            supersedeIgnored: false,
          })),
        )
      : new Map<string, VerdictVoid>();
    return {
      path: file,
      rows,
      skipped: 0,
      hidden: type || rows.length ? 0 : hidden,
      voids,
    };
  });
}

// ---------------------------------------------------------------------------
// retention for old merged check rows (#1442)

/** Days after merge that `check` rows are kept before `workit gc` prunes them. */
export const CHECK_RETENTION_DAYS = 30;
const CHECK_RETENTION_MS = CHECK_RETENTION_DAYS * 24 * 60 * 60_000;
const TRUNK_BRANCH = /^(?:main|master|develop|trunk)$/u;

type LedgerPruneReport = {
  path: string;
  dryRun: boolean;
  pruned: number;
  kept: number;
  bytesBefore: number;
  bytesAfter: number;
  retentionDays: number;
};

type LedgerPruneOptions = {
  dryRun?: boolean;
  now?: number;
  retentionMs?: number;
  /** Commit SHAs whose checks must never be pruned (the checked-out HEAD is added automatically). */
  protectedHeads?: ReadonlySet<string>;
};

const isMergeRow = (row: Record<string, unknown>): boolean =>
  row.observer === "workit_cli" &&
  (row.type === "pr.merged" ||
    row.type === "pr.merge.verified" ||
    (row.type === "pr.status" && row.state === "merged") ||
    (row.type === "delivery.verified" && row.expect === "merged"));

/** Check row IDs cited by a verdict row (`evidenceRefs` or `checkEvidence[].rowId`). */
const citedCheckIds = (row: Record<string, unknown>): string[] => {
  const ids: string[] = [];
  if (Array.isArray(row.evidenceRefs))
    for (const ref of row.evidenceRefs) if (typeof ref === "string" && ref) ids.push(ref);
  if (Array.isArray(row.checkEvidence))
    for (const item of row.checkEvidence)
      if (isRecord(item) && typeof item.rowId === "string" && item.rowId) ids.push(item.rowId);
  return ids;
};

/**
 * Prunes `check` rows older than `retentionMs` (default 30 days) whose branch
 * has a CLI-observed merge more than `retentionMs` ago at or after the check's
 * timestamp. Decisions, verdicts, grants, findings, handoffs, unmerged checks,
 * trunk checks, recent checks, checks on the current HEAD, and checks cited by
 * any active or recent verdict are never dropped.
 *
 * Preserves hash-chain integrity: `legacy`, `unverified`, and malformed lines
 * stay verbatim (never laundered), untouched `verified` rows stay verbatim, and
 * only `verified` rows whose `prevHash` pointed to a pruned or re-chained row
 * are re-sealed onto the preceding emitted line. Writes atomically under
 * `withLedgerLock` + `writeFileAtomic` preserving permissions and carrying
 * forward any lock-free appends that landed during compaction.
 */
export function pruneLedgerChecks(
  cwd: string,
  options: LedgerPruneOptions = {},
): LedgerResult<LedgerPruneReport> {
  const file = ledgerPath(cwd);
  if (!file.ok) return file;
  const head = headSha(cwd);
  const protectedHeads = new Set(options.protectedHeads ?? []);
  if (head) protectedHeads.add(head);
  return pruneLedgerChecksAt(file.value, { ...options, protectedHeads });
}

/** `pruneLedgerChecks` for an explicit ledger file path. */
export function pruneLedgerChecksAt(
  file: string,
  options: LedgerPruneOptions = {},
): LedgerResult<LedgerPruneReport> {
  const dryRun = options.dryRun === true;
  const now = options.now ?? Date.now();
  const retentionMs = options.retentionMs ?? CHECK_RETENTION_MS;
  const retentionDays = Math.round(retentionMs / 86_400_000);
  const protectedHeads = options.protectedHeads ?? new Set<string>();
  const emptyReport = (): LedgerPruneReport => ({
    path: file,
    dryRun,
    pruned: 0,
    kept: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    retentionDays,
  });

  const run = (): LedgerResult<LedgerPruneReport> => {
    let fd: number | null = null;
    try {
      fd = fs.openSync(file, "r");
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return err("unavailable", `cannot prune ${file}: not a regular file`);
      const sizeBefore = stat.size;
      const mode = stat.mode & 0o777;
      if (sizeBefore === 0) return { ok: true, value: emptyReport() };

      // Pass 1: collect CLI-observed merges per branch, verdict citations,
      // duplicate row IDs, and whether any unsigned row appears after the chain starts.
      // Normal signed check rows avoid `JSON.parse` via quick field extraction.
      const ID_NEEDLE = '"id":"';
      const quickIdOf = (line: string): string | null => {
        const at = line.indexOf(ID_NEEDLE);
        if (at < 0) return null;
        const from = at + ID_NEEDLE.length;
        const end = line.indexOf('"', from);
        return end > from ? line.slice(from, end) : null;
      };
      const mergedAtByBranch = new Map<string, number[]>();
      const verdicts: { branch: string | null; at: number; ids: string[] }[] = [];
      const seenPass1Ids = new Set<string>();
      const duplicateIds = new Set<string>();
      let pass1ChainStarted = false;
      let hasNonCheckSignedBeforeUnsigned = false;
      let hasUnsignedAfterChain = false;
      for (const { text } of linesOf(fd, sizeBefore)) {
        const escaped = hasJsonEscape(text);
        const quick = escaped ? null : quickTypeOf(text);
        const quickId = escaped ? null : quickIdOf(text);
        const quickSigned = !escaped && text.includes('"rowHash":"');
        const needParse =
          escaped ||
          quick === null ||
          quickId === null ||
          (!quickSigned && (pass1ChainStarted || text.includes('"rowHash"'))) ||
          quick === "pr.merged" ||
          quick === "pr.merge.verified" ||
          quick === "verdict" ||
          (quick === "pr.status" && text.includes('"merged"')) ||
          (quick === "delivery.verified" && text.includes('"merged"'));
        if (!needParse) {
          if (quickSigned) {
            pass1ChainStarted = true;
            if (!hasUnsignedAfterChain && quick !== "check") hasNonCheckSignedBeforeUnsigned = true;
          }
          if (seenPass1Ids.has(quickId)) duplicateIds.add(quickId);
          else seenPass1Ids.add(quickId);
          continue;
        }
        const parsed = parseRow(text);
        if (!parsed) continue;
        const id = parsed.id as string;
        if (seenPass1Ids.has(id)) duplicateIds.add(id);
        else seenPass1Ids.add(id);
        if (typeof parsed.rowHash === "string") {
          pass1ChainStarted = true;
          if (!hasUnsignedAfterChain && parsed.type !== "check")
            hasNonCheckSignedBeforeUnsigned = true;
        } else if (pass1ChainStarted) {
          hasUnsignedAfterChain = true;
        }
        const atMs = Date.parse(parsed.at as string);
        if (isMergeRow(parsed)) {
          const branch = str(parsed.branch);
          if (branch && Number.isFinite(atMs)) {
            const list = mergedAtByBranch.get(branch);
            if (list) list.push(atMs);
            else mergedAtByBranch.set(branch, [atMs]);
          }
        } else if (parsed.type === "verdict") {
          const ids = citedCheckIds(parsed);
          if (ids.length) verdicts.push({ branch: str(parsed.branch), at: atMs, ids });
        }
      }
      // Only anchor the first signed check when an unsigned row appears after
      // the chain starts and no kept non-check signed row already precedes it.
      const needSignedAnchor = hasUnsignedAfterChain && !hasNonCheckSignedBeforeUnsigned;

      const mergedLongAgo = (branch: string | null, atMs: number): boolean => {
        if (!branch || TRUNK_BRANCH.test(branch) || !Number.isFinite(atMs)) return false;
        const merges = mergedAtByBranch.get(branch);
        if (!merges) return false;
        return merges.some((mergedAt) => atMs <= mergedAt && now - mergedAt > retentionMs);
      };

      // Protect duplicate IDs so pruning an original check row never turns a
      // later duplicate_id row into verified, and protect cited check IDs.
      const protectedIds = new Set<string>(duplicateIds);
      for (const verdict of verdicts) {
        const recent = !Number.isFinite(verdict.at) || now - verdict.at <= retentionMs;
        if (recent || !mergedLongAgo(verdict.branch, verdict.at))
          for (const id of verdict.ids) protectedIds.add(id);
      }

      // Pass 2: verify pre-compaction chain state, prune eligible check rows,
      // and re-seal only verified rows whose predecessor was pruned or re-chained.
      const earlier = new Set<string | null>([null]);
      const seenIds = new Set<string>();
      let chainStarted = false;
      let emittedSigned = false;
      const emittedHashes = new Set<string | null>([null]);
      let lastEmitted: string | null = null;
      const output: string[] = [];
      let pruned = 0;
      let kept = 0;

      const processLine = (text: string, allowPrune: boolean, sink: string[] = output): void => {
        const originalHash = sha256(text);
        const parsed = parseRow(text);
        if (!parsed) {
          earlier.add(originalHash);
          sink.push(text);
          emittedHashes.add(originalHash);
          lastEmitted = text;
          return;
        }
        const id = parsed.id as string;
        const signed = typeof parsed.rowHash === "string";
        let status: "verified" | "legacy" | "unverified";
        if (signed) {
          chainStarted = true;
          const { rowHash, ...body } = parsed;
          const prevHash = str(parsed.prevHash);
          if (chainHash(prevHash, JSON.stringify(body)) !== rowHash) status = "unverified";
          else if (!earlier.has(prevHash)) status = "unverified";
          else if (seenIds.has(id)) status = "unverified";
          else status = "verified";
        } else if (chainStarted || seenIds.has(id)) {
          status = "unverified";
        } else {
          status = "legacy";
        }
        earlier.add(originalHash);
        seenIds.add(id);

        // Keep at least one signed row before any unsigned post-chain row when
        // no non-check signed row already precedes it, so `chainStarted` stays true.
        const anchorsChain = signed && !emittedSigned && needSignedAnchor;
        if (allowPrune && parsed.type === "check" && status !== "unverified" && !anchorsChain) {
          const atMs = Date.parse(parsed.at as string);
          const branch = str(parsed.branch);
          const head = str(parsed.head);
          if (
            Number.isFinite(atMs) &&
            now - atMs > retentionMs &&
            !protectedIds.has(id) &&
            (head === null || !protectedHeads.has(head)) &&
            mergedLongAgo(branch, atMs)
          ) {
            pruned += 1;
            return;
          }
        }

        kept += 1;
        if (signed) emittedSigned = true;
        if (status !== "verified") {
          // Legacy and unverified rows stay verbatim (never laundered).
          sink.push(text);
          emittedHashes.add(originalHash);
          lastEmitted = text;
          return;
        }
        const prevHash = str(parsed.prevHash);
        if (emittedHashes.has(prevHash)) {
          sink.push(text);
          emittedHashes.add(originalHash);
          lastEmitted = text;
          return;
        }
        const { rowHash: _oldRowHash, prevHash: _oldPrevHash, ...rest } = parsed;
        const nextPrev = lastEmitted === null ? null : sha256(lastEmitted);
        const body = { ...rest, prevHash: nextPrev };
        const resealed = JSON.stringify({
          ...body,
          rowHash: chainHash(nextPrev, JSON.stringify(body)),
        });
        sink.push(resealed);
        emittedHashes.add(sha256(resealed));
        lastEmitted = resealed;
      };

      for (const { text } of linesOf(fd, sizeBefore)) processLine(text, true);

      if (pruned === 0) {
        return {
          ok: true,
          value: {
            path: file,
            dryRun,
            pruned: 0,
            kept,
            bytesBefore: sizeBefore,
            bytesAfter: sizeBefore,
            retentionDays,
          },
        };
      }

      if (dryRun) {
        const bytesAfter =
          output.length === 0 ? 0 : Buffer.byteLength(`${output.join("\n")}\n`, "utf8");
        return {
          ok: true,
          value: {
            path: file,
            dryRun: true,
            pruned,
            kept,
            bytesBefore: sizeBefore,
            bytesAfter,
            retentionDays,
          },
        };
      }

      // Carry forward any lock-free appends written between sizeBefore and now.
      let drainedOffset = sizeBefore;
      const drainFromOld = (sink: string[]): void => {
        const latestSize = fs.fstatSync(fd!).size;
        if (latestSize <= drainedOffset) return;
        const tailBuf = Buffer.allocUnsafe(latestSize - drainedOffset);
        const got = fs.readSync(fd!, tailBuf, 0, tailBuf.length, drainedOffset);
        drainedOffset += got;
        for (const raw of tailBuf.subarray(0, got).toString("utf8").split("\n")) {
          const text = raw.trim();
          if (text) processLine(text, false, sink);
        }
      };
      drainFromOld(output);

      // On Windows, renaming over an open handle fails (EBUSY/EPERM), so close
      // before `writeFileAtomic`. On POSIX, keep `fd` open across `renameSync`
      // so we can drain any lock-free write that landed on the old inode right
      // before or during the rename while still holding `withLedgerLock`.
      if (process.platform === "win32") {
        fs.closeSync(fd);
        fd = null;
      }

      const content = output.length === 0 ? "" : `${output.join("\n")}\n`;
      const realFile = fs.realpathSync(file);
      writeFileAtomic(realFile, content, mode);
      let bytesAfter = Buffer.byteLength(content, "utf8");

      if (fd !== null) {
        const lateLines: string[] = [];
        drainFromOld(lateLines);
        fs.closeSync(fd);
        fd = null;
        if (lateLines.length > 0) {
          const appended = `${lateLines.join("\n")}\n`;
          const newFd = fs.openSync(realFile, "a", mode);
          try {
            fs.writeSync(newFd, appended, null, "utf8");
            fs.fsyncSync(newFd);
          } finally {
            fs.closeSync(newFd);
          }
          bytesAfter += Buffer.byteLength(appended, "utf8");
        }
      }

      indexes.delete(file);
      indexes.delete(realFile);

      return {
        ok: true,
        value: {
          path: file,
          dryRun: false,
          pruned,
          kept,
          bytesBefore: sizeBefore,
          bytesAfter,
          retentionDays,
        },
      };
    } catch (error) {
      if (fd === null && (error as NodeJS.ErrnoException).code === "ENOENT")
        return { ok: true, value: emptyReport() };
      return err("unavailable", `cannot prune ${file}: ${(error as Error).message}`);
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  };

  if (dryRun) return run();
  if (!fs.existsSync(file)) return { ok: true, value: emptyReport() };
  try {
    const locked = withLedgerLock(file, run);
    return (
      locked ??
      err(
        "busy",
        `ledger lock ${file}.lock is held`,
        "retry; remove the .lock directory if no workit process is running",
      )
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { ok: true, value: emptyReport() };
    return err("unavailable", `cannot lock ${file}: ${(error as Error).message}`);
  }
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
