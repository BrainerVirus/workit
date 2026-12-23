// The worktree trash: one merged worktree on its branch, two cleanups, a
// restore, a purge and the user at once; each command can die after any step.
// scripts/models.ts lists the code this copies, and what each constant breaks.
//
// A step is one git command or file write; a read is in the same step as its
// write only when both are under one claim. A claim that covers a single write
// is in that write's step, and a release in the step before it. `Code:` names
// the function.
//
// Not modelled:
// - pinned refs
// - scratch dirs
// - ignored files
// - other sessions
// - the 24 hours in which no cleanup checks a restored worktree: here one may at once
// - an unmounted trash
// - a second trash entry
// - detached landed worktrees whose tip only a backup ref holds
// - the size pass's byte counts
// - a keep, a change of the files, a checkout or a rebase after the claim

/** The user does one thing, so a search for each finds all that one for any finds. */
const USER = "does any" as
  | "does any"
  | "does nothing"
  | "changes files"
  | "commits"
  | "keeps the worktree"
  | "keeps the branch";
const CLAIMS = "all" as "all" | "no cleanup" | "no restore";
const BRANCH_CLAIM = "one per branch" as "one per branch" | "none";
const TAKE_OVER = "one" as "one" | "whoever saw it";
const LOCK = "one step" as "one step" | "two steps";
const DELETE_BY = "tip" as "tip" | "name";
const RESTORE_HOLD = "a week" as "a week" | "none";
const BACKUP = "first" as "first" | "never";
const BACKUP_AGE = "its days" as "its days" | "any";
const BACKUP_KEEPS = "under the claim" as "under the claim" | "never read";
const PURGE_KEEPS = "under the claim" as "under the claim" | "before the claim";
const PURGE_READS = "changes" as "changes" | "only the age";
const MARK = "written whole" as "written whole" | "in two steps";
const RESTORE_READS = "the record" as "the record" | "nothing";
const RESTORE_UNLOCKS = "last" as "last" | "first";

/** Two cleanups alike: the one that is alone is always "a", which saves half the search. */
type Who = "a" | "b";
type Claim = "free" | "held" | "dead";
type Step =
  | "idle"
  | "checked"
  | "claimed"
  | "looked"
  | "locked"
  | "moved"
  | "detached"
  | "judged"
  | "has tree"
  | "no tree"
  | "has both"
  | "has branch"
  | "backed up both"
  | "backed up branch";

let cleanup = { a: "idle", b: "idle" } as Record<Who, Step>;
/** Where a take-over is two steps: the cleanup saw a dead owner, and takes over next. */
let sawDead = { a: false, b: false };
/** A restore of the worktree, or of the branch `alone`. */
let restore = "idle" as
  | "idle"
  | "has tree"
  | "has both"
  | "back"
  | "marking"
  | "marked"
  | "created"
  | "revived"
  | "attached"
  | "alone read"
  | "alone"
  | "alone marking"
  | "alone marked"
  | "alone created";
let purge = "idle" as "idle" | "read" | "claimed" | "deleting";
/** The backup refs a purge listed. */
let listed = "none" as "none" | "fresh" | "older" | "expired";
/** The entry that purge listed with them. */
let listedEntry = false;
let treeClaim = "free" as Claim;
let branchClaim = "free" as Claim;

let place = "home" as "home" | "trash" | "gone";
/** The lock file, whose reason makes the worktree a trash entry. */
let locked = false;
/** How long it is in the trash. */
let age = "fresh" as "fresh" | "a day" | "expired";
/** The record says that a purge began to delete the tree. */
let purging = false;
/** What the worktree's HEAD names. */
let head = "branch" as "branch" | "commit";
let branch = true;
/** The newest backup ref of the branch, which has the day in its name: today's, an earlier one's or one whose days are over. */
let backup = "none" as "none" | "fresh" | "older" | "expired";
/** The restore mark of the branch: `made` until the branch is there, `half` of one, or `lost` though the branch is back. */
let mark = "none" as "none" | "half" | "made" | "kept" | "lost";
/** A purge read a mark that is no whole one. */
let readHalf = false;
/** The one thing the user does meanwhile. */
let user = "nothing" as
  | "nothing"
  | "changes files"
  | "commits"
  | "keeps the worktree"
  | "keeps the branch";

const entry = () => locked && place !== "gone";
const onBranch = () => head === "branch" && place !== "gone";

