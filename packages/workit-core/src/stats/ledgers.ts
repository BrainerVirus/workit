// The Workit ledgers `workit stats` reads (docs/specs/stats.md): a session's
// cwd resolves to its clone's git common dir without spawning git, and a
// ledger is streamed once per run, parsing only the rows a metric reads.
// Read-only: nothing here writes a ledger.
import fs from "node:fs";
import path from "node:path";
import { HELPER_STARTED } from "../catch-up-helpers";
import { ranOf } from "../core/ran-on";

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

/** Where a session ran: a clone (its git common dir) with or without a Workit ledger. */
export type Clone = { repo: string; common: string; ledger: string | null };

/** The main work tree of the clone (a bare repo itself). */
export const topOf = (common: string): string =>
  path.basename(common) === ".git" ? path.dirname(common) : common;

/**
 * The clone's display name: the work tree's folder (a bare repo's own) and its
 * parent, since folder names alone repeat (`timezone/mfe`, `herald/mfe`).
 */
const repoName = (common: string): string => {
  const top = topOf(common);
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
        clone = { repo: repoName(common), common, ledger: fs.existsSync(ledger) ? ledger : null };
        byCommon.set(common, clone);
      }
    }
    byCwd.set(cwd, clone);
    return clone;
  };
};

/** At most this many folders beside a clone are looked at (ledger.ts siblingsWithBranch's bound). */
const MAX_SIBLINGS = 200;

/**
 * The clones with a ledger in the folders beside `clones`, themselves left
 * out: the workspace's other repos, where a session merges a PR without ever
 * running in them. `resolve` is the resolver that gave `clones`.
 */
export const siblingClones = (
  clones: Iterable<Clone>,
  resolve: ReturnType<typeof cloneResolver>,
): Clone[] => {
  const known = new Set(clones);
  const parents = new Set(
    [...known]
      .filter((clone) => path.basename(clone.common) === ".git")
      .map((clone) => path.dirname(path.dirname(clone.common))),
  );
  const found = new Set<Clone>();
  for (const parent of parents) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.filter((item) => item.isDirectory()).slice(0, MAX_SIBLINGS)) {
      const dir = path.join(parent, entry.name);
      // Only a checkout's own folder: resolving a plain one would walk up past `parent`.
      const clone = fs.existsSync(path.join(dir, ".git")) ? resolve(dir) : null;
      if (clone?.ledger && !known.has(clone)) found.add(clone);
    }
  }
  return [...found];
};

const CHUNK = 1024 * 1024;

