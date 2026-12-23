// The worktree trash: one merged worktree, two cleanups, a restore and a purge
// at once, each of which can die after any step. TLA-ts runs every order.
// Source: packages/workit-core/src/core/cleanup.ts
//
// Each exported step is one git command (or one file write) of that file, and
// `Code:` names the function it stands for. Not modelled: pinned refs,
// scratch dirs and ignored files, which no other step reads.

/** How a lock is taken: in one step, or as `git worktree lock` does (#1272). */
const LOCK = "exclusive" as "exclusive" | "two-step";
/**
 * Whether a restore waits for a running cleanup to finish. The code waits only
 * while the worktree is not moved yet: the open defect in scripts/models.ts.
 */
const RESTORE_WAITS = "always" as "always" | "until-moved";

type Cleanup = "a" | "b";
type CleanupStep = "idle" | "checked" | "looked" | "locked" | "moved" | "detached" | "backed-up";

let cleanup: { a: CleanupStep; b: CleanupStep } = { a: "idle", b: "idle" };
let restore: "idle" | "back" | "revived" | "attached" = "idle";
let purge: "idle" | "judged" = "idle";

/** Where the worktree is; `gone` once purged. */
let place: "home" | "trash" | "gone" = "home";
/** The lock file, whose reason also makes the worktree a trash entry. */
let locked = false;
/** Its 14 days in the trash are over. */
let expired = false;
/** The worktree's HEAD names the branch, or holds the commit itself. */
let head: "branch" | "commit" = "branch";
let branch = true;
let backup = false;
let edited = false;
/** Restored less than a day ago. */
let restored = false;

const holds = (who: Cleanup) => cleanup[who] === "locked" || cleanup[who] === "moved";
const asleep = (who: Cleanup) => cleanup[who] === "idle" || cleanup[who] === "checked";
/** No cleanup is past its lock: MOVING_MS is longer than one takes, unless it died. */
const settled = () => asleep("a") && asleep("b");

/** Code: `keepReason` finds what the user changes in the worktree. */
export const edit = (change: boolean) => {
  if (place === "home") edited = change;
};

/** Code: `sweepWorktrees` lists the worktree and `removalCheck` lets it go. */
export const check = (who: Cleanup) => {
  if (cleanup[who] !== "idle" || place !== "home" || locked) return;
  if (edited || restored || head !== "branch") return;
  cleanup[who] = "checked";
};

/** Code: `takeLock`, the first half of a lock taken in two steps. */
export const lookForLock = (who: Cleanup) => {
  if (LOCK !== "two-step" || cleanup[who] !== "checked") return;
  cleanup[who] = locked || place !== "home" ? "idle" : "looked";
};

/** Code: `takeLock` */
export const lock = (who: Cleanup) => {
  if (cleanup[who] !== (LOCK === "two-step" ? "looked" : "checked")) return;
  if (LOCK === "exclusive" && (locked || place !== "home")) {
    cleanup[who] = "idle";
    return;
  }
  locked = true;
  expired = false;
  cleanup[who] = "locked";
};

/** Code: `trashWorktree` moves the worktree to the trash. */
export const move = (who: Cleanup) => {
  if (cleanup[who] !== "locked" || place !== "home") return;
  place = "trash";
  cleanup[who] = "moved";
};

/** Code: `trashWorktree` detaches HEAD; where the worktree is away again it stops. */
export const detach = (who: Cleanup) => {
  if (cleanup[who] !== "moved") return;
  if (place === "trash") head = "commit";
  cleanup[who] = place === "trash" ? "detached" : "idle";
};

/** Code: `trashWorktree` moves the worktree back after a step that failed. */
export const moveBack = (who: Cleanup) => {
  if (cleanup[who] !== "moved" || place !== "trash") return;
  place = "home";
  cleanup[who] = "locked";
};

/** Code: `trashWorktree` unlocks the worktree it could not move. */
export const unlock = (who: Cleanup) => {
  if (cleanup[who] !== "locked") return;
  locked = false;
  cleanup[who] = "idle";
};

/** Code: `backupBranch`, once no worktree is on the branch. */
export const backUpBranch = (who: Cleanup) => {
  if (cleanup[who] !== "detached") return;
  if (!branch || head === "branch") {
    cleanup[who] = "idle";
    return;
  }
  backup = true;
  cleanup[who] = "backed-up";
};

/** Code: `deleteBranch`; git refuses a branch that is checked out. */
export const dropBranch = (who: Cleanup) => {
  if (cleanup[who] !== "backed-up") return;
  if (head !== "branch") branch = false;
  cleanup[who] = "idle";
};

/** Code: `restoreTrash` moves the worktree back, or finds it was never moved. */
export const restoreMove = () => {
  if (restore !== "idle" || !locked || place === "gone") return;
  if ((RESTORE_WAITS === "always" || place === "home") && !settled()) return;
  place = "home";
  restore = "back";
};

/** Code: `reviveBranch` makes the branch again and drops its backup. */
export const restoreBranch = () => {
  if (restore !== "back") return;
  branch = true;
  backup = false;
  restore = "revived";
};

/** Code: `restoreBranchOf` puts HEAD back on the branch. */
export const restoreHead = () => {
  if (restore !== "revived") return;
  head = "branch";
  restore = "attached";
};

/** Code: `restoreTrash` marks the worktree restored, then unlocks it. */
export const restoreUnlock = () => {
  if (restore !== "attached") return;
  restored = true;
  locked = false;
  restore = "idle";
};

/** Code: `purgeHold` lets an expired trash entry go. */
export const judgePurge = () => {
  if (purge !== "idle" || !locked || !expired || place !== "trash") return;
  if (head === "commit" && !edited) purge = "judged";
};

/** Code: `purgeTrash` removes the worktree for good; git refuses one that is away. */
export const purgeWorktree = () => {
  if (purge !== "judged") return;
  if (place === "trash") {
    place = "gone";
    locked = false;
  }
  purge = "idle";
};

/** Code: `purgeTrash` deletes the backup ref of a deleted branch. */
export const purgeBackup = () => {
  if (expired) backup = false;
};

/** Code: `restoredHold` and `purgeTrash` read the clock; no command runs for days. */
export const daysPass = () => {
  if (cleanup.a !== "idle" || cleanup.b !== "idle") return;
  if (restore !== "idle" || purge !== "idle" || place === "gone") return;
  restored = false;
  expired = locked;
};

/** Code: `trashWorktree` or `restoreTrash` or `purgeTrash` dies after any step. */
export const crash = (who: Cleanup | "restore" | "purge") => {
  if (who === "restore") restore = "idle";
  else if (who === "purge") purge = "idle";
  else cleanup[who] = "idle";
};

/** Two cleanups never move one worktree. */
export const oneHolder = () => !(holds("a") && holds("b"));

/** What is in the trash is still listed there, so a restore finds it. */
export const trashIsListed = () => place !== "trash" || locked;

/** Until the purge, a ref or a detached HEAD keeps the commit. */
export const commitIsKept = () => place === "gone" || branch || backup || head === "commit";

/** Only an expired worktree without changes is deleted. */
export const onlyExpiredGoes = () => place !== "gone" || (expired && !edited);
