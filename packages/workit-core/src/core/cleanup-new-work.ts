// What tells new work from finished work (#1540). A branch without a commit of
// its own looks merged to git: its tip is on the trunk from its first moment,
// and again after every merge of the trunk into it. So the cleanup asks for
// three things git's ancestry does not say: a commit made on the branch, an
// open slice of a fan-out plan, and a helper at work. `sliceFacts` reads the
// plans, the ledger and git once; worktrees, branches and scratch dirs
// all ask it, and `fanout worktree release` ends what it holds.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BUSY_MS, HELPER_FAILED, HELPER_STOPPED, helperIn, wholeSignOf } from "../catch-up-helpers";
import {
  branchRef,
  gitRun,
  readFanouts,
  sliceStates,
  trunkRef,
  type FanoutFile,
  type Slice,
} from "../fanout";
import { allMoves, hasCommitIn } from "../fanout-landed";
import { samePath, slicePath } from "../fanout-worktree";
import { currentBranch } from "../git/rev";
import { ledgerPath, str, type StoredRow } from "../ledger";
import { placeRows } from "../ledger-queries";
import { personLine } from "./person-command";

/** What has no commit of its own is new, and left alone, this long after its last use. */
export const FRESH_MS = 24 * 60 * 60 * 1000;

/** The rows of the last ledger read: a sweep looks again before each removal. */
let read: { key: string; rows: StoredRow[] } | null = null;
/** placeRows of the repository of `cwd`; null when the ledger cannot be read. */
const rowsOf = (cwd: string): StoredRow[] | null => {
  const file = ledgerPath(cwd);
  if (!file.ok) return null;
  // Before the read: a row added in between is read again next time.
  const stat = fs.statSync(file.value, { bigint: true, throwIfNoEntry: false });
  if (!stat) return [];
  const key = [file.value, stat.ino, stat.size, stat.mtimeNs].join(" ");
  if (read?.key !== key) {
    const rows = placeRows(cwd);
    if (!rows.ok) return null;
    read = { key, rows: rows.value };
  }
  return read.rows;
};

/** A place that may be a slice's: a worktree, its branch, or both. `isGone`: only its scratch dir is left. */
type Place = { branch: string | null; worktree: string | null; isGone?: boolean };

/** The work that a worktree was made for. */
type Work = { branch: string | null; pr: number | null; landed: boolean };

const releaseLine = (plan: string, slice: string): string =>
  personLine(["workit", "fanout", "worktree", "release", slice, "--name", plan]);

const lazy = <T>(make: () => T): (() => T) => {
  let made: { value: T } | null = null;
  return () => (made ??= { value: make() }).value;
};