const hasTree = (step: Step) =>
  step === "claimed" ||
  step === "looked" ||
  step === "locked" ||
  step === "moved" ||
  step === "detached" ||
  step === "has tree" ||
  step === "has both" ||
  step === "backed up both";
const hasBranch = (step: Step) =>
  step === "has both" ||
  step === "has branch" ||
  step === "backed up both" ||
  step === "backed up branch";

/** Code: `claimIn`; whether the cleanup has the claim now. */
const mayTake = (who: Who, claim: Claim): boolean => {
  const saw = sawDead[who];
  sawDead[who] = TAKE_OVER === "whoever saw it" && claim === "dead" && !saw;
  return !sawDead[who] && (claim !== "held" || saw);
};
/** Code: `classifyLockOwner`: the claim of a dead owner is as good as none, taken over in one step. */
const dead = (): Claim => (TAKE_OVER === "one" ? "free" : "dead");
/** The cleanup goes on without its claims, or ends. */
const end = (who: Who, left: Claim, next: "idle" | "judged" = "idle") => {
  if (hasTree(cleanup[who]) && CLAIMS !== "no cleanup" && place !== "gone") treeClaim = left;
  if (hasBranch(cleanup[who]) && BRANCH_CLAIM !== "none") branchClaim = left;
  cleanup[who] = next;
  sawDead[who] = false;
  if (cleanup.a === "idle") {
    cleanup = { a: cleanup.b, b: "idle" };
    sawDead = { a: sawDead.b, b: false };
  }
};

/** The branch has a commit that no cleanup judged. */
const newer = () => user === "commits";
const mayDo = (what: "changes files" | "commits" | "keeps the worktree" | "keeps the branch") =>
  user === "nothing" && (USER === "does any" || USER === what);
const kept = () => user === "keeps the worktree" || user === "keeps the branch";

/** Code: `keepReason` reads what the user changes in the worktree. */
export const change = () => {
  if (!mayDo("changes files") || place === "gone" || purging) return;
  if (purge !== "claimed" && purge !== "deleting") user = "changes files";
};

/** No cleanup may delete the branch any more, so its mark and its backup decide nothing. */
const onlyBranch = () => {
  mark = "none";
  backup = "none";
  listed = "none";
  listedEntry = false;
};

/** Code: `readKeeps` reads the user's keeps; one is recorded under the claims of what it names. */
export const want = (what: "keeps the worktree" | "keeps the branch") => {
  if (!mayDo(what) || purging || (place !== "gone" && treeClaim === "held")) return;
  if (what === "keeps the worktree" ? place === "gone" : branchClaim === "held") return;
  if (!branch && backup === "none" && !entry()) return;
  user = what;
  if (what === "keeps the branch" && branch) onlyBranch();
};

/** Code: `movedFrom` finds a commit made after the cleanup judged the branch. */
export const commit = () => {
  if (!mayDo("commits") || !branch) return;
  user = "commits";
  onlyBranch();
};

const mayStart = (who: Who) => cleanup[who] === "idle" && (who === "a" || cleanup.a !== "idle");

/** Code: `removalCheck` */
export const check = (who: Who) => {
  if (!mayStart(who) || place !== "home" || locked || head !== "branch") return;
  if (user !== "nothing" || !branch) return;
  cleanup[who] = "checked";
};

/** Code: `trashWorktree` claims the worktree. */
export const claimTree = (who: Who) => {
  if (cleanup[who] !== "checked") return;
  if (place === "gone") end(who, "free");
  else if (CLAIMS === "no cleanup") cleanup[who] = "claimed";
  else if (mayTake(who, treeClaim)) {
    treeClaim = "held";
    cleanup[who] = "claimed";
  }
};

