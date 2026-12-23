// The rerun-once record (design §2.1 `ci rerun`): one row per check rerun on
// a given head (of a PR, or of a branch such as a red main), so a second rerun
// of the same check on the same head needs `--force`. Rows use the ledger row shape (`type: "ci.rerun"`) so S13 can
// fold this file into `ledger.jsonl`.
//
// It lives in the git common dir (`<common>/workit/ci-reruns.jsonl`, design
// §0 #5) so every worktree of the repository shares it and `git clean` does
// not drop it. Append-only, except that a rerun the forge refused is taken
// back; unreadable lines are skipped.
import fs from "node:fs";
import path from "node:path";
import { withOwnedLock } from "../core/owned-lock";
import { gitCommonDir } from "../git/rev";

export type RerunRow = {
  v: 1;
  at: string;
  type: "ci.rerun";
  forge: string;
  repo: string;
  /** The PR whose checks were rerun; null for a branch (`--ref`) or run (`--run`) rerun. */
  pr: number | null;
  /** The branch whose latest run was rerun; null for a PR rerun. Absent on older rows. */
  branch?: string | null;
  head: string;
  /** The workflow run / pipeline the check belongs to. Absent on older rows. */
  runId?: number | null;
  check: string;
  reason: string;
  forced: boolean;
  /** The forge never answered the request: the rerun may be under way. */
  unanswered?: boolean;
};

export function rerunLogPath(cwd: string): string | null {
  const common = gitCommonDir(cwd);
  return common ? path.join(common, "workit", "ci-reruns.jsonl") : null;
}

const isRow = (value: unknown): value is RerunRow => {
  const row = value as Partial<RerunRow> | null;
  return (
    !!row &&
    row.type === "ci.rerun" &&
    (typeof row.pr === "number" ||
      typeof row.branch === "string" ||
      typeof row.runId === "number") &&
    typeof row.head === "string" &&
    typeof row.check === "string" &&
    typeof row.repo === "string"
  );
};

/** The reruns recorded for commit `head` in `repo`, oldest first. */
export function rerunRows(cwd: string, key: { repo: string; head: string }): RerunRow[] {
  const rows: RerunRow[] = [];
  const file = rerunLogPath(cwd);
  if (!file) return rows;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return rows;
  }
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(raw);
    } catch {
      continue;
    }
    if (isRow(row) && row.repo === key.repo && row.head === key.head) rows.push(row);
  }
  return rows;
}

/**
 * How often each check was rerun on commit `head` in `repo`, whether through
 * its PR or its branch: one commit's checks are one allowance.
 */
export function rerunCounts(cwd: string, key: { repo: string; head: string }): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rerunRows(cwd, key)) counts.set(row.check, (counts.get(row.check) ?? 0) + 1);
  return counts;
}

/**
 * Append rows (one write, O_APPEND) and return how to take them back; null
 * when the file cannot be written. Call both under `withRerunLock`: a rerun is
 * recorded before the forge is asked, so a call killed in between still
 * counts, and only a refusal takes the rows back.
 */
export function recordReruns(cwd: string, rows: readonly RerunRow[]): (() => void) | null {
  const file = rerunLogPath(cwd);
  if (!file) return null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    fs.appendFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    return () => {
      if (size === 0) fs.rmSync(file, { force: true });
      else fs.truncateSync(file, size);
    };
  } catch {
    return null;
  }
}

const LOCK_WAIT_MS = 2_000;

/**
 * Run `fn` holding `<common>/workit/ci-reruns.lock`. Two concurrent `ci
 * rerun`s therefore cannot both pass the once-per-head check, however long
 * one waits for the forge. Null when the lock stays held past the wait (the
 * caller reports busy).
 */
export function withRerunLock<T>(cwd: string, fn: () => T): T | null {
  const file = rerunLogPath(cwd);
  return file ? withOwnedLock(`${file.slice(0, -".jsonl".length)}.lock`, LOCK_WAIT_MS, fn) : fn();
}
