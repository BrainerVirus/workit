// What tells new work from finished work (#1540). A branch without a commit of
// its own looks merged to git: its tip is on the trunk from its first moment,
// and again after every merge of the trunk into it. So the cleanup asks for
// three things git's ancestry does not say: a commit made on the branch, an
// open slice of a fan-out plan, and a helper at work.
import fs from "node:fs";
import os from "node:os";
import { BUSY_MS, HELPER_FAILED, HELPER_STOPPED, helperIn, wholeSignOf } from "../catch-up-helpers";
import { openSlice } from "../fanout";
import { branchCreatedAt, hasOwnCommits } from "../fanout-landed";
import { samePath, slicePath } from "../fanout-worktree";
import { currentBranch } from "../git/rev";
import { ledgerPath, str, type StoredRow } from "../ledger";
import { helperPlaceRows } from "../ledger-queries";

/** How long a branch with no commit of its own is new after it last moved. */
const NEW_MS = 24 * 60 * 60 * 1000;

/** A commit made on `branch` is in `tip`; a merge of its base or a fast-forward is none. */
export const ownWork = (cwd: string, branch: string, tip: string): boolean =>
  hasOwnCommits(cwd, branch, branchCreatedAt(cwd, branch), tip);

/** Why an open slice keeps its worktree, branch and scratch dir, with the command that ends it; or null. */
export const openSliceHold = (
  cwd: string,
  at: { branch: string | null; worktree: string | null },
): string | null => {
  const open = openSlice(
    cwd,
    (slice) =>
      (at.branch !== null && slice.branch === at.branch) ||
      (at.worktree !== null && samePath(slicePath(cwd, slice), at.worktree)),
  );
  return (
    open &&
    `slice ${open.slice} of ${open.plan} is open and has not landed; workit fanout worktree release ${open.slice} --name ${open.plan} ends it`
  );
};

/** Why a branch with no commit of its own, last moved at `moved` (epoch ms), stays; or null. */
export const newBranchHold = (
  cwd: string,
  branch: string,
  moved: number,
  now = Date.now(),
): string | null =>
  openSliceHold(cwd, { branch, worktree: null }) ??
  (now - moved < NEW_MS
    ? "no commits of its own and created or moved in the last 24 hours (fresh)"
    : null);

/** The rows of the last ledger read: a sweep asks for every worktree, and again before each removal. */
let read: { key: string; rows: StoredRow[] } | null = null;
const placeRows = (cwd: string): StoredRow[] | null => {
  const file = ledgerPath(cwd);
  if (!file.ok) return null;
  // Before the read: a row added in between is read again next time.
  const stat = fs.statSync(file.value, { bigint: true, throwIfNoEntry: false });
  if (!stat) return [];
  const key = [file.value, stat.ino, stat.size, stat.mtimeNs].join(" ");
  if (read?.key !== key) {
    const rows = helperPlaceRows(cwd);
    if (!rows.ok) return null;
    read = { key, rows: rows.value };
  }
  return read.rows;
};

/**
 * Why a helper keeps `worktree`, or null: its host started it on the branch
 * there, says that it is busy, and still runs. A helper that only reads leaves
 * no other sign: OpenCode's have no process of their own, and the live-session
 * marker is written on edits. `session` itself (a worker that merges its own
 * work) does not count.
 */
export const helperHold = (
  worktree: string,
  use: { env: NodeJS.ProcessEnv; session: string | null; now: number },
): string | null => {
  const rows = placeRows(worktree);
  // Another cleanup took it meanwhile: there is nothing to hold.
  if (!fs.existsSync(worktree)) return null;
  if (rows === null) return "the ledger cannot be read, so a helper may be at work in it";
  // A worktree that is detached meanwhile is still the one made for its branch.
  const made = rows.findLast(
    (row) =>
      row.type === "fanout.worktree.created" &&
      typeof row.path === "string" &&
      samePath(row.path, worktree),
  );
  const branches = new Set([currentBranch(worktree), made?.branch ?? null]);
  const helpers = new Map<string, { branch: string | null; at: number; stopped: number }>();
  for (const row of rows) {
    const id = str(row.helper) ? helperIn(row) : null;
    if (id === null) continue;
    const last = helpers.get(id) ?? { branch: null, at: 0, stopped: 0 };
    const at = Date.parse(row.at);
    const ended = row.type === HELPER_STOPPED || row.type === HELPER_FAILED;
    helpers.set(id, {
      branch: row.branch ?? last.branch,
      at,
      stopped: ended ? at : last.stopped,
    });
  }
  const booted = use.now - os.uptime() * 1000;
  for (const [id, { branch, at, stopped }] of helpers) {
    if (branch === null || !branches.has(branch)) continue;
    const [lead, agent] = id.split(":");
    if (use.session === id || use.session === agent) continue;
    const sign = wholeSignOf(use.env, lead, agent);
    if (
      sign?.state === "busy" &&
      sign.pid !== null &&
      sign.at > Math.max(stopped, booted) &&
      use.now - Math.max(sign.at, at) <= BUSY_MS
    )
      return `a helper is at work in it (${agent})`;
  }
  return null;
};