/** Code: `takeLock`, or the first half of one that takes two steps. */
export const lock = (who: Who) => {
  if (cleanup[who] !== "claimed") return;
  if (locked || place !== "home" || kept()) end(who, "free");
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

/** Code: `moveToTrash` */
export const move = (who: Who) => {
  if (cleanup[who] !== "locked" || place !== "home") return;
  place = "trash";
  cleanup[who] = "moved";
};

/** Code: `detachTrashed`, from the judged commit only. */
export const detach = (who: Who) => {
  if (cleanup[who] !== "moved" || place !== "trash" || newer()) return;
  head = "commit";
  cleanup[who] = "detached";
};

/** Code: `moveToTrash` moves the worktree back after a step that failed. */
export const moveBack = (who: Who) => {
  if (cleanup[who] !== "moved" || place !== "trash") return;
  place = "home";
  age = "fresh";
  cleanup[who] = "locked";
};

/** Code: `moveToTrash` unlocks what it could not move. */
export const unlock = (who: Who) => {
  if (cleanup[who] !== "locked") return;
  locked = false;
  end(who, "free");
};

/** Code: `trashWorktree` releases its claim; its branch is next. */
export const letGo = (who: Who) => {
  if (cleanup[who] !== "detached") return;
  end(who, "free", "judged");
};

/** Code: `finishTrash` */
export const finish = () => {
  if (treeClaim === "held" || !entry() || place !== "trash" || !onBranch()) return;
  if (branch && !newer()) head = "commit";
};

/** Code: `sweepBranches` judges the branch at its tip. */
export const judgeBranch = (who: Who) => {
  if (!mayStart(who) || !branch || newer() || onBranch()) return;
  if (user !== "keeps the branch") cleanup[who] = "judged";
};

/** Code: `dropRef` lists no trash entry of the branch. */
export const listNone = (who: Who) => {
  if (cleanup[who] === "judged" && !entry()) cleanup[who] = "no tree";
};

/** Code: `dropRef` claims the entry it listed. */
export const claimEntry = (who: Who) => {
  if (cleanup[who] !== "judged" || !entry()) return;
  if (CLAIMS === "no cleanup") cleanup[who] = "has tree";
  else if (mayTake(who, treeClaim)) {
    treeClaim = "held";
    cleanup[who] = "has tree";
  }
};

/** Code: `underBranch`, for `dropRef`. */
export const claimBranch = (who: Who) => {
  if (cleanup[who] !== "has tree" && cleanup[who] !== "no tree") return;
  if (BRANCH_CLAIM !== "none") {
    if (!mayTake(who, branchClaim)) return;
    branchClaim = "held";
  }
  cleanup[who] = cleanup[who] === "has tree" ? "has both" : "has branch";
};

/** The refs a purge listed are not the newest any more, and only that one counts here. */
const forgetList = () => {
  if (listed === "fresh") return;
  listed = "none";
  listedEntry = false;
};

/** Code: `backupBranch`, once `dropRef` found nothing that keeps the branch. */
export const backUp = (who: Who) => {
  if (cleanup[who] !== "has both" && cleanup[who] !== "has branch") return;
  const moved = !branch || (newer() && DELETE_BY === "tip");
  const held = (mark === "made" || mark === "kept") && RESTORE_HOLD === "a week";
  if (moved || held || onBranch() || user === "keeps the branch") {
    end(who, "free");
    return;
  }
  if (BACKUP === "first") {
    backup = "fresh";
    forgetList();
  }
  cleanup[who] = cleanup[who] === "has both" ? "backed up both" : "backed up branch";
};

/** Code: `dropRef` deletes the branch at the judged tip. */
export const drop = (who: Who) => {
  if (cleanup[who] !== "backed up both" && cleanup[who] !== "backed up branch") return;
  if (!newer() || DELETE_BY === "name") branch = false;
  // Without the branch nobody makes today's again.
  if (!branch && backup === "fresh") backup = "older";
  if (!branch && listed === "fresh") listed = "older";
  end(who, "free");
};

/** Code: `restoreTrash` claims the entry's worktree. */
export const restoreClaim = () => {
  if (restore !== "idle" || !entry()) return;
  if (CLAIMS === "no restore") {
    if (purging) return;
  } else {
    if (treeClaim === "held") return;
    treeClaim = "held";
  }
  restore = "has tree";
};

const endRestore = (left: Claim) => {
  const alone =
    restore === "alone" ||
    restore === "alone marking" ||
    restore === "alone marked" ||
    restore === "alone created";
  if (CLAIMS !== "no restore" && restore !== "idle" && restore !== "alone read") {
    if (!alone && place !== "gone") treeClaim = left;
    if (restore !== "has tree" && BRANCH_CLAIM !== "none") branchClaim = left;
  }
  restore = "idle";
};

/** Code: `restoreTrash` claims the branch too, by `underBranch`. */
export const restoreClaimBranch = () => {
  if (restore !== "has tree") return;
  if (CLAIMS !== "no restore" && BRANCH_CLAIM !== "none") {
    if (branchClaim === "held") {
      endRestore("free");
      return;
    }
    branchClaim = "held";
  }
  restore = "has both";
};

/** Code: `restoreEntry` moves the worktree back, unless its record says that a purge began. */
export const restoreMove = () => {
  if (restore !== "has both") return;
  if (!entry() || (purging && RESTORE_READS === "the record" && CLAIMS !== "no restore")) {
    endRestore("free");
    return;
  }
  if (RESTORE_UNLOCKS === "first" && place === "trash" && locked) {
    locked = false;
    return;
  }
  place = "home";
  age = "fresh";
  restore = "back";
  // This entry never goes any more, so the purge that listed it deletes no backup.
  if (listedEntry) listed = "none";
  listedEntry = false;
};

/** The mark is there, and with it what a restore of an existing branch does. */
const marked = () => {
  const alone = restore === "alone" || restore === "alone marking";
  if (branch) mark = mark === "none" ? "lost" : "kept";
  else if (mark !== "none") mark = "made";
  if (!branch) restore = alone ? "alone marked" : "marked";
  else if (alone) endRestore("free");
  else restore = "revived";
};

/** Code: `reviveBranch` writes the mark, unless the branch is at another commit. */
export const restoreMark = () => {
  if (restore !== "back" && restore !== "alone") return;
  if (branch && newer()) {
    if (restore === "back") restore = "attached";
    else endRestore("free");
    return;
  }
  mark = "half";
  if (MARK === "written whole") marked();
  else restore = restore === "back" ? "marking" : "alone marking";
};

/** Code: `reviveBranch`, the text of a mark that takes two steps. */
export const restoreMarkText = () => {
  if (restore === "marking" || restore === "alone marking") marked();
};

/** Code: `reviveBranch` makes the branch again. */
export const restoreBranch = () => {
  if (restore !== "marked" && restore !== "alone marked") return;
  branch = true;
  mark = mark === "none" ? "lost" : "kept";
  restore = restore === "marked" ? "created" : "alone created";
};

/** Code: `reviveBranch` drops the backups of a branch it made. */
export const restoreForget = () => {
  if (restore !== "created" && restore !== "alone created") return;
  backup = "none";
  forgetList();
  if (restore === "created") restore = "revived";
  else endRestore("free");
};

/** Code: `restoreBranchOf` puts HEAD back on the branch. */
export const restoreHead = () => {
  if (restore !== "revived") return;
  head = "branch";
  restore = "attached";
};

/** Code: `restoreEntry` unlocks the worktree. */
export const restoreUnlock = () => {
  if (restore !== "attached") return;
  locked = false;
  endRestore("free");
};

/** Code: `restoreTrash` finds only the backup of a branch that is gone. */
export const restoreRead = () => {
  if (restore === "idle" && !entry() && !branch && backup !== "none") restore = "alone read";
};

/** Code: `underBranch`, for a branch that `restoreTrash` brings back alone. */
export const restoreAlone = () => {
  if (restore !== "alone read") return;
  if (CLAIMS !== "no restore" && BRANCH_CLAIM !== "none") {
    if (branchClaim === "held") return;
    branchClaim = "held";
  }
  restore = "alone";
};

/** Code: `readMark`, before any claim: a whole mark names the branch to claim, which here is the only one. */
export const tidyRead = () => {
  if (mark === "half") readHalf = true;
};

/** Code: `tidyBranchClaims` reads the mark again under the claim, and removes one that holds nothing. */
export const tidyMark = () => {
  if (BRANCH_CLAIM !== "none" && branchClaim === "held") return;
  if ((mark === "made" || mark === "kept") && !branch) mark = "none";
};

/** Code: `tidyBranchClaims` removes a mark it could not read, where marks take two steps. */
export const tidyHalf = () => {
  if (!readHalf) return;
  mark = mark === "kept" ? "lost" : "none";
  readHalf = false;
};

/** Code: `purgeTrash` reads the keeps, where that comes before the claim. */
export const purgeRead = () => {
  if (PURGE_KEEPS === "before the claim" && purge === "idle" && !kept()) purge = "read";
};

/** Code: `purgeEntry` claims the entry and reads what `purgeHold` and the keeps say. */
export const purgeClaim = () => {
  if (purge !== (PURGE_KEEPS === "before the claim" ? "read" : "idle")) return;
  if (treeClaim === "held" || !entry() || place !== "trash") return;
  if ((!purging && age === "fresh") || (onBranch() && (!branch || newer()))) return;
  if (PURGE_KEEPS === "under the claim" && kept()) return;
  if (user === "changes files" && !purging && PURGE_READS === "changes") return;
  treeClaim = "held";
  purge = "claimed";
};

/** Code: `writeRecord`, before the first file goes. */
export const purgeMark = () => {
  if (purge !== "claimed") return;
  if (place === "trash") purging = true;
  purge = "deleting";
};

/** Code: `purgeEntry` removes the worktree; git refuses a path that is none. */
export const purgeDelete = () => {
  if (purge !== "deleting") return;
  if (place === "trash") {
    place = "gone";
    locked = false;
    purging = false;
  }
  treeClaim = "free";
  purge = "idle";
};

/** Code: `purgeTrash` lists the expired backups of branches that no entry was on. */
export const listBackups = () => {
  if (listed !== "none" || entry() || backup === "none") return;
  if (backup === "expired" || BACKUP_AGE === "any") listed = backup;
};

/** Code: `emptyTrash`: for the user, everything in the trash has expired. */
export const emptyNow = () => {
  if (listed !== "none") return;
  if (place !== "home") age = "expired";
  listed = backup;
  listedEntry = backup !== "none" && entry();
};

/** Code: `purgeTrash` deletes a listed backup, unless the entry it listed stays or a keep is on the branch. */
export const purgeBackup = () => {
  if (listed === "none") return;
  if (BRANCH_CLAIM !== "none" && branchClaim === "held") return;
  const stays = listedEntry && place !== "gone";
  const keeps = user === "keeps the branch" && BACKUP_KEEPS === "under the claim";
  if (!stays && !keeps && backup === listed) backup = "none";
  listed = "none";
  listedEntry = false;
};

/** Code: `purgeTrash` and `readMark` look at the clock; no command runs for a day. */
export const timePasses = (of: "entry" | "backup" | "mark") => {
  if (cleanup.a !== "idle") return;
  if (restore !== "idle" || purge !== "idle" || listed !== "none" || readHalf) return;
  // Beside its branch an older one keeps nothing more, and a deletion makes today's.
  if (branch) backup = "none";
  else if (backup === "fresh") backup = "older";
  if (of === "mark") mark = "none";
  else if (of === "backup") {
    if (backup === "older" && age === "expired") backup = "expired";
  } else if (place !== "home") age = age === "fresh" ? "a day" : "expired";
};

/** Code: `claimIn`: whoever dies leaves its claims behind. */
export const die = (who: Who | "restore" | "purge") => {
  if (who === "restore") endRestore(dead());
  else if (who === "purge") {
    readHalf = false;
    if (purge === "claimed" || purge === "deleting") treeClaim = dead();
    purge = "idle";
  } else end(who, dead());
};

const moves = (step: Step) => step === "locked" || step === "moved" || step === "detached";
/** Two cleanups never move one worktree. */
export const oneCleanup = () => !moves(cleanup.a) || !moves(cleanup.b);

const restores = () =>
  restore === "back" ||
  restore === "marking" ||
  restore === "marked" ||
  restore === "created" ||
  restore === "revived" ||
  restore === "attached";
const purges = () => purge === "deleting" && place !== "gone";
/** A cleanup, a restore and a purge never work on it at once. */
export const oneAtWork = () => {
  if (moves(cleanup.a) || moves(cleanup.b)) return !restores() && !purges();
  return !restores() || !purges();
};

/** What is in the trash is a registered entry, so a restore finds it. */
export const trashIsListed = () => place !== "trash" || locked;

/** A commit is on its branch, in a backup or in a trash entry until its days there are over. */
export const commitIsKept = () =>
  branch ||
  (!newer() && (backup !== "none" || (entry() && head === "commit"))) ||
  (!newer() && place === "gone" && age === "expired");

/** What the user keeps by its branch has no last day. */
export const keptIsKept = () =>
  user !== "keeps the branch" || branch || backup !== "none" || (entry() && head === "commit");

/** A branch that a restore brought back stays. */
export const restoredStays = () => (mark !== "kept" && mark !== "lost") || branch;

/** No purge deletes a worktree that is changed, kept or trashed today. */
export const onlyDueGoes = () =>
  purge !== "deleting" || !purging || (user !== "changes files" && !kept() && age !== "fresh");

/** A restore never brings back a tree that a purge began to delete. */
export const restoredIsWhole = () => place !== "home" || !purging;
