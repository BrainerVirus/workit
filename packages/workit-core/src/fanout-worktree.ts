// `workit fanout worktree create|release <slice>` (G4): deterministic worktrees
// for hosts without native worktree isolation (OpenCode, Codex).
//
// create: the slice's worktree at its planned path. A new slice starts
// detached at its planned base and gets its branch through `workit git
// branch` (core gitBranch: branch policy, release tracks); an existing branch
// (MODE: resume) is checked out as it is. It also makes the worker's scratch
// dir outside the working tree, `<state>/scratch/<repo dir>/<slice>` (0700),
// so no repo tool (Prettier, ESLint, Jest) ever scans it and no repo has to
// ignore a Workit file, and records `fanout.worktree.created`. Judges'
// probes stay in `<worktree>/.workit-scratch`, hidden from git through the
// repository's info/exclude (hooks/worktree-confine.ts).
//
// A create can be killed at any step (the install takes minutes), so it says
// whose the worktree is before there is one: a `fanout.worktree.creating` row
// with a token and the commit it starts at, and `git worktree add --lock
// --reason "workit-creating <token>"`, which git writes before the first file.
// The lock goes once `fanout.worktree.created` is recorded; until then the
// next create finishes the worktree and a release removes it.
//
// release: refuses while the worktree has uncommitted changes unless forced,
// and records its `git status` in the ledger first
// (`fanout.worktree.releasing`). Then it locks the worktree with the reason
// "workit-releasing <token>" and deletes it (removeOurs) in an order that
// keeps it provably Workit's until nothing but empty shells is left: what git
// does not track, the tracked files, git's admin dir, then the links between
// the two. `git worktree remove` would not do: when it fails half way it has
// dropped the admin dir and left a tree nobody owns. `fanout.worktree.released`
// comes last. A release that failed or was killed goes on from the lock. The
// branch is kept. Both verbs hold the slice's lock, which a killed holder does
// not keep.
//
// Nothing is deleted because of its path, its lock or its inode alone: every
// delete goes through proveOurs, again right before it. What is not proven
// Workit's stays on disk, and the command says what stands there. Release
// never removes the main checkout, the worktree the command runs in, or one
// someone else made at the path, not even with --force. A finished worktree
// also has the token in its admin dir (`.git/worktrees/<id>/workit-fanout-token`),
// which its row records with the dir's id and inode. A row from before the
// token is matched by time only, so release refuses --force for it. An empty
// directory that existed before `create` is left in place.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOST_SESSION_ID_VARS } from "./core/host-shell-vars";
import { leadOf } from "./core/procs-stamp";
import { gitBranch } from "./git/ops";
import { GIT_TIMEOUTS, gitCommonDir, pushRemoteName, resolveRef } from "./git/rev";
import type { ResolvedForge } from "./forge/resolve";
import { appendObserved, type LedgerActor } from "./ledger";
import { branchCreatedAt, detectLanding, forgeBreaker, sliceStart } from "./fanout-landed";
import { recordSliceStack } from "./fanout-stack";
import { FANOUT_TOKEN_FILE } from "./hooks/worktree-confine";
import {
  LOCKFILES,
  frozenInstall,
  frozenInstallFor,
  installCommand,
  installWorktreeDependencies,
  linkWorktreeDependencies,
  linkedFrom,
  type LinkedDependencies,
} from "./worktree-deps";
import { heldWithin, stopProcesses } from "./core/procs";
import { packedFrom } from "./core/old-notes-back";
import { handOver } from "./core/old-notes-store";
import { personStepsIn } from "./core/person-command";
import { removeTree } from "./core/remove-tree";
import {
  INSTALL_LOG,
  OWN_SCRATCH_FILES,
  SCRATCH_DIR,
  SCRATCH_OWNER_FILE,
} from "./core/scratch-names";
import { recordBranchBase } from "./core/release-tracks";
import { stateDir } from "./core/workit-paths.mjs";
import { FANOUT_DEPS_MODES, workspaceFanoutDeps, type FanoutDepsMode } from "./core/workspaces";
import {
  branchRef,
  fanoutFail,
  gitRun,
  mainCheckout,
  nulList,
  trunkRef,
  worktreeRoot,
  type FanoutError,
  type FanoutFile,
  type FanoutResult,
  type Slice,
  sliceStates,
} from "./fanout";
import { withStackLock, withStackLockSync } from "./stack";
import { createdWorktrees, fanoutRows } from "./ledger-queries";

const SLOW = GIT_TIMEOUTS.worktree;
export { SCRATCH_DIR };
const EXCLUDE_LINE = `/${SCRATCH_DIR}/`;
/** Dirty paths kept in the ledger row: it has a 4 KB line limit. */
const DIRTY_ROW_BYTES = 2000;

/** The first dirty entries that fit the row; dirtyCount keeps the total. */
function rowSample(lines: readonly string[]): string[] {
  const out: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const entry = line.slice(0, 200);
    bytes += Buffer.byteLength(entry) + 3;
    if (bytes > DIRTY_ROW_BYTES) break;
    out.push(entry);
  }
  return out;
}

export type WorktreeEntry = {
  path: string;
  head: string | null;
  /** refs/heads/<name>, or null when detached. */
  branch: string | null;
  locked: boolean;
  /** Why it is locked, or null; a worktree in the trash says so here (isTrashed). */
  lockReason: string | null;
  /** git would prune it: its directory is gone. */
  prunable: boolean;
};

const canonical = (target: string): string => {
  try {
    return fs.realpathSync.native(target);
  } catch {
    // Gone: its parent's real path still tells two spellings of it apart.
    const full = path.resolve(target);
    const parent = path.dirname(full);
    return parent === full ? full : path.join(canonical(parent), path.basename(full));
  }
};

export const samePath = (a: string, b: string): boolean => {
  const left = canonical(a);
  const right = canonical(b);
  return process.platform === "win32" || process.platform === "darwin"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
};

