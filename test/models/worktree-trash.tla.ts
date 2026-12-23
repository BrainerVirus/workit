// The worktree trash: one merged worktree and its branch, two cleanups, a
// restore, a purge and the user at once. Each command can die after any step.
// TLA-ts runs every order.
// scripts/models.ts lists the code it copies.
//
// Each exported step is one git command or file write of that code, and
// `Code:` names the function it stands for. The constants are what the code
// does; scripts/models.ts sets each to a bug that the model must find.
// Not modelled: pinned refs, scratch dirs, ignored files, other sessions, a
// trash that is not mounted, a commit made while a cleanup runs, and two
// cleanups that delete a branch without a trash entry at once: no claim covers
// that, so a restore of the branch in between is lost.

/** Who claims the worktree before it works on it (`claimWorktree`). */
const CLAIMS = "all" as "all" | "no cleanup" | "no restore";
/** A dead owner's claim is followed by one that only one process can create. */
const TAKE_OVER = "one" as "one" | "whoever saw it";
/** `git worktree lock` looks for a lock, then writes one (#1272). */
const LOCK = "one step" as "one step" | "two steps";
const BACKUP = "first" as "first" | "never";
const BACKUP_KEPT = "its days" as "its days" | "until any purge";
const PURGE_READS = "changes" as "changes" | "only the age";
const RESTORE_READS = "the record" as "the record" | "nothing";
const RESTORE_UNLOCKS = "last" as "last" | "first";

type Who = "a" | "b";
type Step =
  | "idle"
  | "checked"
  | "claimed"
  | "looked"
  | "locked"
  | "moved"
  | "detached"
  | "backed up";

let cleanup = { a: "idle", b: "idle" } as Record<Who, Step>;
let restore = "idle" as "idle" | "claimed" | "back" | "revived" | "attached";
let purge = "idle" as "idle" | "judged" | "deleting";
let claim = "free" as "free" | "held" | "dead";
/** Only where a take-over is two steps: the cleanup found the owner dead, and takes it over next. */
let sawDead = { a: false, b: false };

/** Where the worktree is; `gone` once purged. */
let place = "home" as "home" | "trash" | "gone";
/** The lock file, whose reason makes the worktree a registered trash entry. */
let locked = false;
/** Since the lock: under a day, long enough for the size limit, or all its days. */
let age = "fresh" as "fresh" | "a day" | "expired";
/** A purge began to delete the tree. */
let purging = false;
/** The worktree's HEAD names the branch, or holds the commit itself. */
let head = "branch" as "branch" | "commit";
let branch = true;
/** The newest backup ref. */
let backup = "none" as "none" | "fresh" | "expired";
/** The user changed or keeps it. */
let wanted = false;
/** Restored less than a day ago. */
let restored = false;

const other = (who: Who): Who => (who === "a" ? "b" : "a");
const mayClaim = () => claim !== "held";
const release = (who: Who) => {
  if (CLAIMS !== "no cleanup" && place !== "gone") claim = "free";
  cleanup[who] = "idle";
};
/** Code: `claimWorktree`; whether the cleanup has the claim now. */
const take = (who: Who): boolean => {
  if (CLAIMS === "no cleanup") return true;
  const saw = sawDead[who];
  sawDead[who] = TAKE_OVER === "whoever saw it" && claim === "dead" && !saw;
  if (sawDead[who] || (claim === "held" && !saw)) return false;
  claim = "held";
  return true;
};

/**
 * Code: `keepReason` finds a change, `keptBy` a keep. Neither comes once a
 * purge began: what it left of a tree cannot tell a change.
 */
export const want = (it: boolean) => {
  if (place !== "gone" && purge === "idle" && !purging) wanted = it;
};

/** Code: `sweepWorktrees` lists the worktree and `removalCheck` lets it go. */
export const check = (who: Who) => {
  if (cleanup[who] !== "idle" || place !== "home" || locked) return;
  if (wanted || restored || head !== "branch") return;
  cleanup[who] = "checked";
};

/** Code: `trashWorktree` claims the worktree. */
export const claimToTrash = (who: Who) => {
  if (cleanup[who] !== "checked") return;
  if (take(who)) cleanup[who] = "claimed";
};