/** Calls `onLine` with every full line of `file`, read in chunks (ledgers run to tens of MB). */
export const eachLine = (file: string, onLine: (line: string) => void): void => {
  const fd = fs.openSync(file, "r");
  try {
    // Most logs are small, and there may be hundreds of them.
    const buffer = Buffer.alloc(Math.min(CHUNK, fs.fstatSync(fd).size + 1));
    // Split on bytes, not decoded text: a chunk may end inside a multi-byte character.
    let carry = Buffer.alloc(0);
    for (;;) {
      const got = fs.readSync(fd, buffer);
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

/** One recorded verdict row: its judge tier (or "untagged"), result and whether it was self (#1261). */
export type VerdictStat = { tier: string; result: string; self: boolean };

type Ran = ReturnType<typeof ranOf>;
/** The first independent review of a branch: how it ended, who judged and who built. */
export type FirstReview = { outcome: "passed" | "failed" | "blocked"; judge: Ran; builder: Ran };

/**
 * What one ledger holds for the window: merged PR numbers, each with its merge
 * commit (null when the row has none), check runs in ledger order, verdicts, and the branches
 * whose first review fell in it.
 */
export type LedgerWindow = {
  merged: Map<string, string | null>;
  checks: CheckRun[];
  verdicts: VerdictStat[];
  firstReviews: FirstReview[];
};

const checkRun = (row: Record<string, unknown>, ms: number): CheckRun => ({
  name: typeof row.name === "string" && row.name ? row.name : "(ad hoc)",
  ms,
  key: typeof row.tree === "string" ? `${row.tree} ${JSON.stringify(row.argv ?? null)}` : null,
  passed: row.result === "passed",
});

const MERGED = '"type":"pr.merged"';
const CHECK = '"type":"check"';
const VERDICT = '"type":"verdict"';
const VOIDED = '"type":"verdict.voided"';
const STARTED = `"type":"${HELPER_STARTED}"`;
const outcomeOf = (result: string): FirstReview["outcome"] =>
  result === "failed" || result === "blocked" ? result : "passed";
const UNKNOWN_BUILDER: Ran = { role: "implementer", model: null, effort: null };

/** Takes the rows of a whole ledger in order, since a branch may have begun long before the window. */
const firstReviews = () => {
  const builders = new Map<string, Ran>();
  const reviews = new Map<string, Array<FirstReview & { id: unknown; at: number }>>();
  const voided = new Set<unknown>();
  return {
    take: (row: Record<string, unknown>, at: number): void => {
      if (row.type === "verdict.voided") voided.add(row.target);
      const { branch } = row;
      if (typeof branch !== "string") return;
      const ran = ranOf(row);
      if (row.type === HELPER_STARTED && ran.role === "implementer") builders.set(branch, ran);
      if (row.type !== "verdict" || row.self === true || typeof row.result !== "string") return;
      const builder = builders.get(branch) ?? UNKNOWN_BUILDER;
      const review = { id: row.id, at, outcome: outcomeOf(row.result), judge: ran, builder };
      reviews.set(branch, [...(reviews.get(branch) ?? []), review]);
    },
    within: (sinceMs: number, untilMs: number): FirstReview[] =>
      [...reviews.values()].flatMap((all) => {
        const first = all.find(({ id }) => !voided.has(id));
        if (!first || first.at < sinceMs || first.at >= untilMs) return [];
        const { outcome, judge, builder } = first;
        return [{ outcome, judge, builder }];
      }),
  };
};

/**
 * The `pr.merged` rows (one per PR number), timed `check` rows and `verdict`
 * rows whose `at` falls in [sinceMs, untilMs). Other rows are skipped by a
 * substring test before any parse (a first review needs the rows before it
 * too). An unreadable ledger reads as empty.
 */
export const scanLedger = (file: string, sinceMs: number, untilMs: number): LedgerWindow => {
  const found: LedgerWindow = { merged: new Map(), checks: [], verdicts: [], firstReviews: [] };
  const reviews = firstReviews();
  const onLine = (line: string): void => {
    const merged = line.includes(MERGED);
    const check = !merged && line.includes(CHECK);
    const verdict = !merged && !check && line.includes(VERDICT);
    const review = verdict || line.includes(STARTED) || line.includes(VOIDED);
    if (!merged && !check && !review) return;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const at = typeof row.at === "string" ? Date.parse(row.at) : Number.NaN;
    if (review) reviews.take(row, at);
    if (!(at >= sinceMs && at < untilMs)) return;
    if (row.type === "pr.merged") {
      const pr = String(row.pr ?? row.id);
      const sha = typeof row.mergeSha === "string" && row.mergeSha ? row.mergeSha : null;
      found.merged.set(pr, sha ?? found.merged.get(pr) ?? null);
    } else if (row.type === "check" && typeof row.durationMs === "number")
      found.checks.push(checkRun(row, row.durationMs));
    else if (row.type === "verdict" && typeof row.result === "string")
      found.verdicts.push({
        tier: typeof row.tier === "string" && row.tier ? row.tier : "untagged",
        result: row.result,
        self: row.self === true,
      });
  };
  try {
    eachLine(file, onLine);
  } catch {
    return { merged: new Map(), checks: [], verdicts: [], firstReviews: [] };
  }
  return { ...found, firstReviews: reviews.within(sinceMs, untilMs) };
};