/** The slices of `cwd`'s repository and what was done on its branches. Every part is read once, when first asked for. */
export const sliceFacts = (cwd: string) => {
  const moves = lazy(() => allMoves(cwd));
  const tips = lazy(() => {
    const refs = gitRun(cwd, [
      "for-each-ref",
      "--format=%(refname:lstrip=2)%09%(objectname)",
      "refs/heads",
    ]);
    return new Map(refs.stdout.split("\n").map((line) => line.split("\t") as [string, string]));
  });
  const plans = lazy(() => {
    const found = readFanouts(cwd);
    return found.ok ? found.data : { plans: [], unreadable: [] };
  });
  const rows = lazy(() => rowsOf(cwd));
  const tip = (branch: string): string | null => tips().get(branch) ?? branchRef(cwd, branch);

  /** A commit made on `branch` is in `head`; a merge of its base or a fast-forward is none. */
  const hasOwnWork = (branch: string, head: string): boolean => {
    const own = moves()(branch);
    return hasCommitIn(cwd, own, own.at(-1)?.sha ?? null, head);
  };
  /** The branches whose tip is on `trunk`: most plans have the same one. */
  const merged = new Map<string, Set<string>>();
  const mergedInto = (name: string): Set<string> => {
    const known = merged.get(name);
    if (known) return known;
    const trunk = trunkRef(cwd, name);
    const refs =
      trunk &&
      gitRun(cwd, [
        "for-each-ref",
        `--merged=${trunk}`,
        "--format=%(refname:lstrip=2)",
        "refs/heads",
      ]);
    const found = new Set(refs ? refs.stdout.split("\n") : []);
    merged.set(name, found);
    return found;
  };
  const isOpen = (plan: FanoutFile, slice: Slice): boolean => {
    const isNew = (branch: string) =>
      mergedInto(plan.trunk).has(branch) && !hasOwnWork(branch, tip(branch) ?? "");
    return sliceStates(cwd, plan, rows() ?? [], { tip, isNew }).stateOf(slice) === "open";
  };

  /**
   * Why a slice still needs `place`, with what ends that; or null. Asked only
   * of what looks merged and has no commit of its own. What cannot be read
   * keeps it.
   */
  const hold = (place: Place): string | null => {
    const { branch, worktree, isGone } = place;
    const at = rows();
    if (at === null) return "the ledger cannot be read, so it may be an open slice's";
    let isKnown = false;
    for (const plan of plans().plans)
      for (const slice of plan.slices) {
        // By its worktree too: the branch may have another name by now.
        const isMine =
          (branch !== null && slice.branch === branch) ||
          (worktree !== null && samePath(slicePath(cwd, slice), worktree));
        if (!isMine) continue;
        isKnown = true;
        // Without its branch nothing says that it did not land.
        if (isGone && tip(slice.branch) === null) continue;
        if (isOpen(plan, slice))
          return `slice ${slice.id} of ${plan.name} is open and has not landed; ${releaseLine(plan.name, slice.id)} ends it`;
      }
    if (isKnown) return null;
    const made = at.findLast(
      (row) =>
        (row.type === "fanout.worktree.created" ||
          (row.type === "fanout.worktree.released" && row.outcome === "removed")) &&
        str(row.fanout) !== null &&
        (worktree === null
          ? row.branch === branch
          : typeof row.path === "string" && samePath(row.path, worktree)),
    );
    const { unreadable } = plans();
    if (made) {
      const [plan, slice] = [String(made.fanout), String(made.slice)];
      const isLost =
        made.type === "fanout.worktree.created" &&
        !plans().plans.some(({ name }) => name === plan) &&
        !(isGone && tip(made.branch ?? "") === null);
      return isLost
        ? `the plan ${plan} is gone or cannot be read, so its slice ${slice} may be open; ${releaseLine(plan, slice)} ends it`
        : null;
    }
    if (!unreadable.length) return null;
    // stackFileName ends it with a hash.
    const name = path.basename(unreadable[0]).replace(/-[\da-f]{12}\.json$/u, "");
    return `${unreadable[0]} is not a valid plan, so this may be an open slice's; write that plan again (workit fanout plan <plan.json> --name ${name}) or delete the file`;
  };

  /**
   * What is known of the work that was done in `worktree`, for its notes (old-notes.ts).
   * `landed` only by a merge after the newest slice there began, or by what git proves.
   */
  const workOf = (worktree: string, known: string | null): Work => {
    const all = rows() ?? [];
    const made = all.findLast(
      (row) =>
        row.type === "fanout.worktree.created" &&
        typeof row.path === "string" &&
        samePath(row.path, worktree) &&
        // A later slice may have had the same place.
        (known === null || row.branch === known),
    );
    const branch = made?.branch ?? known;
    if (!made || branch === null) return { branch, pr: null, landed: false };
    const since = Date.parse(made.at);
    const of = (...types: string[]) =>
      all.findLast(
        (row) => types.includes(row.type) && row.branch === branch && Date.parse(row.at) >= since,
      );
    const merge = of("pr.merged", "pr.merge.verified");
    const pr = (merge ?? of("pr.created"))?.pr;
    const landed =
      merge !== undefined ||
      plans().plans.some((plan) =>
        plan.slices.some(
          (slice) =>
            slice.branch === branch &&
            tip(branch) !== null &&
            sliceStates(cwd, plan, all, {
              tip,
              isNew: (name) =>
                mergedInto(plan.trunk).has(name) && !hasOwnWork(name, tip(name) ?? ""),
            }).stateOf(slice) === "landed",
        ),
      );
    return { branch, pr: typeof pr === "number" ? pr : null, landed };
  };

  return {
    hasOwnWork,
    hold,
    workOf,
    /** When `branch` last moved (epoch ms), or null without a reflog. */
    movedAt: (branch: string): number | null => moves()(branch)[0]?.at ?? null,
  };
};
export type SliceFacts = ReturnType<typeof sliceFacts>;

type HelperPlace = { branch: string | null; worktree: string | null; at: number; stopped: number };

/**
 * Why a helper keeps `worktree`, or null: its host started it there or on the
 * branch there, says that it is busy, and still runs. A helper that only reads
 * leaves no other sign: OpenCode's have no process of their own, and the
 * live-session marker is written on edits. `session` itself (a worker that
 * merges its own work) does not count.
 */
export const helperHold = (
  worktree: string,
  use: { env: NodeJS.ProcessEnv; session: string | null; now: number; repo: string },
): string | null => {
  const rows = rowsOf(use.repo);
  // Another cleanup took it meanwhile: there is nothing to hold.
  if (!fs.existsSync(worktree)) return null;
  if (rows === null) return "the ledger cannot be read, so a helper may be at work in it";
  const helpers = new Map<string, HelperPlace>();
  for (const row of rows) {
    const id = str(row.helper) ? helperIn(row) : null;
    if (id === null) continue;
    const last = helpers.get(id);
    const at = Date.parse(row.at);
    const ended = row.type === HELPER_STOPPED || row.type === HELPER_FAILED;
    helpers.set(id, {
      branch: row.branch ?? last?.branch ?? null,
      worktree: str(row.worktree) ?? last?.worktree ?? null,
      at,
      stopped: ended ? at : (last?.stopped ?? 0),
    });
  }
  const booted = Date.now() - os.uptime() * 1000;
  const branches = lazy(() => {
    // A worktree that is detached meanwhile is still the one made for its branch.
    const made = rows.findLast(
      (row) =>
        row.type === "fanout.worktree.created" &&
        typeof row.path === "string" &&
        samePath(row.path, worktree),
    );
    return [currentBranch(worktree), made?.branch ?? null];
  });
  for (const [id, { branch, worktree: place, at, stopped }] of helpers) {
    const [lead, agent] = id.split(":");
    if (use.session === id || use.session === agent) continue;
    const sign = wholeSignOf(use.env, lead, agent);
    const isBusy =
      sign?.state === "busy" &&
      sign.pid !== null &&
      sign.at > Math.max(stopped, booted) &&
      use.now - Math.max(sign.at, at) <= BUSY_MS;
    if (!isBusy) continue;
    if (
      (place !== null && samePath(place, worktree)) ||
      (branch !== null && branches().includes(branch))
    )
      return `a helper is at work in it (${agent})`;
  }
  return null;
};