/** Code: `takeLock`, or the first half of one that takes two steps. */
export const lock = (who: Who) => {
  if (cleanup[who] !== "claimed") return;
  if (locked || place !== "home") release(who);
  else if (LOCK === "two steps") cleanup[who] = "looked";
  else {
    locked = true;
    age = "fresh";
    cleanup[who] = "locked";
  }
};

/** Code: `takeLock`, the second half where it takes two steps. */
export const writeLock = (who: Who) => {
  if (cleanup[who] !== "looked") return;
  locked = true;
  age = "fresh";
  cleanup[who] = "locked";
};

/** Code: `moveToTrash` moves the worktree beside the others. */
export const move = (who: Who) => {
  if (cleanup[who] !== "locked" || place !== "home") return;
  place = "trash";
  cleanup[who] = "moved";
};

/** Code: `detachTrashed` */
export const detach = (who: Who) => {
  if (cleanup[who] !== "moved" || place !== "trash") return;
  head = "commit";
  cleanup[who] = "detached";
};

/** Code: `moveToTrash` moves the worktree back after a step that failed. */
export const moveBack = (who: Who) => {
  if (cleanup[who] !== "moved" || place !== "trash") return;
  place = "home";
  cleanup[who] = "locked";
};

/** Code: `moveToTrash` unlocks what it could not move, and `trashWorktree` lets go. */
export const unlock = (who: Who) => {
  if (cleanup[who] !== "locked") return;
  locked = false;
  release(who);
};

/** Code: `trashWorktree` lets go of the worktree it trashed. */
export const letGo = (who: Who) => {
  if (cleanup[who] === "detached") release(who);
};

/** Code: `finishTrash` detaches, under a claim, what a dead cleanup left on its branch. */
export const finish = () => {
  if (!mayClaim() || !locked || place !== "trash" || head !== "branch" || !branch) return;
  head = "commit";
  claim = "free";
};

/**
 * Code: `dropRef` claims the branch's trash entry, sees that no worktree is on
 * the branch, and makes the backup (`backupBranch`). `sweepBranches` and later
 * cleanups delete a branch too, so it need not be this one's own worktree.
 */
export const backUpBranch = (who: Who) => {
  if (cleanup[who] !== "idle" || !branch) return;
  if (place === "gone" ? cleanup[other(who)] === "backed up" : head === "branch") return;
  if (place !== "gone" && !take(who)) return;
  if (BACKUP === "first") backup = "fresh";
  cleanup[who] = "backed up";
};

/** Code: `cleanMergedBranch` deletes with `update-ref -d`, which git never refuses. */
export const dropBranch = (who: Who) => {
  if (cleanup[who] !== "backed up") return;
  branch = false;
  release(who);
};

/** Code: `restoreTrash` claims the entry and `restoreEntry` reads its record. */
export const restoreClaim = () => {
  if (restore !== "idle" || !locked || place === "gone") return;
  if (purging && RESTORE_READS === "the record") return;
  if (CLAIMS !== "no restore") {
    if (!mayClaim()) return;
    claim = "held";
  }
  if (RESTORE_UNLOCKS === "first") locked = false;
  restore = "claimed";
};

/** Code: `restoreEntry` moves the worktree back, or finds it was never moved. */
export const restoreMove = () => {
  if (restore !== "claimed") return;
  if (place === "gone") {
    restore = "idle";
    return;
  }
  place = "home";
  restore = "back";
};

/** Code: `reviveBranch`: a branch that is there keeps its backup. */
export const restoreBranch = () => {
  if (restore !== "back") return;
  if (!branch) {
    branch = true;
    backup = "none";
  }
  restore = "revived";
};

/** Code: `restoreBranchOf` puts HEAD back on the branch. */
export const restoreHead = () => {
  if (restore !== "revived") return;
  head = "branch";
  restore = "attached";
};

/** Code: `restoreEntry` marks the worktree restored and unlocks it. */
export const restoreUnlock = () => {
  if (restore !== "attached") return;
  restored = true;
  locked = false;
  if (CLAIMS !== "no restore") claim = "free";
  restore = "idle";
};