const inside = (child: string, parent: string): boolean => {
  const relative = path.relative(canonical(parent), canonical(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

/** How the lock reason of a worktree in cleanup's trash starts (core/cleanup.ts). */
export const TRASH_REASON = "workit-trash";
export const isTrashed = (entry: WorktreeEntry): boolean =>
  entry.lockReason?.split(" ")[0] === TRASH_REASON;

/** The worktrees in use: every registered one but those in the trash; the first is the main worktree. */
export const listWorktrees = (cwd: string): WorktreeEntry[] =>
  registeredWorktrees(cwd).filter((entry) => !isTrashed(entry));

/** `git worktree list --porcelain -z`, the trash included; the first entry is the main worktree. */
export function registeredWorktrees(cwd: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const field of gitRun(cwd, ["worktree", "list", "--porcelain", "-z"]).stdout.split("\0")) {
    if (field.startsWith("worktree ")) {
      current = {
        path: field.slice(9),
        head: null,
        branch: null,
        locked: false,
        lockReason: null,
        prunable: false,
      };
      out.push(current);
    } else if (!current) continue;
    else if (field.startsWith("HEAD ")) current.head = field.slice(5);
    else if (field.startsWith("branch ")) current.branch = field.slice(7);
    else if (field === "locked" || field.startsWith("locked ")) {
      current.locked = true;
      current.lockReason = field.slice(7) || null;
    } else if (field === "prunable" || field.startsWith("prunable ")) current.prunable = true;
  }
  return out;
}

/** The slice's worktree path: absolute since plan time; an older relative one is the main checkout's. */
export const slicePath = (cwd: string, slice: Slice): string =>
  path.isAbsolute(slice.worktree)
    ? slice.worktree
    : path.resolve(mainCheckout(cwd), slice.worktree);

/** Timestamps of the admin dir and the ledger have second granularity on some filesystems. */
const CLOCK_SLACK_MS = 2000;

type Row = Record<string, unknown> & { seq: number; at: string };

/** This slice's worktree rows at `target`, oldest first; none when the ledger cannot be read. */
function rowsAt(cwd: string, plan: FanoutFile, slice: Slice, target: string): Row[] {
  const ledger = fanoutRows(cwd, plan);
  if (!ledger.ok) return [];
  return ledger.value.filter(
    (row) =>
      String(row.type).startsWith("fanout.worktree.") &&
      row.fanout === plan.name &&
      row.slice === slice.id &&
      typeof row.path === "string" &&
      samePath(row.path, target),
  );
}

/** How the lock reason of a worktree starts while its create or its release is not finished; the token follows. */
const CREATING = "workit-creating";
const RELEASING = "workit-releasing";

/** What Workit's own lock on an admin dir says; null without one. */
function ownLock(admin: string): { word: string; token: string } | null {
  const [word, token] = readText(path.join(admin, "locked"))?.split(" ") ?? [];
  return (word === CREATING || word === RELEASING) && token ? { word, token } : null;
}

const readText = (file: string): string | null => readBytes(file)?.toString().trim() ?? null;

/** `<common>/worktrees`: where git keeps the admin dirs of linked worktrees. */
const adminRoot = (cwd: string): string => path.join(gitCommonDir(cwd) ?? cwd, "worktrees");

const namesIn = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/** The tree an admin dir belongs to, as git has it; null when the dir does not say. */
const treeOf = (admin: string): string | null => {
  const link = readText(path.join(admin, "gitdir"));
  return link ? path.dirname(path.resolve(admin, link)) : null;
};

type Proof = { ok: true; admin: string } | { ok: false; what: string; empty: boolean };

/**
 * Is what stands at `tree` the worktree Workit marked with `token`? Only when
 * all of these hold: `<tree>/.git` is a file that points to an admin dir of
 * this repository, that admin dir is locked with Workit's reason and the
 * token, and its `gitdir` points back to this tree. Everything that deletes,
 * finishes or changes a worktree asks this first, and again right before it
 * acts. `empty`: there is nothing at the path, or an empty directory; that
 * proves nothing about a tree, which may have been moved.
 */
function proveOurs(cwd: string, tree: string, token: string): Proof {
  const no = (what: string, empty = false): Proof => ({ ok: false, what, empty });
  let link: string;
  try {
    if (!fs.lstatSync(tree).isDirectory()) return no("not a directory");
    if (fs.readdirSync(tree).length === 0) return no("an empty directory", true);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    return code === "ENOENT" ? no("gone", true) : no(`not readable (${message})`);
  }
  const file = path.join(tree, ".git");
  try {
    if (!fs.lstatSync(file).isFile()) return no("a repository of its own");
    link = fs.readFileSync(file, "utf8");
  } catch {
    return no("a plain directory");
  }
  const to = /^gitdir: (.+)$/mu.exec(link)?.[1].trim();
  const admin = to ? path.resolve(tree, to) : null;
  if (!admin || !samePath(path.dirname(admin), adminRoot(cwd)))
    return no("a worktree of another repository");
  if (ownLock(admin)?.token !== token) return no("another worktree");
  const back = treeOf(admin);
  if (!back || !samePath(back, tree)) return no(`a copy of the worktree git has at ${back}`);
  return { ok: true, admin };
}

/** The admin dir git has for a worktree at `tree` under Workit's `token`, whatever stands there now. */
const registered = (cwd: string, tree: string, token: string): string | null =>
  namesIn(adminRoot(cwd))
    .map((id) => path.join(adminRoot(cwd), id))
    .find((admin) => {
      if (ownLock(admin)?.token !== token) return false;
      const back = treeOf(admin);
      // Without its `gitdir` only the lock is left: the last file removeOurs deletes.
      return back ? samePath(back, tree) : namesIn(admin).length === 1;
    }) ?? null;

/** Nothing but `.git` is left in the tree (or was ever written). */
const isBare = (tree: string): boolean => namesIn(tree).every((name) => name === ".git");

/** The files of an admin dir that only tie it to its tree: they go last. */
const LINKS = new Set(["gitdir", "locked"]);

/** What git keeps in an admin dir while an operation is under way. */
const UNDERWAY =
  /^(?:MERGE_HEAD|MERGE_AUTOSTASH|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|BISECT_START|rebase-merge|rebase-apply|sequencer)$/u;

/** The commit a detached worktree is on when no branch, tag or remote ref holds it; else null. */
function looseCommit(cwd: string, admin: string): string | null {
  const head = readText(path.join(admin, "HEAD"));
  if (!head || !/^[0-9a-f]{40,64}$/u.test(head)) return null;
  const refs = gitRun(cwd, [
    "for-each-ref",
    "--count=1",
    "--contains",
    head,
    "refs/heads",
    "refs/tags",
    "refs/remotes",
  ]);
  return refs.ok && refs.stdout.trim() ? null : head;
}

/**
 * Why git's admin dir of a tree that is not at its path must stay, or null
 * when nothing would go with it: no staged change, no commit only it reaches,
 * no operation under way, no submodule. The tree may have been moved with
 * `mv`, which nothing here can see.
 */
function adminHolds(cwd: string, admin: string): string | null {
  const names = namesIn(admin);
  const underway = names.find((name) => UNDERWAY.test(name));
  if (underway) return `an operation under way (${underway})`;
  if (namesIn(path.join(admin, "modules")).length) return "submodules";
  const loose = looseCommit(cwd, admin);
  if (loose) return `the commit ${loose.slice(0, 12)}, which is on no branch`;
  if (!names.includes("index")) return null;
  const staged = gitRun(cwd, [`--git-dir=${admin}`, "diff-index", "--cached", "--quiet", "HEAD"]);
  return staged.ok ? null : "staged changes";
}

/** Put `word` and `token` as the lock reason of `admin`; why not, or null. Never over someone else's lock. */
function setLock(admin: string, word: string, token: string): string | null {
  const file = path.join(admin, "locked");
  const own = ownLock(admin);
  if (own && own.token !== token) return "another workit command locked it";
  // Written aside first: a kill or a full disk never leaves a lock without its token.
  const next = path.join(admin, `locked.${process.pid}`);
  try {
    fs.writeFileSync(next, `${word} ${token}\n`);
    if (own) fs.renameSync(next, file);
    else
      try {
        // A link, unlike a rename, never replaces a lock taken meanwhile.
        fs.linkSync(next, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
        // No hard links on this filesystem.
        fs.copyFileSync(next, file, fs.constants.COPYFILE_EXCL);
      }
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST"
      ? "someone else locked it just now"
      : `it cannot be locked (${(error as Error).message})`;
  } finally {
    fs.rmSync(next, { force: true });
  }
}

/** Take Workit's own lock off, never another's. */
const dropLock = (admin: string, token: string): void => {
  if (ownLock(admin)?.token === token) fs.rmSync(path.join(admin, "locked"), { force: true });
};

/** What git does not track in `tree`, whole directories where it can, relative paths. */
const untracked = (tree: string, ...only: string[]): string[] =>
  nulList(gitRun(tree, ["ls-files", "-z", "--others", "--directory", ...only]).stdout);

/**
 * Delete the worktree Workit marked with `token`, tree and admin dir; null, or
 * why it stopped. The caller has decided that its content may go. The proof is
 * asked again before each delete, and the order keeps it true as long as
 * anything of worth is left, so the next run can go on:
 *
 * 1. what git does not track, while the `.gitignore` files still say so, then
 *    the tracked files (git reads those as deleted, which loses nothing);
 * 2. the admin dir but its links, the index first and HEAD last;
 * 3. `<tree>/.git`, the tree (rmdir: it goes only when it is empty), the links.
 *
 * `keep` runs before anything goes; when it throws, all of it stays. `late` is
 * asked once, before the tracked files go: why to stop there, or null.
 */
function removeOurs(
  cwd: string,
  tree: string,
  token: string,
  keep: () => void,
  late?: () => string | null,
): string | null {
  try {
    let proof = proveOurs(cwd, tree, token);
    if (!proof.ok && !proof.empty) return `${tree} is ${proof.what}`;
    const drop = (file: string | Buffer) => {
      const now = proveOurs(cwd, tree, token);
      if (!now.ok) throw new Error(`${tree} is now ${now.what}`);
      removeTree(file);
    };
    if (proof.ok) {
      keep();
      if (fs.existsSync(path.join(proof.admin, "index")))
        // Without the slash: a link goes, never what it points at.
        for (const file of untracked(tree)) drop(path.join(tree, file.replace(/\/+$/u, "")));
      const stop = late?.() ?? null;
      if (stop !== null) return stop;
      // As bytes: a name that is not UTF-8 would not be found again.
      for (const name of fs.readdirSync(tree, { encoding: "buffer" })) {
        const raw = Buffer.isBuffer(name) ? name : Buffer.from(name);
        if (!raw.equals(Buffer.from(".git")))
          drop(Buffer.concat([Buffer.from(tree + path.sep), raw]));
      }
      for (const name of inOrder(proof.admin)) drop(path.join(proof.admin, name));
      proof = proveOurs(cwd, tree, token);
      if (!proof.ok) return `${tree} is now ${proof.what}`;
      removeTree(path.join(tree, ".git"), { rm: (file) => fs.unlinkSync(file) });
    }
    if (fs.existsSync(tree)) removeTree(tree, { rm: (dir) => fs.rmdirSync(dir) });
    const admin = registered(cwd, tree, token);
    if (!admin) return null;
    const drained = (name: string) => {
      const now = proveOurs(cwd, tree, token);
      if (now.ok || !now.empty || registered(cwd, tree, token) !== admin)
        throw new Error(`${tree} is in use again`);
      removeTree(path.join(admin, name));
    };
    for (const name of inOrder(admin)) drained(name);
    for (const name of ["gitdir", "locked"]) drained(name);
    removeTree(admin, { rm: (dir) => fs.rmdirSync(dir) });
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

/** An admin dir's names but its links: the index first, HEAD last (adminHolds reads both). */
const inOrder = (admin: string): string[] => {
  const rank = (name: string) => (name === "index" ? 0 : name === "HEAD" ? 2 : 1);
  return namesIn(admin)
    .filter((name) => !LINKS.has(name))
    .toSorted((a, b) => rank(a) - rank(b));
};

/** A create or a release of this slice that did not get to its end, as its lock tells. */
type Stopped = {
  word: string;
  /** The row the token is in. */
  row: Row;
  token: string;
  admin: string;
  proof: Proof;
};

function stoppedAt(cwd: string, plan: FanoutFile, slice: Slice, target: string): Stopped | null {
  const rows = rowsAt(cwd, plan, slice, target);
  for (const row of rows.toReversed()) {
    const token = row.adminToken;
    if (typeof token !== "string") continue;
    const admin = registered(cwd, target, token);
    const lock = admin && ownLock(admin);
    if (!admin || !lock) continue;
    const proof = proveOurs(cwd, target, token);
    if (
      lock.word === CREATING &&
      rows.some((made) => isMade(made) && made.seq > creatingSeq(rows, token))
    ) {
      // Killed between its last record and the unlock: it is finished.
      if (proof.ok) dropLock(admin, token);
      return null;
    }
    return { word: lock.word, row, token, admin, proof };
  }
  return null;
}

const isMade = (row: Row): boolean => row.type === "fanout.worktree.created";
const creatingSeq = (rows: readonly Row[], token: string): number =>
  rows.findLast((row) => row.type === "fanout.worktree.creating" && row.adminToken === token)
    ?.seq ?? Number.POSITIVE_INFINITY;

/**
 * The uncommitted changes of a stopped worktree, or the failure that says why
 * they cannot be read. A deleted file is none: git or the release that stopped
 * may have left it out, and its content is in HEAD.
 */
function unsaved({ admin }: { admin: string }, tree: string): string[] | FanoutError {
  if (isBare(tree)) return [];
  if (!fs.existsSync(path.join(admin, "index"))) {
    // Git was killed while it wrote the files; it writes the index last. With
    // one, git can tell its own files from anyone else's.
    fs.rmSync(path.join(admin, "index.lock"), { force: true });
    gitRun(tree, ["read-tree", "HEAD"]);
  }
  const lines = uncommitted(tree);
  return Array.isArray(lines) ? lines.filter((line) => !line.startsWith(" D ")) : lines;
}

/** What to say about a path where something else stands than the worktree Workit made. */
const notOurs = (slice: Slice, target: string, what: string) =>
  fanoutFail(
    "blocked",
    `${target} is ${what}, not the worktree workit fanout worktree create made for slice ${slice.id}; nothing was changed`,
    `move it away, then run this again; or set slice ${slice.id}'s worktree to another path`,
  );

const looseFail = (tree: string, slice: Slice, commit: string, out?: Record<string, unknown>) =>
  fanoutFail(
    "blocked",
    `${tree} is on the commit ${commit.slice(0, 12)}, which is on no branch; nothing was removed`,
    `keep it with git -C ${tree} branch <name>, then workit fanout worktree release ${slice.id}`,
    out,
  );

const changes = (dirty: string[]): string =>
  `has ${dirty.length} uncommitted change${dirty.length === 1 ? "" : "s"} (${dirty.slice(0, 3).join(", ")}${dirty.length > 3 ? ", …" : ""})`;

const dirtyFail = (tree: string, slice: Slice, dirty: string[], out?: Record<string, unknown>) =>
  fanoutFail(
    "blocked",
    `${tree} ${changes(dirty)}; recorded in the ledger, nothing removed`,
    `commit them on ${slice.branch} (workit git commit), or pass --force to drop them`,
    out,
  );

/**
 * Why a stopped worktree cannot go without losing work, or null. `forced`: the
 * user drops its uncommitted changes. A commit no ref holds is kept even then,
 * and what stands at the path must be the worktree itself, or nothing.
 */
function stoppedHolds(
  cwd: string,
  slice: Slice,
  target: string,
  stopped: Stopped,
  forced: boolean,
): FanoutError | null {
  const { proof, admin } = stopped;
  if (!proof.ok && !proof.empty) return notOurs(slice, target, proof.what);
  if (!proof.ok || isBare(target)) {
    const holds = adminHolds(cwd, admin);
    return holds
      ? fanoutFail(
          "blocked",
          `the tree of slice ${slice.id} is not at ${target} any more, and git's record of it still has ${holds}; nothing was removed`,
          `moved it? git worktree repair <where it is now>. Deleted it? git worktree unlock ${target}, then git worktree remove ${target}`,
        )
      : null;
  }
  const loose = looseCommit(cwd, admin);
  if (loose) return looseFail(target, slice, loose);
  if (forced) return null;
  const dirty = unsaved(stopped, target);
  if (!Array.isArray(dirty)) return dirty;
  if (dirty.length === 0) return null;
  return fanoutFail(
    "blocked",
    `${target} was left by a create or release that stopped, and ${changes(dirty)}; nothing was changed`,
    `commit or move them, or drop them with workit fanout worktree release ${slice.id} --force`,
  );
}

type Owned = {
  row: Row;
  /** The admin dir is the one the row recorded, not one that only fits its time. */
  exact: boolean;
  /** The token the row recorded; null for a row from before it. */
  token: string | null;
  admin: string;
};

/**
 * The live row of the finished worktree at `entry`: the newest `created` one for
 * this fanout, slice and path. Null once a later release removed that worktree
 * (a row is void once its worktree is gone), and unless the worktree there is
 * the one it recorded. `exact`: the admin dir's token, id and inode match the
 * row, and the dir's `gitdir` names this tree. A row without a token (written
 * before it) matches when the admin dir is no older than the row, which a
 * re-added worktree also passes, so it is never exact. Anything else is someone
 * else's worktree.
 */
function ownedBy(cwd: string, plan: FanoutFile, slice: Slice, entry: WorktreeEntry): Owned | null {
  const rows = rowsAt(cwd, plan, slice, entry.path);
  const row = rows.findLast(isMade);
  if (!row || rows.some((later) => later.seq > row.seq && isRemoval(later))) return null;
  const admin = adminDir(entry.path);
  const back = admin && treeOf(admin.path);
  if (!admin || !back || !samePath(back, entry.path)) return null;
  if (typeof row.adminToken === "string")
    return row.adminToken === admin.token && row.adminId === admin.id && row.adminIno === admin.ino
      ? { row, exact: true, token: row.adminToken, admin: admin.path }
      : null;
  const made = admin.birthMs ?? admin.mtimeMs;
  if (made + CLOCK_SLACK_MS < Date.parse(row.at)) return null;
  return { row, exact: false, token: null, admin: admin.path };
}

const isRemoval = (row: Row): boolean =>
  row.type === "fanout.worktree.released" && row.outcome === "removed";

/** The variable that marks the processes of a create's install. */
const CREATE_ENV = "WORKIT_FANOUT_CREATE";

/**
 * Stop what a killed create left running (git, the package manager, which
 * leads a process group of its own): the processes that carry its token. Only
 * Linux lets Workit read that; elsewhere the install's own timeout ends it.
 */
function stopStrays(token: string): void {
  if (process.platform !== "linux") return;
  const carries = (pid: string) =>
    ["environ", "cmdline"].some((file) => readBytes(`/proc/${pid}/${file}`)?.includes(token));
  for (let tries = 0; tries < 100; tries += 1) {
    const strays = fs.readdirSync("/proc").filter((name) => /^\d+$/u.test(name) && carries(name));
    if (strays.length === 0) return;
    for (const pid of strays)
      try {
        process.kill(Number(pid), "SIGKILL");
      } catch {
        // It ended.
      }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

/** One command at a time makes or releases a slice's worktree. */
const lockName = (plan: FanoutFile, slice: Slice): string => `worktree:${plan.name}/${slice.id}`;
const atWork = (slice: Slice) =>
  fanoutFail(
    "busy",
    `another workit command is at work on slice ${slice.id}'s worktree; nothing was changed`,
    "let it finish, then run this again; the lock of a command that was killed is taken over",
  );

/** The filesystem calls identity relies on; tests stub them. */
export const worktreeDeps = {
  stat: (file: string): fs.BigIntStats => fs.statSync(file, { bigint: true }),
};

type AdminDir = {
  path: string;
  /** `<id>` of `.git/worktrees/<id>`. */
  id: string;
  ino: string;
  /** The token create wrote there, or null. */
  token: string | null;
  birthMs: number | null;
  mtimeMs: number;
};

/** Git's admin dir for the worktree: what tells this worktree from a later one at the path. */
function adminDir(worktree: string): AdminDir | null {
  const dir = gitRun(worktree, ["rev-parse", "--absolute-git-dir"]);
  if (!dir.ok) return null;
  const file = dir.stdout.trim();
  let token: string | null = null;
  try {
    token = fs.readFileSync(path.join(file, FANOUT_TOKEN_FILE), "utf8").trim() || null;
  } catch {
    token = null;
  }
  try {
    const stat = worktreeDeps.stat(file);
    return {
      path: file,
      id: path.basename(file),
      ino: stat.ino.toString(),
      token,
      birthMs: stat.birthtimeNs > 0n ? Number(stat.birthtimeMs) : null,
      mtimeMs: Number(stat.mtimeMs),
    };
  } catch {
    return null;
  }
}

/** Mark the admin dir of a worktree create just made; null when it cannot. */
function markAdminDir(worktree: string, token: string): (AdminDir & { token: string }) | null {
  const admin = adminDir(worktree);
  if (!admin) return null;
  try {
    fs.writeFileSync(path.join(admin.path, FANOUT_TOKEN_FILE), `${token}\n`);
  } catch {
    return null;
  }
  return { ...admin, token };
}

export function findSlice(plan: FanoutFile, id: string): FanoutResult<Slice> {
  const slice = plan.slices.find((candidate) => candidate.id === id);
  return slice
    ? { ok: true, data: slice }
    : fanoutFail(
        "invalid_input",
        `${id}: not a slice of fanout ${plan.name}`,
        `slices: ${plan.slices.map((candidate) => candidate.id).join(", ")}`,
      );
}

/** Hide the scratch dir from git status and `git add -A` in every worktree. */
export function excludeScratch(cwd: string): void {
  const common = gitCommonDir(cwd);
  if (!common) return;
  const file = path.join(common, "info", "exclude");
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  if (text.split(/\r?\n/u).includes(EXCLUDE_LINE)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(
    file,
    `${text && !text.endsWith("\n") ? "\n" : ""}# workit fanout: per-worker scratch dirs\n${EXCLUDE_LINE}\n`,
  );
}

export type CreateOutcome = {
  fanout: string;
  slice: string;
  branch: string;
  base: string;
  path: string;
  scratch: string;
  head: string;
  /** new: the branch was created from its base; resume: the existing branch was checked out. */
  mode: "new" | "resume";
  /** False when the worktree already existed on the slice's branch. */
  created: boolean;
  /** node_modules linked from the main checkout (worktree-deps.ts); null when none were. */
  dependencies: LinkedDependencies | null;
  /** The install command the worker runs first: the worktree has no node_modules. */
  install: string | null;
  /** How the worktree's node_modules came about. */
  deps: DependencyState;
  /** The `workit stack` this slice was recorded in when it started on its parent slice's branch. */
  stack: { name: string; slices: string[] } | null;
  notes: string[];
};

/**
 * How a worktree's node_modules came about. installed: the frozen install of
 * its own lockfile; linked: links into the main checkout's installed packages
 * (shared, so they can drift from the worktree's lockfile); none: neither.
 */
export type DependencyState = {
  mode: "installed" | "linked" | "none";
  /** The checkout whose installed packages a linked worktree shares; null unless linked. */
  from: string | null;
  /** The worktree's frozen install as one command, null without a lockfile. */
  command: string | null;
  /** Why the worktree did not get its own install although that was the choice; null otherwise. */
  fallback: string | null;
};

/** `--deps`: the worktree's own frozen install (default), or links into the main checkout's. */
export type DependencyChoice = FanoutDepsMode;
export const DEPENDENCY_CHOICES: readonly DependencyChoice[] = FANOUT_DEPS_MODES;
/** How long the own install may run before it is killed and the worktree is linked instead. */
export const INSTALL_TIMEOUT_MS = 5 * 60_000;

export type DependencyOptions = {
  choice?: DependencyChoice;
  /** The environment (and PATH) the package manager runs with; default process.env. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

/**
 * The dependency options of a create: each flag (`--deps`,
 * `--install-timeout`) wins over the workspace's `fanout.deps` and
 * `fanout.installTimeout`, which win over the defaults (install, 5m). Notes
 * name a workspace value that applied and one that was ignored. An error when
 * an `--install-timeout` meets a link choice: it would bound nothing.
 */
export function resolveDependencyOptions(
  cwd: string,
  flags: { choice?: DependencyChoice; timeoutMs?: number },
  env: NodeJS.ProcessEnv,
): { ok: true; options: DependencyOptions; notes: string[] } | { ok: false; error: string } {
  const configured = workspaceFanoutDeps(cwd);
  const notes = [...configured.issues];
  const choice = flags.choice ?? configured.deps ?? "install";
  if (flags.timeoutMs !== undefined && choice === "link")
    return {
      ok: false,
      error:
        flags.choice === "link"
          ? "--install-timeout goes with --deps install"
          : `--install-timeout goes with --deps install (workspace ${configured.from.deps} sets fanout.deps link)`,
    };
  if (flags.choice === undefined && configured.deps)
    notes.push(`deps ${configured.deps}: workspace ${configured.from.deps} sets fanout.deps`);
  const timeoutMs = flags.timeoutMs ?? configured.installTimeoutMs ?? undefined;
  if (flags.timeoutMs === undefined && configured.installTimeoutMs !== null && choice === "install")
    notes.push(
      `install timeout ${Math.round(configured.installTimeoutMs / 1000)} s: workspace ${configured.from.installTimeout} sets fanout.installTimeout`,
    );
  return { ok: true, options: { choice, env, timeoutMs }, notes };
}

/** Equal content once CRLF is read as LF (git's autocrlf rewrites checkouts). */
const sameText = (a: Buffer, b: Buffer): boolean =>
  a.equals(b) ||
  a.toString("utf8").replaceAll("\r\n", "\n") === b.toString("utf8").replaceAll("\r\n", "\n");

const readBytes = (file: string): Buffer | null => {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
};

/**
 * Link the main checkout's node_modules into `worktree` only when every
 * lockfile is identical in both (line endings aside: a Windows checkout with
 * core.autocrlf writes the worktree's copy with CRLF): a stale main checkout would otherwise
 * hand the worktree the wrong dependency versions (#426). When one differs,
 * nothing is linked and `install` is the command the worker runs instead. The
 * same holds when the main checkout's install is older than its bun.lock.
 */
function linkDependencies(
  main: string,
  worktree: string,
): {
  linked: LinkedDependencies | null;
  install: string | null;
  notes: string[];
} {
  for (const name of LOCKFILES) {
    const ours = readBytes(path.join(main, name));
    const theirs = readBytes(path.join(worktree, name));
    if (ours === null && theirs === null) continue;
    if (ours !== null && theirs !== null && sameText(ours, theirs)) continue;
    if (fs.existsSync(path.join(worktree, "node_modules"))) break;
    const command = installCommand(frozenInstallFor(name, worktree), worktree);
    return {
      linked: null,
      install: command,
      notes: [
        `${name} differs from the main checkout's (${main}), so its node_modules was not linked; install dependencies first: ${command}`,
      ],
    };
  }
  const stale = staleBunInstall(main);
  if (stale && !fs.existsSync(path.join(worktree, "node_modules"))) {
    const command = `bun install --frozen-lockfile --cwd ${worktree}`;
    return {
      linked: null,
      install: command,
      notes: [
        `the main checkout's node_modules (${main}) do not match its bun.lock (${stale}), so they were not linked; install dependencies first: ${command}`,
      ],
    };
  }
  return { ...linkWorktreeDependencies(main, worktree), install: null };
}

/**
 * Give `worktree` its node_modules: by default the frozen install of its own
 * lockfile (#934); when the package manager is missing, the install fails or
 * it times out, or `--deps link` asks for it, links into the main checkout's
 * (linkDependencies). A worktree that already has node_modules is left as it
 * is, and so is one without a lockfile and nothing to link (not a JS repo).
 */
function worktreeDependencies(
  main: string,
  worktree: string,
  options: DependencyOptions,
  log: string,
): {
  linked: LinkedDependencies | null;
  install: string | null;
  notes: string[];
  state: DependencyState;
} {
  const frozen = frozenInstall(worktree);
  const command = frozen ? installCommand(frozen, worktree) : null;
  const choice = options.choice ?? "install";
  if (fs.existsSync(path.join(worktree, "node_modules"))) {
    const from = linkedFrom(worktree);
    const filled = from && choice === "link" ? linkDependencies(main, worktree) : null;
    return {
      linked: filled?.linked ?? null,
      install: null,
      notes: filled?.notes ?? [],
      state: { mode: from ? "linked" : "installed", from, command, fallback: null },
    };
  }
  let fallback: string | null = null;
  if (choice === "install" && frozen) {
    const ran = installWorktreeDependencies(worktree, frozen, {
      env: options.env ?? process.env,
      timeoutMs: options.timeoutMs ?? INSTALL_TIMEOUT_MS,
      log,
    });
    if (ran.ok)
      return {
        linked: null,
        install: null,
        notes: [
          `installed dependencies from ${frozen.lockfile} (${[frozen.bin, ...frozen.args].join(" ")}, ${ran.ms} ms): the worktree's own node_modules, nothing linked from ${main}`,
        ],
        state: { mode: "installed", from: null, command, fallback: null },
      };
    // No log when the package manager never started.
    fallback = fs.existsSync(log) ? `${ran.reason} (log: ${log})` : ran.reason;
  } else if (choice === "install")
    fallback = `no lockfile (${LOCKFILES.join(", ")}) to install from`;
  const linked = linkDependencies(main, worktree);
  const mode = linked.linked ? "linked" : "none";
  // Not a JS repo: no lockfile and nothing to link is no news.
  if (!frozen && mode === "none")
    return { ...linked, state: { mode, from: null, command, fallback: null } };
  const notes = [...linked.notes];
  if (fallback && mode === "linked")
    notes.push(
      `LINKED, not installed: ${fallback}; installed packages are shared with ${main} and can drift from this worktree's lockfile, so a test that reads them may fail only here${command ? ` (for an own install: remove its node_modules, then ${command})` : ""}`,
    );
  else if (fallback && command)
    notes.push(`could not install dependencies: ${fallback}; run it yourself: ${command}`);
  return {
    ...linked,
    install: mode === "none" ? (linked.install ?? command) : null,
    notes,
    state: { mode, from: linked.linked?.from ?? null, command, fallback },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const keysOf = (value: unknown): string[] => (isObject(value) ? Object.keys(value) : []);

/** A bun.lock `os`/`cpu` field (`"none"`, a name, a list, `!name`) excludes `current`. */
function excludes(field: unknown, current: string): boolean {
  const values = typeof field === "string" ? [field] : Array.isArray(field) ? field : null;
  if (!values?.length) return false;
  const names = values.filter((value): value is string => typeof value === "string");
  if (names.includes("none")) return true;
  if (names.includes(`!${current}`)) return true;
  const allowed = names.filter((name) => !name.startsWith("!"));
  return allowed.length > 0 && !allowed.includes(current);
}

/**
 * The bun.lock packages an install may leave out on this machine (W2.14):
 * one whose `os`/`cpu` excludes this platform, and one reached only from such
 * packages or as a peer (`@emnapi/*` under a wasm32 binding). This
 * platform's own optional binding stays required, and so does a package
 * nothing names, so a stale install is still caught.
 */
function optionalOnly(
  packages: Record<string, unknown>,
  workspaces: Record<string, unknown>,
): Set<string> {
  const meta = (key: string): Record<string, unknown> => {
    const entry = packages[key];
    return Array.isArray(entry) && isObject(entry[2]) ? entry[2] : {};
  };
  const resolve = (from: string | null, name: string): string =>
    from !== null && `${from}/${name}` in packages ? `${from}/${name}` : name;
  const optional = new Set<string>();
  for (const key of Object.keys(packages)) {
    const info = meta(key);
    if (excludes(info.os, process.platform) || excludes(info.cpu, process.arch)) optional.add(key);
  }
  // Required edges: what workspaces and installed packages depend on outright.
  const required = new Set<string>();
  for (const workspace of Object.values(workspaces))
    for (const field of ["dependencies", "devDependencies"])
      for (const name of keysOf(isObject(workspace) ? workspace[field] : null))
        required.add(resolve(null, name));
  // Walk from the roots through what bun installs here: dependencies and
  // optional dependencies, never into a package for another platform.
  const queue = [...required];
  const reached = new Set<string>();
  while (queue.length) {
    const key = queue.pop() as string;
    if (reached.has(key) || optional.has(key) || !(key in packages)) continue;
    reached.add(key);
    for (const field of ["dependencies", "optionalDependencies"])
      for (const name of keysOf(meta(key)[field])) queue.push(resolve(key, name));
  }
  const named = new Set<string>();
  for (const key of Object.keys(packages)) {
    const info = meta(key);
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"])
      for (const name of keysOf(info[field])) named.add(resolve(key, name));
  }
  for (const workspace of Object.values(workspaces))
    if (isObject(workspace))
      for (const field of ["optionalDependencies", "peerDependencies"])
        for (const name of keysOf(workspace[field])) named.add(resolve(null, name));
  for (const key of named) if (!reached.has(key) && !required.has(key)) optional.add(key);
  return optional;
}

/** Packages checked against node_modules at most (a lockfile is read whole once). */
const STALE_SCAN = 5000;

/**
 * Why the main checkout's node_modules were installed for another bun.lock
 * (#493), or null when every top-level package bun.lock pins is installed at
 * its version. Bun keeps no install marker, so the installed package.json
 * versions are the record: a checkout fast-forwarded without `bun install`
 * shows here even though its lockfile equals the worktree's.
 */
function staleBunInstall(main: string): string | null {
  if (!fs.existsSync(path.join(main, "node_modules"))) return null;
  const text = readBytes(path.join(main, "bun.lock"))?.toString("utf8");
  if (!text) return null;
  let packages: Record<string, unknown>;
  let parsedWorkspaces: Record<string, unknown>;
  try {
    // bun.lock is JSON with trailing commas.
    const parsed = JSON.parse(text.replace(/,(\s*[}\]])/gu, "$1")) as {
      packages?: unknown;
      workspaces?: unknown;
    };
    if (!parsed.packages || typeof parsed.packages !== "object") return null;
    packages = parsed.packages as Record<string, unknown>;
    parsedWorkspaces = isObject(parsed.workspaces) ? parsed.workspaces : {};
  } catch {
    return null;
  }
  const optional = optionalOnly(packages, parsedWorkspaces);
  const problems: string[] = [];
  let scanned = 0;
  for (const [key, entry] of Object.entries(packages)) {
    if (scanned++ >= STALE_SCAN || problems.length >= 3) break;
    const spec = Array.isArray(entry) && typeof entry[0] === "string" ? entry[0] : null;
    if (!spec) continue;
    const at = spec.lastIndexOf("@");
    if (at <= 0) continue;
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1);
    // Only hoisted packages under their own name, at a registry version.
    if (name !== key || version.includes(":")) continue;
    const manifest = readBytes(path.join(main, "node_modules", key, "package.json"));
    if (!manifest) {
      // bun skips an optional dependency for another platform (W2.14).
      if (!optional.has(key)) problems.push(`${key} missing`);
      continue;
    }
    let installed: unknown;
    try {
      installed = (JSON.parse(manifest.toString("utf8")) as { version?: unknown }).version;
    } catch {
      installed = null;
    }
    if (installed !== version)
      problems.push(`${key} ${String(installed ?? "?")} installed, bun.lock has ${version}`);
  }
  return problems.length ? problems.join("; ") : null;
}

/**
 * `<state>/scratch`: the workers' scratch dirs. Beside the managed worktrees,
 * never inside `<state>/worktrees` (gc and cleanup expect only checkouts there).
 */
export const scratchRoot = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(stateDir(env), "scratch");

/**
 * A worker's scratch dir, outside every working tree so no repo tool scans it:
 * `<state>/scratch/<repo dir>/<worker>`, where the repo dir is the managed
 * worktree root's name (`<repo>` or `<repo>-<hash>`) and the worker is the
 * slice id (`<slice>+try<n>` for a race attempt).
 */
export const workerScratch = (
  cwd: string,
  worker: string,
  env: NodeJS.ProcessEnv = process.env,
): string => path.join(scratchRoot(env), path.basename(worktreeRoot(cwd, env)), worker);

const underRoot = (dir: string, root: string): boolean => {
  const relative = path.relative(path.resolve(root), path.resolve(dir));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

/** `dir` names a place under the scratch root (whatever is there now). */
export const isWorkerScratch = (dir: string, env: NodeJS.ProcessEnv = process.env): boolean =>
  underRoot(dir, scratchRoot(env));

/**
 * Why `dir` cannot be this user's scratch dir, or null: it must sit under the
 * scratch root through real directories only (no symlink on the way) and,
 * where it exists, be made of directories this user owns.
 */
export function scratchProblem(dir: string, env: NodeJS.ProcessEnv): string | null {
  const root = path.resolve(scratchRoot(env));
  const target = path.resolve(dir);
  if (!underRoot(target, root)) return `${dir} is not under ${root}`;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  for (let probe = target; ; probe = path.dirname(probe)) {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(probe);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        return `cannot read ${probe}: ${(error as Error).message}`;
    }
    if (stat?.isSymbolicLink()) return `${probe} is a symlink`;
    if (stat && !stat.isDirectory()) return `${probe} is not a directory`;
    if (stat && uid !== null && stat.uid !== uid) return `${probe} belongs to another user`;
    if (probe === root) return null;
  }
}

/** The commands a person removes a worktree with that workit refuses to: from any directory, ending on what is left. */
const removeByHand = (cwd: string, target: string): string =>
  personStepsIn(cwd, [["git", "worktree", "remove", target], "git worktree list"]);

const scratchBlocked = (problem: Error) =>
  fanoutFail(
    "blocked",
    `the worker scratch dir is not safe to use: ${problem.message}`,
    "move that path away (Workit makes it as a real directory this user owns), then run create again",
  );

const isOwnedRealScratchDir = (dir: string): boolean => {
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    return uid === null || stat.uid === uid;
  } catch {
    return false;
  }
};

/**
 * Record the owning session inside a scratch subfolder (`.workit-owner.json`,
 * mode 0o600, atomic `wx` temp file + rename). Never follows symlinks and never throws.
 */
export function writeScratchOwner(
  dir: string,
  owner: {
    session: string;
    host?: string | null;
    pid?: number | null;
    pidStart?: string | null;
    /** The repository it was made for, whose plans say whether its slice is open. */
    repo?: string | null;
    now?: number;
  },
): boolean {
  const raw = owner.session.trim();
  if (!raw || !isOwnedRealScratchDir(dir)) return false;
  const session = raw.replace(/[^A-Za-z0-9_.:@/+-]/gu, "-");
  const marker = {
    version: 1 as const,
    session,
    lead: leadOf(session),
    ...(owner.host ? { host: owner.host } : {}),
    ...(owner.pid !== undefined ? { pid: owner.pid } : {}),
    ...(owner.pidStart !== undefined ? { pidStart: owner.pidStart } : {}),
    ...(owner.repo ? { repo: owner.repo } : {}),
    machine: os.hostname(),
    createdAt: new Date(owner.now ?? Date.now()).toISOString(),
  };
  const file = path.join(dir, SCRATCH_OWNER_FILE);
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(marker)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
    return true;
  } catch {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Best effort cleanup.
    }
    return false;
  }
}

/** Make the worker's scratch dir (mode 0700); an Error when its place is not safe to use. */
function ensureScratch(dir: string, cwd: string): string | Error {
  const problem = scratchProblem(dir, process.env);
  if (problem) return new Error(problem);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const session = ["WORKIT_SESSION_ID", ...Object.values(HOST_SESSION_ID_VARS)]
    .map((name) => process.env[name]?.trim())
    .find(Boolean);
  if (session) {
    let missing = false;
    try {
      fs.lstatSync(path.join(dir, SCRATCH_OWNER_FILE));
    } catch (error) {
      missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (missing) writeScratchOwner(dir, { session, repo: mainCheckout(cwd) });
  }
  return dir;
}

/**
 * The worker scratch dirs of the worktree at `worktree`: the one its default
 * place names, those `create` recorded for it (its
 * `fanout.worktree.creating` and `created` rows), and each race attempt's `<that>+try<n>`
 * beside them, under the scratch root only. An old
 * in-tree `.workit-scratch` is not one of them: it goes with the worktree.
 */
export function workerScratchesOf(
  cwd: string,
  worktree: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const root = scratchRoot(env);
  const out = new Set<string>();
  // A slice's default place, `<worktree root>/<slice>`, maps to its scratch by name.
  if (samePath(path.dirname(worktree), worktreeRoot(cwd, env)))
    out.add(workerScratch(cwd, path.basename(worktree), env));
  const made = createdWorktrees(cwd);
  for (const row of made.ok ? made.value : [])
    if (
      typeof row.scratch === "string" &&
      typeof row.path === "string" &&
      underRoot(row.scratch, root) &&
      samePath(row.path, worktree)
    )
      out.add(row.scratch);
  // Race attempts run in the slice's worktree, each with its own `<slice>+try<n>` scratch.
  for (const dir of out) {
    const own = path.basename(dir);
    let siblings: string[] = [];
    try {
      siblings = fs.readdirSync(path.dirname(dir));
    } catch {
      continue;
    }
    for (const name of siblings)
      if (name.startsWith(`${own}+try`) && /^\d+$/u.test(name.slice(own.length + 4)))
        out.add(path.join(path.dirname(dir), name));
  }
  return [...out];
}

/**
 * End a worker's out-of-tree scratch dir: only a real directory this user owns
 * under the scratch root, reached through no symlink. One that holds anything
 * is handed over to be packed and kept (core/old-notes.ts); an empty one goes.
 * Its repo dir goes too once empty. True when it left its place.
 */
export function endWorkerScratch(
  dir: string,
  work: { cwd: string; from: string; branch: string | null; landed: boolean },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (scratchProblem(dir, env) || !fs.existsSync(dir)) return false;
  const root = path.resolve(scratchRoot(env));
  try {
    // Only files of ours, and the directory only when nothing else is or came into it.
    const names = fs.readdirSync(dir);
    if (names.some((name) => !OWN_SCRATCH_FILES.has(name))) throw new Error("it holds something");
    for (const name of names) fs.unlinkSync(path.join(dir, name));
    fs.rmdirSync(dir);
  } catch {
    const { cwd, from, branch, landed } = work;
    const [repoDir] = path.relative(root, path.resolve(dir)).split(path.sep);
    handOver(dir, repoDir, { from, repo: mainCheckout(cwd), branch, landed }, env);
  }
  const parent = path.dirname(path.resolve(dir));
  if (parent !== root)
    try {
      fs.rmdirSync(parent);
    } catch {
      // Another worker's scratch is still there.
    }
  return true;
}

/**
 * Before the worktree `tree` is deleted: hand over what agents wrote into its
 * own `.workit-scratch`, to be packed and kept as the rest. `from` is the place
 * the worktree had; a restore puts the notes into the scratch dir `<name>-tree`.
 * Gives the dir it took, or null when that held nothing. Throws when it cannot be: the tree stays then.
 */
export function keepTreeScratch(
  tree: string,
  work: { cwd: string; from: string; branch: string | null; landed: boolean },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const dir = path.join(tree, SCRATCH_DIR);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  // Workit writes its own files only at the top: one of that name further down is somebody's.
  const isNote = (entry: fs.Dirent) =>
    !entry.isDirectory() && (entry.parentPath !== dir || !OWN_SCRATCH_FILES.has(entry.name));
  if (!fs.readdirSync(dir, { recursive: true, withFileTypes: true }).some(isNote)) return null;
  const { cwd, branch, landed } = work;
  const from = workerScratch(cwd, `${path.basename(work.from)}-tree`, env);
  const repoDir = path.basename(path.dirname(from));
  handOver(dir, repoDir, { from, repo: mainCheckout(cwd), branch, landed }, env);
  return dir;
}

/**
 * Where cleanup puts the scratch dir `dir` with the trash entry `name`:
 * `<state>/scratch/<repo>/.trash/<name>/<its own name>`, or null when it is not
 * there or not one endWorkerScratch would touch.
 */
export const trashedScratchOf = (
  dir: string,
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null =>
  scratchProblem(dir, env) || !fs.existsSync(dir)
    ? null
    : path.join(path.dirname(path.resolve(dir)), ".trash", name, path.basename(dir));

/** Remove the node_modules a cut short install left: ignored directories only, never a tracked one. */
function dropModules(cwd: string, tree: string, token: string): void {
  for (const file of untracked(tree, "--ignored", "--exclude-standard"))
    if (path.basename(file) === "node_modules" && proveOurs(cwd, tree, token).ok)
      removeTree(path.join(tree, file.replace(/\/+$/u, "")));
}

type CreateInput = {
  slice: string;
  actor: LedgerActor;
  /** The forge for landing lookups (a dependency merged by squash); asked only when needed. */
  forge?: () => ResolvedForge | null;
  /** How the worktree gets node_modules (`--deps`, `--install-timeout`). */
  dependencies?: DependencyOptions;
};

export function createSliceWorktree(
  cwd: string,
  plan: FanoutFile,
  input: CreateInput,
): FanoutResult<CreateOutcome> {
  const found = findSlice(plan, input.slice);
  if (!found.ok) return found;
  const slice = found.data;
  if (!slice.worktree)
    return fanoutFail(
      "invalid_input",
      `slice ${slice.id} has no worktree path`,
      "re-plan it with workit fanout plan",
    );
  let held = false;
  const result = withStackLockSync(cwd, lockName(plan, slice), () => {
    held = true;
    return makeSliceWorktree(cwd, plan, slice, input);
  });
  return !held && !result.ok && result.code === "busy" ? atWork(slice) : result;
}

function makeSliceWorktree(
  cwd: string,
  plan: FanoutFile,
  slice: Slice,
  input: CreateInput,
): FanoutResult<CreateOutcome> {
  const target = slicePath(cwd, slice);
  const scratch = workerScratch(cwd, slice.id);
  const unsafe = scratchProblem(scratch, process.env);
  if (unsafe) return scratchBlocked(new Error(unsafe));
  let begun = stoppedAt(cwd, plan, slice, target);
  if (begun && !(begun.word === CREATING && begun.row.branch === slice.branch && begun.proof.ok)) {
    // A release that stopped, a create for another branch, or no tree: end it, then make a new one.
    const ended = endStopped(cwd, plan, slice, target, begun, false, input.actor);
    if (!ended.ok) return ended;
    begun = null;
  }
  if (begun) {
    stopStrays(begun.token);
    const bare = isBare(target);
    const holds = stoppedHolds(cwd, slice, target, begun, false);
    if (holds) return holds;
    if (bare) {
      // Git had written nothing yet.
      const ended = endStopped(cwd, plan, slice, target, begun, false, input.actor);
      if (!ended.ok) return ended;
      begun = null;
    } else {
      const head = gitRun(target, ["rev-parse", "HEAD"]).stdout.trim();
      const on = gitRun(target, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trim();
      if (on && on !== slice.branch)
        return fanoutFail(
          "blocked",
          `${target} is a worktree on ${on}, not ${slice.branch}; nothing was changed`,
          `workit fanout worktree release ${slice.id} (${on} is kept), then create it again`,
        );
      if (head !== begun.row.head)
        return fanoutFail(
          "blocked",
          `${target} has commits made after its create was stopped; nothing was changed`,
          `workit fanout worktree release ${slice.id} (${slice.branch} keeps them), then create it again`,
        );
      // The files git did not get to; one that is there is never written over.
      const filled = gitRun(target, ["checkout-index", "--all", "--index", "--quiet"], SLOW);
      const left = filled.ok ? uncommitted(target) : [];
      if (!filled.ok || !Array.isArray(left) || left.length)
        return fanoutFail(
          "failed",
          `the files of ${target} cannot be completed: ${filled.stderr.trim().split("\n")[0] || "it is not clean"}`,
          `workit fanout worktree release ${slice.id}, then create it again`,
        );
    }
  }
  const worktrees = listWorktrees(cwd);
  const localRef = `refs/heads/${slice.branch}`;
  const existing = worktrees.find((entry) => samePath(entry.path, target));
  const base = {
    fanout: plan.name,
    slice: slice.id,
    branch: slice.branch,
    base: slice.base,
    path: target,
  };
  if (existing && !begun) {
    if (existing.branch !== null && existing.branch !== localRef)
      return fanoutFail(
        "blocked",
        `${target} is a worktree on ${existing.branch.replace(/^refs\/heads\//u, "")}, not ${slice.branch}`,
        `release it first, or set slice ${slice.id}'s worktree to another path`,
      );
    const owned = ownedBy(cwd, plan, slice, existing);
    if (!owned)
      return fanoutFail(
        "blocked",
        `${target} is a worktree that workit fanout worktree create did not make for slice ${slice.id}`,
        `once you know what it holds, remove it yourself: ${removeByHand(cwd, target)}`,
      );
    const loose = looseCommit(cwd, owned.admin);
    excludeScratch(cwd);
    const packed = packedFrom(scratch);
    const kept = ensureScratch(scratch, cwd);
    if (kept instanceof Error) return scratchBlocked(kept);
    const deps = worktreeDependencies(
      mainCheckout(cwd),
      target,
      input.dependencies ?? {},
      path.join(scratch, INSTALL_LOG),
    );
    return {
      ok: true,
      data: {
        ...base,
        scratch,
        head: existing.head ?? "",
        mode: resolveRef(cwd, localRef) ? "resume" : "new",
        created: false,
        dependencies: deps.linked,
        install: deps.install,
        deps: deps.state,
        stack: null,
        notes: [
          deps.notes.length
            ? "the worktree already exists; only its missing dependencies were added"
            : "the worktree already exists; nothing was changed",
          ...(loose
            ? [
                `${target} is on the commit ${loose.slice(0, 12)}, which is on no branch; keep it with git -C ${target} branch ${slice.branch}`,
              ]
            : []),
          ...(packed ? [packed] : []),
          ...deps.notes,
        ],
      },
    };
  }
  /** Record what this create is making, and the commit its worktree is on. */
  const creating = (head: string | null) =>
    appendObserved(cwd, {
      type: "fanout.worktree.creating",
      actor: input.actor,
      fanout: plan.name,
      slice: slice.id,
      branch: slice.branch,
      path: target,
      scratch,
      mode,
      head,
      dirExisted,
      adminToken: token,
      ...(base.base === slice.base ? {} : { startBase: base.base }),
    });
  const notes: string[] = [];
  let mode: CreateOutcome["mode"] = "resume";
  let dirExisted = false;
  let token: string;
  let parent: Slice | undefined;
  if (begun) {
    // The create that made this worktree was killed: go on where it stopped.
    const { row } = begun;
    token = begun.token;
    dirExisted = row.dirExisted === true;
    mode = row.mode === "new" ? "new" : "resume";
    if (typeof row.startBase === "string") base.base = row.startBase;
    else if (mode === "new") parent = plan.slices.find((other) => other.branch === slice.base);
    notes.push("finished the worktree of a create that was stopped before its end");
    // Only the killed create's own git can have held it.
    if (existing?.branch === null && proveOurs(cwd, target, token).ok)
      fs.rmSync(path.join(begun.admin, "index.lock"), { force: true });
  } else {
    const elsewhere = worktrees.find((entry) => entry.branch === localRef);
    if (elsewhere)
      return fanoutFail(
        "blocked",
        `${slice.branch} is checked out at ${elsewhere.path}: never two live workers on one branch`,
        `stop that worker, then workit fanout worktree release ${slice.id} (or git worktree remove ${elsewhere.path})`,
      );
    try {
      const stat = fs.statSync(target);
      if (!stat.isDirectory() || fs.readdirSync(target).length > 0)
        return fanoutFail(
          "blocked",
          `${target} exists and is ${stat.isDirectory() ? "not empty" : "not a directory"} (not a worktree of this repository)`,
          `move it away, or set slice ${slice.id}'s worktree to another path`,
        );
      dirExisted = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        return fanoutFail("failed", `cannot read ${target}: ${(error as Error).message}`);
    }

    const landed = landedBranch(cwd, plan, slice, input.forge);
    if (landed) return landed;
    let add: string[];
    if (resolveRef(cwd, localRef)) add = [target, slice.branch];
    else {
      const remote = pushRemoteName(cwd) ?? "origin";
      const remoteRef = `refs/remotes/${remote}/${slice.branch}`;
      if (resolveRef(cwd, remoteRef)) {
        // The branch exists on the remote only: resume it from there.
        add = ["-b", slice.branch, target, remoteRef];
        notes.push(`resumed ${slice.branch} from ${remote}/${slice.branch}`);
      } else {
        mode = "new";
        const landedOn = dependenciesLanded(cwd, plan, slice, input.forge);
        if (landedOn) {
          base.base = plan.trunk;
          notes.push(landedOn);
        } else parent = plan.slices.find((other) => other.branch === slice.base);
        const from =
          base.base === plan.trunk
            ? trunkRef(cwd, plan.trunk)
            : branchRef(cwd, parent?.branch ?? slice.base);
        if (!from)
          return fanoutFail(
            "not_found",
            `base ${slice.base} of slice ${slice.id} does not resolve here`,
            parent
              ? `start slice ${parent.id} first (its branch ${parent.branch} is the base)`
              : `git fetch origin ${slice.base}`,
          );
        add = ["--detach", target, from];
      }
    }
    token = randomBytes(16).toString("hex");
    // Recorded first: a create killed from here on can be finished or released.
    const intent = creating(resolveRef(cwd, add.at(-1) ?? "") ?? resolveRef(cwd, localRef));
    if (!intent.ok)
      return fanoutFail(
        "unavailable",
        `cannot record the worktree in the ledger (${intent.error}); nothing was made`,
      );
    const lock = ["--lock", "--reason", `${CREATING} ${token}`];
    // The setting does nothing but reach every process git starts (stopStrays).
    const config = ["-c", `workit.creating=${token}`];
    const added = gitRun(cwd, [...config, "worktree", "add", ...lock, ...add], SLOW);
    if (!added.ok) return worktreeFailed(added.stderr);
  }

  if (mode === "new" && (!existing || existing.branch === null)) {
    if (begun && resolveRef(cwd, localRef)) {
      // Killed between making the branch and switching to it.
      const switched = gitRun(target, ["switch", slice.branch], SLOW);
      if (!switched.ok)
        return fanoutFail(
          "failed",
          `git switch ${slice.branch} failed: ${switched.stderr.trim().split("\n")[0]}`,
        );
    } else {
      const branched = gitBranch(target, { name: slice.branch, base: base.base });
      if (!branched.ok) {
        if (!begun) {
          // Made by this call a moment ago: it goes, unless something is in it already.
          const fresh = stoppedAt(cwd, plan, slice, target);
          if (fresh) endStopped(cwd, plan, slice, target, fresh, false, input.actor);
        }
        return fanoutFail(
          branched.code,
          `workit git branch ${slice.branch} refused: ${branched.error}`,
          branched.unblock ??
            `fix the branch name in the plan, then workit fanout worktree create ${slice.id}`,
        );
      }
      notes.push(...branched.data.notes);
      // It fetches: the base may have moved on since `add`.
      const moved = gitRun(target, ["rev-parse", "HEAD"]).stdout.trim();
      if (moved !== gitRun(target, ["rev-parse", "HEAD@{1}"]).stdout.trim()) creating(moved);
    }
  }
  if (begun && mode === "new") recordBranchBase(target, slice.branch, base.base);
  let stack: CreateOutcome["stack"] = null;
  if (parent) {
    const recorded = recordSliceStack(cwd, plan, slice);
    if (recorded?.ok) {
      stack = { name: recorded.name, slices: recorded.slices };
      notes.push(
        `stacked on ${parent.id}: stack ${recorded.name} is ${recorded.slices.join(" -> ")}; once ${parent.branch} merges (a squash too), workit stack sync --name ${recorded.name} rebases ${slice.branch} onto ${plan.trunk} without ${parent.id}'s commits`,
      );
    } else if (recorded) notes.push(`${recorded.error}; record it with: ${recorded.unblock}`);
  }
  excludeScratch(cwd);
  const packed = packedFrom(scratch);
  if (packed) notes.push(packed);
  const made = ensureScratch(scratch, cwd);
  if (made instanceof Error) return scratchBlocked(made);
  if (begun) dropModules(cwd, target, token);
  const deps = worktreeDependencies(
    mainCheckout(cwd),
    target,
    {
      ...input.dependencies,
      env: { ...(input.dependencies?.env ?? process.env), [CREATE_ENV]: token },
    },
    path.join(scratch, INSTALL_LOG),
  );
  notes.push(...deps.notes);
  const head = gitRun(target, ["rev-parse", "HEAD"]).stdout.trim();
  // Someone may have committed since the create that was killed.
  const start = begun ? branchCreatedAt(cwd, slice.branch) : null;
  const baseSha = mode === "new" ? (start ?? head) : null;
  const admin = markAdminDir(target, token);
  const recorded = appendObserved(cwd, {
    type: "fanout.worktree.created",
    actor: input.actor,
    fanout: plan.name,
    slice: slice.id,
    branch: slice.branch,
    path: target,
    scratch,
    mode,
    head,
    dirExisted,
    planCreatedAt: plan.createdAt,
    sliceHash: slice.hash,
    ...(admin ? { adminId: admin.id, adminIno: admin.ino, adminToken: admin.token } : {}),
    ...(baseSha ? { baseSha } : {}),
    ...(base.base === slice.base ? {} : { startBase: base.base }),
    ...(deps.install ? { install: deps.install } : {}),
    deps: deps.state.mode,
    ...(deps.state.fallback ? { depsFallback: deps.state.fallback.slice(0, 600) } : {}),
    ...(stack ? { stack: stack.name } : {}),
  });
  if (!recorded.ok)
    return fanoutFail(
      "unavailable",
      `${target} is made but cannot be recorded in the ledger (${recorded.error})`,
      `workit fanout worktree create ${slice.id} finishes it`,
    );
  if (admin) dropLock(admin.path, token);
  else gitRun(cwd, ["worktree", "unlock", target]);
  return {
    ok: true,
    data: {
      ...base,
      scratch,
      head,
      mode,
      created: true,
      dependencies: deps.linked,
      install: deps.install,
      deps: deps.state,
      stack,
      notes,
    },
  };
}

/**
 * When every slice this one depends on has landed (a squash merge leaves the
 * dependency branch at its pre-squash tip), the note saying so: the new
 * branch then starts from the trunk. Null while any dependency is open.
 */
function dependenciesLanded(
  cwd: string,
  plan: FanoutFile,
  slice: Slice,
  forge: (() => ResolvedForge | null) | undefined,
): string | null {
  if (slice.base === plan.trunk || slice.dependsOn.length === 0) return null;
  const deps = slice.dependsOn.map((id) => plan.slices.find((other) => other.id === id));
  if (deps.some((dep) => !dep)) return null;
  const trunk = trunkRef(cwd, plan.trunk);
  if (!trunk) return null;
  const ledger = fanoutRows(cwd, plan);
  const rows = ledger.ok ? ledger.value : [];
  const ctx = { cwd, trunk, forge: forgeBreaker(forge?.() ?? null).forge };
  const landed: string[] = [];
  for (const dep of deps as Slice[]) {
    const landing = detectLanding(ctx, dep, {
      head: branchRef(cwd, dep.branch),
      createdFrom: sliceStart(cwd, rows, plan.name, dep),
      parentHead: null,
      fanout: plan.name,
      since: dep.hashSince || plan.createdAt || null,
      sliceHash: dep.hash || null,
      rows,
    });
    if (!landing.landed) return null;
    landed.push(
      `${dep.branch} landed (${landing.how ?? "pr_merged"}${landing.pr ? ` #${landing.pr.number}` : ""})`,
    );
  }
  return `${landed.join(", ")}: started from ${plan.trunk}, not from ${slice.base}'s pre-merge tip`;
}

/**
 * An existing slice branch (local or remote) that already landed, by its
 * merged PR or git's trunk and squash checks, is old work under a reused
 * name: refused, naming the first free `<branch>-<n>`. A branch with commits
 * newer than its merged head is not landed and is resumed.
 */
function landedBranch(
  cwd: string,
  plan: FanoutFile,
  slice: Slice,
  forge: (() => ResolvedForge | null) | undefined,
): FanoutResult<never> | null {
  const head = branchRef(cwd, slice.branch);
  const trunk = trunkRef(cwd, plan.trunk);
  if (!head || !trunk) return null;
  const ledger = fanoutRows(cwd, plan);
  const rows = ledger.ok ? ledger.value : [];
  const landing = detectLanding(
    { cwd, trunk, forge: forgeBreaker(forge?.() ?? null).forge },
    slice,
    {
      head,
      createdFrom: sliceStart(cwd, rows, plan.name, slice),
      parentHead: null,
      fanout: plan.name,
      since: slice.hashSince || plan.createdAt || null,
      sliceHash: slice.hash || null,
      rows,
    },
  );
  if (!landing.landed) return null;
  let free = `${slice.branch}-2`;
  for (let n = 3; branchRef(cwd, free); n++) free = `${slice.branch}-${n}`;
  const how = landing.pr ? `PR #${landing.pr.number} merged` : `landed (${landing.how})`;
  return fanoutFail(
    "blocked",
    `${slice.branch} already ${how} on ${plan.trunk}: a slice never reuses a landed branch`,
    `set slice ${slice.id}'s branch to ${free} in the plan, then workit fanout plan <plan.json> and workit fanout worktree create ${slice.id}`,
    { branch: slice.branch, landed: landing.how, pr: landing.pr?.number ?? null, freeBranch: free },
  );
}

const worktreeFailed = (stderr: string) =>
  fanoutFail(
    "failed",
    `git worktree add failed: ${stderr.trim().split("\n")[0] || "unknown error"}`,
  );

export type ReleaseOutcome = {
  fanout: string;
  slice: string;
  branch: string;
  path: string;
  head: string | null;
  /** `git status --porcelain` lines recorded before removal (the scratch dir excluded). */
  dirty: string[];
  forced: boolean;
  removed: boolean;
  /** Someone had deleted the worktree by hand: the release only says that the slice is over. */
  wasGone?: true;
  /** The worker's out-of-tree scratch dirs that left with the worktree; what they held is kept (core/old-notes.ts). */
  scratch: string[];
  /** Local commits not on the remote branch; null when it cannot tell. */
  unpushed: number | null;
  /** The registered processes running in the worktree, stopped before it went (#835). */
  procsStopped: string[];
  notes: string[];
};

/** One line per registered process a release leaves running, with why. */
const heldLines = (held: ReadonlyArray<{ id: string; cmd: string; reason: string }>): string =>
  held.map((proc) => `process ${proc.id} (${proc.cmd}) ${proc.reason}`).join("; ");

type ReleaseInput = { slice: string; force: boolean; actor: LedgerActor; env?: NodeJS.ProcessEnv };

/** Record that the slice's worktree is gone; `row` says how it was. */
const recordRemoved = (
  cwd: string,
  plan: FanoutFile,
  slice: Slice,
  target: string,
  row: Record<string, unknown>,
  actor: LedgerActor,
): FanoutResult<null> => {
  const recorded = appendObserved(cwd, {
    type: "fanout.worktree.released",
    actor,
    fanout: plan.name,
    slice: slice.id,
    branch: row.branch,
    path: row.path ?? target,
    head: row.head ?? null,
    uncommittedCount: row.uncommittedCount ?? 0,
    uncommitted: row.uncommitted ?? [],
    forced: row.forced === true,
    outcome: "removed",
  });
  return recorded.ok
    ? { ok: true, data: null }
    : fanoutFail(
        "unavailable",
        `the worktree of slice ${slice.id} is gone, but that cannot be recorded in the ledger (${recorded.error})`,
        `workit fanout worktree release ${slice.id} records it`,
      );
};

/** Stops a release that is not forced when something was written in `tree` since it was found clean. */
const lateChanges = (admin: string, tree: string) => (): string | null => {
  const dirty = unsaved({ admin }, tree);
  if (!Array.isArray(dirty)) return dirty.error;
  return dirty.length
    ? `${tree} ${changes(dirty)}, written while it was released; they are kept`
    : null;
};

/** End the scratch dirs of a worktree that is released; those that left their place. */
const endScratches = (cwd: string, target: string, branch: unknown): string[] =>
  workerScratchesOf(cwd, target).filter((dir) =>
    // Whether it landed is asked again when it is packed.
    endWorkerScratch(dir, {
      cwd,
      from: dir,
      branch: typeof branch === "string" ? branch : null,
      landed: false,
    }),
  );

/** Delete a locked worktree that may go, end its scratch dirs, and record it. */
function finishRelease(
  cwd: string,
  plan: FanoutFile,
  slice: Slice,
  target: string,
  row: Row,
  token: string,
  actor: LedgerActor,
  late?: () => string | null,
): FanoutResult<{ scratch: string[] }> {
  const branch = typeof row.branch === "string" ? row.branch : null;
  let scratch: string[] = [];
  const keep = () => {
    const kept = keepTreeScratch(target, { cwd, from: target, branch, landed: false });
    if (kept) scratch.push(kept);
  };
  let failed = removeOurs(cwd, target, token, keep, late);
  if (failed === null)
    try {
      scratch = [...scratch, ...endScratches(cwd, target, row.branch)];
      if (row.dirExisted === true) fs.mkdirSync(target, { recursive: true });
    } catch (error) {
      failed = (error as Error).message;
    }
  if (failed !== null)
    return fanoutFail(
      "failed",
      `the release of slice ${slice.id} stopped before its end: ${failed}`,
      `close what is open there or fix its permissions, then workit fanout worktree release ${slice.id}${row.forced === true ? " --force" : ""} goes on`,
    );
  const recorded = recordRemoved(cwd, plan, slice, target, row, actor);
  return recorded.ok ? { ok: true, data: { scratch } } : recorded;
}

/**
 * End a create or a release that stopped: delete what it left when that is
 * proven Workit's and holds no work (`forced`: no commit), else say why not.
 */
function endStopped(
  cwd: string,
  plan: FanoutFile,
  slice: Slice,
  target: string,
  stopped: Stopped,
  forced: boolean,
  actor: LedgerActor,
): FanoutResult<{ scratch: string[] }> {
  if (stopped.proof.ok) stopStrays(stopped.token);
  const holds = stoppedHolds(cwd, slice, target, stopped, forced);
  if (holds) return holds;
  if (!forced && !isBare(target) && namesIn(path.join(stopped.admin, "modules")).length)
    return submodulesFail(target);
  // From here on it is a release, and says so if it is killed.
  const unlocked = setLock(stopped.admin, RELEASING, stopped.token);
  if (unlocked)
    return fanoutFail(
      "failed",
      `${target} is not released: ${unlocked}; nothing was removed`,
      `free some space or fix the permissions, then workit fanout worktree release ${slice.id}`,
    );
  const late = forced ? undefined : lateChanges(stopped.admin, target);
  return finishRelease(cwd, plan, slice, target, stopped.row, stopped.token, actor, late);
}

/**
 * Nothing stands at the path and no lock names the slice, but its newest row
 * says a create or a release was under way: where its tree is now, "gone", or
 * null when no row is open.
 */
function openRow(
  cwd: string,
  plan: FanoutFile,
  slice: Slice,
  target: string,
): { row: Row; movedTo: string | null } | null {
  const row = rowsAt(cwd, plan, slice, target).findLast(
    ({ type, outcome }) => type !== "fanout.worktree.released" || outcome !== "refused",
  );
  if (row?.type !== "fanout.worktree.creating" && row?.type !== "fanout.worktree.releasing")
    return null;
  const root = adminRoot(cwd);
  const carrier = namesIn(root).find((id) => {
    const admin = path.join(root, id);
    return (
      ownLock(admin)?.token === row.adminToken ||
      readText(path.join(admin, FANOUT_TOKEN_FILE)) === row.adminToken ||
      // A worktree from before the token has only its admin dir's name.
      (row.minted === true && id === row.adminId)
    );
  });
  return { row, movedTo: carrier ? (treeOf(path.join(root, carrier)) ?? carrier) : null };
}

/**
 * Remove a slice's worktree: its registered processes are stopped first
 * (one this caller may not stop keeps the worktree), and uncommitted changes
 * refuse the release unless `force`.
 */
export async function releaseSliceWorktree(
  cwd: string,
  plan: FanoutFile,
  input: ReleaseInput,
): Promise<FanoutResult<ReleaseOutcome>> {
  const found = findSlice(plan, input.slice);
  if (!found.ok) return found;
  let held = false;
  const result = await withStackLock(cwd, lockName(plan, found.data), () => {
    held = true;
    return releaseWorktree(cwd, plan, found.data, input);
  });
  return !held && !result.ok && result.code === "busy" ? atWork(found.data) : result;
}

async function releaseWorktree(
  cwd: string,
  plan: FanoutFile,
  slice: Slice,
  input: ReleaseInput,
): Promise<FanoutResult<ReleaseOutcome>> {
  const env = input.env ?? process.env;
  const target = slicePath(cwd, slice);
  const out: ReleaseOutcome = {
    fanout: plan.name,
    slice: slice.id,
    branch: slice.branch,
    path: target,
    head: null,
    dirty: [],
    forced: input.force,
    removed: false,
    scratch: [],
    unpushed: null,
    procsStopped: [],
    notes: [],
  };
  const removed = (scratch: string[]): FanoutResult<ReleaseOutcome> => {
    out.removed = true;
    out.scratch = scratch;
    if (out.unpushed)
      out.notes.push(`${out.branch} is kept with ${out.unpushed} commit(s) not on the remote`);
    return { ok: true, data: out };
  };
  const failure = (failed: FanoutError): FanoutError => ({
    ...failed,
    data: { ...out, ...failed.data },
  });
  const stoppedOne = stoppedAt(cwd, plan, slice, target);
  if (stoppedOne) {
    const { row, proof } = stoppedOne;
    out.branch = typeof row.branch === "string" ? row.branch : slice.branch;
    out.head = typeof row.head === "string" ? row.head : null;
    out.unpushed = unpushedCount(cwd, out.branch);
    if (inside(cwd, target)) return insideFail(target, slice);
    if (proof.ok) {
      const held = heldWithin(target, { env, caller: input.actor.session ?? null });
      if (held.length) return heldFail(target, held, out);
      const dirty = unsaved(stoppedOne, target);
      if (Array.isArray(dirty)) out.dirty = dirty;
      const holds = stoppedHolds(cwd, slice, target, stoppedOne, input.force);
      if (holds) return failure(holds);
      const left = await stopWithin(target, slice, input, env, out);
      if (left) return left;
    }
    out.notes.push(
      `ended a ${stoppedOne.word === CREATING ? "create" : "release"} that had stopped before its end`,
    );
    const ended = endStopped(cwd, plan, slice, target, stoppedOne, input.force, input.actor);
    return ended.ok ? removed(ended.data.scratch) : failure(ended);
  }
  // After stoppedAt: it takes off the lock a finished create was killed with.
  const worktrees = listWorktrees(cwd);
  const index = worktrees.findIndex((entry) => samePath(entry.path, target));
  // Deleted by hand: git's record of it says nothing any more, and `gc --worktrees` prunes that.
  if (index < 0 || (worktrees[index].prunable && !fs.existsSync(target))) {
    const there = proveOurs(cwd, target, "");
    if (!there.ok && !there.empty)
      return fanoutFail(
        "blocked",
        `${target} is not a worktree of this repository; nothing was removed`,
        "remove it yourself once you know what it holds",
      );
    const open = openRow(cwd, plan, slice, target);
    if (open?.movedTo) {
      out.notes.push(
        `the worktree of slice ${slice.id} is at ${open.movedTo} now; it is not touched, and nothing is left to release here`,
      );
      closeRow(cwd, open.row, input.actor, "moved");
    } else if (open) {
      // Its tree and git's record of it are gone: only this was missing.
      const scratch = endScratches(cwd, target, open.row.branch);
      if (open.row.dirExisted === true) fs.mkdirSync(target, { recursive: true });
      const recorded = recordRemoved(cwd, plan, slice, target, open.row, input.actor);
      return recorded.ok ? removed(scratch) : failure(recorded);
    } else {
      const scratches = workerScratchesOf(cwd, target, env).filter((dir) => fs.existsSync(dir));
      const rows = fanoutRows(cwd, plan);
      const isOpen =
        sliceStates(cwd, plan, rows.ok ? rows.value : []).stateOf(slice) === "open" &&
        (scratches.length > 0 ||
          rowsAt(cwd, plan, slice, target).length > 0 ||
          branchRef(cwd, slice.branch) !== null);
      if (!isOpen) {
        out.notes.push(`no worktree at ${target}; nothing to release`);
        return { ok: true, data: out };
      }
      // Whoever deleted it did not say that the slice is over: this does (#1540).
      const recorded = recordRemoved(
        cwd,
        plan,
        slice,
        target,
        { branch: slice.branch },
        input.actor,
      );
      if (!recorded.ok) return failure(recorded);
      out.head = branchRef(cwd, slice.branch);
      out.unpushed = unpushedCount(cwd, slice.branch);
      out.wasGone = true;
      for (const dir of scratches)
        out.notes.push(`kept worker scratch ${dir}; workit gc --scratch lists it`);
      return removed([]);
    }
    return { ok: true, data: out };
  }
  const entry = worktrees[index];
  if (index === 0)
    return fanoutFail("blocked", `${target} is the main checkout; it is never released`);
  if (inside(cwd, entry.path)) return insideFail(entry.path, slice);
  const owned = ownedBy(cwd, plan, slice, entry);
  // `git branch -m` in it: the very worktree of the slice, and nothing else has the old name.
  const isRenamed = owned?.exact === true && branchRef(cwd, slice.branch) === null;
  if (entry.branch !== null && entry.branch !== `refs/heads/${slice.branch}` && !isRenamed)
    return fanoutFail(
      "blocked",
      `${entry.path} is on ${entry.branch.replace(/^refs\/heads\//u, "")}, not slice ${slice.id}'s ${slice.branch}; nothing was removed`,
    );
  if (entry.branch !== null) out.branch = entry.branch.replace(/^refs\/heads\//u, "");
  if (!owned)
    return fanoutFail(
      "blocked",
      `${entry.path} was not made by workit fanout worktree create for slice ${slice.id} (no ledger row); nothing was removed`,
      `once you know what it holds, remove it yourself: ${removeByHand(cwd, entry.path)}`,
    );
  if (input.force && !owned.exact)
    return fanoutFail(
      "blocked",
      `${entry.path} was created before workit recorded worktree identity, so it cannot be told from a worktree someone re-added there; --force is refused and nothing was removed`,
      `release it without --force, or, once you know what it holds, remove it yourself: ${removeByHand(cwd, entry.path)}`,
    );
  if (entry.locked)
    return fanoutFail(
      "failed",
      `${entry.path} is locked${entry.lockReason ? ` (${entry.lockReason})` : ""}; nothing was removed`,
      `git worktree unlock ${entry.path}, then release again`,
    );
  out.head = entry.head;
  const held = heldWithin(entry.path, { env, caller: input.actor.session ?? null });
  if (held.length) return heldFail(entry.path, held, out);
  const { admin } = owned;
  const dirty = uncommitted(entry.path);
  if (!Array.isArray(dirty)) return dirty;
  out.dirty = dirty;
  out.unpushed = unpushedCount(cwd, out.branch);
  if (!input.force && hasSubmodules(entry.path, admin))
    return submodulesFail(entry.path, { ...out });
  const loose = looseCommit(cwd, admin);
  if (loose) return looseFail(entry.path, slice, loose, { ...out });
  try {
    fs.accessSync(path.dirname(entry.path), fs.constants.W_OK);
  } catch (error) {
    return fanoutFail(
      "failed",
      `${entry.path} cannot be removed from its directory: ${(error as Error).message}; nothing was removed`,
      `fix the permissions of ${path.dirname(entry.path)}, then release again`,
      { ...out },
    );
  }
  const row = {
    actor: input.actor,
    fanout: plan.name,
    slice: slice.id,
    branch: slice.branch,
    path: entry.path,
    head: entry.head,
    uncommittedCount: out.dirty.length,
    uncommitted: rowSample(out.dirty),
    forced: input.force,
  };
  const refused = out.dirty.length > 0 && !input.force;
  // A worktree from before the token gets one for its release.
  const token = owned.token ?? randomBytes(16).toString("hex");
  // Record first: once the worktree is gone its state cannot be read back.
  const recorded = appendObserved(cwd, {
    ...row,
    ...(refused
      ? { type: "fanout.worktree.released", outcome: "refused" }
      : {
          type: "fanout.worktree.releasing",
          adminId: path.basename(admin),
          adminToken: token,
          dirExisted: owned.row.dirExisted === true,
          ...(owned.token ? {} : { minted: true }),
        }),
  });
  if (!recorded.ok)
    return fanoutFail(
      "unavailable",
      `cannot record the worktree state in the ledger (${recorded.error}); nothing was removed`,
    );
  if (refused) return dirtyFail(entry.path, slice, out.dirty, { ...out });
  const releasing = recorded.value as Row;
  /** Nothing was deleted: the worktree is as it was, and the row is closed. */
  const giveUp = (failed: FanoutError): FanoutError => {
    dropLock(admin, token);
    closeRow(cwd, releasing, input.actor, "stopped");
    return failed;
  };
  const unlocked = setLock(admin, RELEASING, token);
  if (unlocked)
    return giveUp(
      fanoutFail(
        "failed",
        `${entry.path} is not released: ${unlocked}; nothing was removed`,
        `see git worktree list --verbose, then release again`,
        { ...out },
      ),
    );
  const left = await stopWithin(entry.path, slice, input, env, out);
  if (left) return giveUp(left);
  if (!input.force) {
    // A process may have written on its way out.
    const late = uncommitted(entry.path);
    if (!Array.isArray(late)) return giveUp(late);
    out.dirty = late;
    if (late.length) return giveUp(dirtyFail(entry.path, slice, late, { ...out }));
  }
  const proof = proveOurs(cwd, entry.path, token);
  if (!proof.ok) return giveUp(notOurs(slice, entry.path, proof.what));
  const late = input.force ? undefined : lateChanges(admin, entry.path);
  const finished = finishRelease(cwd, plan, slice, entry.path, releasing, token, input.actor, late);
  return finished.ok ? removed(finished.data.scratch) : failure(finished);
}

/** Say what became of a create or release whose worktree is not removed: `moved` or `stopped`. */
const closeRow = (cwd: string, row: Row, actor: LedgerActor, outcome: string): void => {
  appendObserved(cwd, {
    type: "fanout.worktree.released",
    actor,
    fanout: row.fanout,
    slice: row.slice,
    branch: row.branch,
    path: row.path,
    head: row.head ?? null,
    outcome,
  });
};

const submodulesFail = (tree: string, out?: Record<string, unknown>) =>
  fanoutFail(
    "failed",
    `${tree} contains submodules, whose own commits would go with it; nothing was removed`,
    `push what they hold, then release with --force`,
    out,
  );

const insideFail = (tree: string, slice: Slice) =>
  fanoutFail(
    "blocked",
    `this command runs inside ${tree}`,
    `run it from the main checkout: workit fanout --cwd <main checkout> worktree release ${slice.id}`,
  );

const heldFail = (tree: string, held: ReturnType<typeof heldWithin>, out: ReleaseOutcome) =>
  fanoutFail(
    "blocked",
    `${tree} has a registered process this session may not stop: ${heldLines(held)}; nothing was removed`,
    `stop it (workit stop ${held[0].id}) or let its owner stop it, then release again`,
    { ...out },
  );

/** Stop the registered processes in `tree`; the failure when one still runs. */
async function stopWithin(
  tree: string,
  slice: Slice,
  input: ReleaseInput,
  env: NodeJS.ProcessEnv,
  out: ReleaseOutcome,
): Promise<FanoutError | null> {
  const stopped = await stopProcesses({ within: tree }, `released slice ${slice.id}`, {
    env,
    actor: input.actor,
    caller: input.actor.session ?? null,
  });
  out.procsStopped = stopped.stopped.map((proc) => proc.id);
  out.notes.push(...stopped.stopped.map((proc) => `stopped process ${proc.id} (${proc.cmd})`));
  const left = [...stopped.skipped, ...stopped.failed];
  return left.length
    ? fanoutFail(
        "blocked",
        `${tree} still runs a registered process: ${heldLines(left)}; nothing was removed`,
        `stop it (workit stop ${left[0].id}), then release again`,
        { ...out },
      )
    : null;
}

/** What `git status` lists in `worktree`, a judge's `.workit-scratch` left out; the failure when git cannot say. */
function uncommitted(worktree: string): string[] | FanoutError {
  const status = gitRun(worktree, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (!status.ok)
    return fanoutFail(
      "failed",
      `git status in ${worktree} failed: ${status.stderr.trim().split("\n")[0]}`,
      "nothing was removed; inspect the worktree by hand",
    );
  return porcelainEntries(status.stdout).filter(
    (line) => !line.slice(3).startsWith(`${SCRATCH_DIR}/`),
  );
}

/** Submodules as `git worktree remove` sees them: their repositories in the admin dir, or a gitlink. */
function hasSubmodules(worktree: string, admin: string): boolean {
  try {
    if (fs.readdirSync(path.join(admin, "modules")).length) return true;
  } catch {
    // None checked out.
  }
  return /^160000 /mu.test(gitRun(worktree, ["ls-files", "--stage"]).stdout);
}

/** `XY path` entries from porcelain v1 -z (a rename's source path is folded in). */
function porcelainEntries(stdout: string): string[] {
  const fields = nulList(stdout);
  const out: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    out.push(entry);
    if (entry[0] === "R" || entry[0] === "C") index += 1;
  }
  return out;
}

function unpushedCount(cwd: string, branch: string): number | null {
  const remote = pushRemoteName(cwd) ?? "origin";
  const local = resolveRef(cwd, `refs/heads/${branch}`);
  if (!local) return null;
  const tracking = resolveRef(cwd, `refs/remotes/${remote}/${branch}`);
  if (!tracking) return null;
  const count = gitRun(cwd, ["rev-list", "--count", `${tracking}..${local}`]);
  return count.ok ? Number(count.stdout.trim()) : null;
}
