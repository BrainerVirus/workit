// The Workit ledgers `workit stats` reads (docs/specs/stats.md): a session's
// cwd resolves to its clone's git common dir without spawning git, and a
// ledger is streamed once per run, parsing only `pr.merged` and `check` rows.
// Read-only: nothing here writes a ledger.
import fs from "node:fs";
import path from "node:path";

/** `<common dir>` of the clone holding `.git` file `file` (a worktree's), or null. */
const commonDirOfFile = (file: string): string | null => {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const gitdir = /^gitdir:\s*(.+)$/mu.exec(text)?.[1]?.trim();
  if (!gitdir) return null;
  const dir = path.resolve(path.dirname(file), gitdir);
  try {
    return path.resolve(dir, fs.readFileSync(path.join(dir, "commondir"), "utf8").trim());
  } catch {
    // A submodule's gitdir has no commondir: it is its own common dir.
    return dir;
  }
};

/** The git common dir of the clone holding `cwd` (walking up for `.git`), or null. */
const gitCommonDir = (cwd: string): string | null => {
  let dir = path.resolve(cwd);
  for (;;) {
    const dotGit = path.join(dir, ".git");
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(dotGit);
    } catch {
      stat = undefined;
    }
    if (stat?.isDirectory()) return dotGit;
    if (stat?.isFile()) return commonDirOfFile(dotGit);
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
};

/** Where a session ran: no clone, a clone without a Workit ledger, or one with it. */
export type Clone = { repo: string; ledger: string | null };

/**
 * The clone's display name: the work tree's folder (a bare repo's own) and its
 * parent, since folder names alone repeat (`timezone/mfe`, `herald/mfe`).
 */
const repoName = (common: string): string => {
  const top = path.basename(common) === ".git" ? path.dirname(common) : common;
  return `${path.basename(path.dirname(top))}/${path.basename(top)}`;
};

/** A cwd -> clone resolver, cached per cwd and per common dir for one run. */
export const cloneResolver = (): ((cwd: string | null) => Clone | null) => {
  const byCwd = new Map<string, Clone | null>();
  const byCommon = new Map<string, Clone>();
  return (cwd) => {
    if (!cwd) return null;
    const cached = byCwd.get(cwd);
    if (cached !== undefined) return cached;
    const common = gitCommonDir(cwd);
    let clone: Clone | null = null;
    if (common) {
      clone = byCommon.get(common) ?? null;
      if (!clone) {
        const ledger = path.join(common, "workit", "ledger", "ledger.jsonl");
        clone = { repo: repoName(common), ledger: fs.existsSync(ledger) ? ledger : null };
        byCommon.set(common, clone);
      }
    }
    byCwd.set(cwd, clone);
    return clone;
  };
};

const CHUNK = 4 * 1024 * 1024;

/** Calls `onLine` with every full line of `file`, read in chunks (ledgers run to tens of MB). */
export const eachLine = (file: string, onLine: (line: string) => void): void => {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(CHUNK);
    // Split on bytes, not decoded text: a chunk may end inside a multi-byte character.
    let carry = Buffer.alloc(0);
    for (;;) {
      const got = fs.readSync(fd, buffer, 0, CHUNK, null);
      if (got <= 0) break;
      const data = Buffer.concat([carry, buffer.subarray(0, got)]);
      const last = data.lastIndexOf(0x0a);
      if (last < 0) {
        carry = data;
        continue;
      }
      for (const line of data.toString("utf8", 0, last).split("\n")) onLine(line);
      carry = Buffer.from(data.subarray(last + 1));
    }
    if (carry.length) onLine(carry.toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * One timed `check` row: its name (`(ad hoc)` when the run had none), duration,
 * the tree+argv it ran (null without a tree) and whether it passed.
 */
export type CheckRun = { name: string; ms: number; key: string | null; passed: boolean };

/** What one ledger holds for the window: merged PR numbers and check runs in ledger order. */
export type LedgerWindow = { merged: Set<string>; checks: CheckRun[] };

const checkRun = (row: Record<string, unknown>, ms: number): CheckRun => ({
  name: typeof row.name === "string" && row.name ? row.name : "(ad hoc)",
  ms,
  key: typeof row.tree === "string" ? `${row.tree} ${JSON.stringify(row.argv ?? null)}` : null,
  passed: row.result === "passed",
});

const MERGED = '"type":"pr.merged"';
const CHECK = '"type":"check"';

/**
 * The `pr.merged` rows (one per PR number) and timed `check` rows whose
 * `at` falls in [sinceMs, untilMs). Other rows are skipped by a substring
 * test before any parse. An unreadable ledger reads as empty.
 */
export const scanLedger = (file: string, sinceMs: number, untilMs: number): LedgerWindow => {
  const found: LedgerWindow = { merged: new Set(), checks: [] };
  const onLine = (line: string): void => {
    const merged = line.includes(MERGED);
    if (!merged && !line.includes(CHECK)) return;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const at = typeof row.at === "string" ? Date.parse(row.at) : Number.NaN;
    if (!(at >= sinceMs && at < untilMs)) return;
    if (row.type === "pr.merged") found.merged.add(String(row.pr ?? row.id));
    else if (row.type === "check" && typeof row.durationMs === "number")
      found.checks.push(checkRun(row, row.durationMs));
  };
  try {
    eachLine(file, onLine);
  } catch {
    return { merged: new Set(), checks: [] };
  }
  return found;
};