/** Code: `restoreTrash` brings back a branch alone, by `reviveBranch`. */
export const restoreOnlyBranch = () => {
  if (restore !== "idle" || place !== "gone" || branch || backup === "none") return;
  branch = true;
  backup = "none";
};

/** Code: `purgeEntry` claims the entry and `purgeHold` lets it go: expired, or oldest over the size limit. */
export const purgeClaim = () => {
  if (purge !== "idle" || !mayClaim() || !locked || place !== "trash") return;
  if ((!purging && age === "fresh") || (head === "branch" && !branch)) return;
  if (wanted && PURGE_READS === "changes") return;
  claim = "held";
  purge = "judged";
};

/** Code: `purgeEntry` records that it deletes (`writeRecord`), before the first file goes. */
export const purgeMark = () => {
  if (purge !== "judged") return;
  if (place === "trash") purging = true;
  purge = "deleting";
};

/** Code: `purgeEntry` removes what is left; git refuses a path that is no worktree. */
export const purgeDelete = () => {
  if (purge !== "deleting") return;
  if (place === "trash") {
    place = "gone";
    locked = false;
    purging = false;
  }
  claim = "free";
  purge = "idle";
};

/** Code: `purgeTrash` deletes an expired backup ref, unless an entry that stays was on the branch. */
export const purgeBackup = () => {
  if (BACKUP_KEPT === "until any purge") backup = "none";
  if (backup === "expired" && !(locked && place !== "gone")) backup = "none";
};

/** Code: `emptyTrash`: the user takes everything for expired, at any time. */
export const emptyNow = () => {
  if (purge !== "idle" || !(locked || place === "gone")) return;
  age = "expired";
  if (backup === "fresh") backup = "expired";
};

/**
 * Code: `restoredHold` and `purgeTrash` read the clock; no command runs for a
 * day. A backup is older than the entry only while its branch is still there.
 */
export const timePasses = (of: "entry" | "backup") => {
  if (cleanup.a !== "idle" || cleanup.b !== "idle") return;
  if (restore !== "idle" || purge !== "idle") return;
  restored = false;
  if (of === "entry") age = age === "fresh" ? "a day" : "expired";
  else if (backup === "fresh" && (branch || age === "expired")) backup = "expired";
};

const claims = (who: Who) =>
  CLAIMS !== "no cleanup" &&
  place !== "gone" &&
  cleanup[who] !== "idle" &&
  cleanup[who] !== "checked";

/** Code: `claimWorktree`: a command that dies after any step leaves its claim behind. */
export const die = (who: Who | "restore" | "purge") => {
  if (who === "restore") {
    if (restore !== "idle" && CLAIMS !== "no restore") claim = "dead";
    restore = "idle";
  } else if (who === "purge") {
    if (purge !== "idle") claim = "dead";
    purge = "idle";
  } else {
    if (claims(who)) claim = "dead";
    cleanup[who] = "idle";
    sawDead[who] = false;
  }
};

const works = (who: Who) =>
  cleanup[who] !== "idle" &&
  cleanup[who] !== "checked" &&
  cleanup[who] !== "claimed" &&
  cleanup[who] !== "looked";
const restores = () => restore !== "idle" && restore !== "claimed";
const purges = () => purge === "deleting";

const moves = (who: Who) => works(who) && cleanup[who] !== "backed up";
/** Two cleanups never move one worktree. */
export const oneCleanup = () => !moves("a") || !moves("b");

/** A cleanup, a restore and a purge never work on it at once. */
export const oneAtWork = () => {
  if (place === "gone") return true;
  if (works("a") || works("b")) return !restores() && !purges();
  return !restores() || !purges();
};

/** What is in the trash is a registered entry, so a restore finds it. */
export const trashIsListed = () => place !== "trash" || locked;

/** Until its days are over, the user can find the commit: by branch, backup or trash entry. */
export const commitIsKept = () =>
  branch ||
  backup !== "none" ||
  (locked && place !== "gone" && head === "commit") ||
  (place === "gone" && age === "expired");

/** A worktree the user changed or keeps, or trashed today, is never deleted. */
export const onlyDueGoes = () => place !== "gone" || (!wanted && age !== "fresh");

/** A restore never brings back a tree that a purge began to delete. */
export const restoredIsWhole = () => place !== "home" || !purging;
