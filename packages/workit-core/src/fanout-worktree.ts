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
// with the token, and `git worktree add --lock --reason "workit-creating
// <token>"`, which git writes before the first file. The lock goes once
// `fanout.worktree.created` is recorded; until then the next create finishes
// the worktree and a release removes it.
//
// release: refuses while the worktree has uncommitted changes unless forced,
// and records its `git status` in the ledger first
// (`fanout.worktree.releasing`). Then it renames the tree to the name that row
// holds, in one step, and deletes it there, with git's admin dir and the
// worker's out-of-tree scratch dir. `git worktree remove` would not do: when
// it fails half way it has dropped the admin dir and left a tree nobody owns.
// `fanout.worktree.released` comes last, so without it the next release or
// create goes on from what is left. The branch is kept. Both verbs hold the
// slice's lock, which a killed holder does not keep.
//
// Release only removes a worktree that `create` made for this fanout, slice
// and path, on the slice's branch or detached; never the main checkout, the
// one the command runs in, or a worktree someone else made there, not even
// with --force. "Made by create" is exact: create writes
// a random token into git's admin dir for the worktree
// (`.git/worktrees/<id>/workit-fanout-token`) and records it with the admin
// dir's id and inode; release and adopt need all three to match. A worktree
// removed by hand and re-added at the path gets a new admin dir without the
// token, on any filesystem (no birth time needed). A row from before the
// token is matched by time only, so release refuses --force for it. An empty
// directory that existed before `create` is left in place.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitBranch } from "./git/ops";
import { GIT_TIMEOUTS, gitCommonDir, pushRemoteName, resolveRef } from "./git/rev";
import type { ResolvedForge } from "./forge/resolve";
import { appendObserved, readLedger, type LedgerActor } from "./ledger";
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
import { removeTree } from "./core/remove-tree";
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
} from "./fanout";
import { withStackLock, withStackLockSync } from "./stack";

const SLOW = GIT_TIMEOUTS.worktree;
export const SCRATCH_DIR = ".workit-scratch";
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
  const ledger = readLedger(cwd);
  if (!ledger.ok) return [];
  return ledger.value.rows.filter(
    (row) =>
      String(row.type).startsWith("fanout.worktree.") &&
      row.fanout === plan.name &&
      row.slice === slice.id &&
      typeof row.path === "string" &&
      samePath(row.path, target),
  );
}

/** How the lock reason of a worktree whose create has not finished starts; the token follows. */
const CREATING_REASON = "workit-creating";
const creatingReason = (token: string): string => `${CREATING_REASON} ${token}`;
const isCreating = (entry: WorktreeEntry): boolean =>
  entry.lockReason?.split(" ")[0] === CREATING_REASON;

type Owned = {
  row: Row;
  /** The admin dir is the one the row recorded, not one that only fits its time. */
  exact: boolean;
  /** Its create never finished: what is missing, or null for a finished one. */
  begun: { token: string; admin: string } | null;
};

/**
 * The live row of the worktree at `entry`: the newest `created` one for this
 * fanout, slice and path, or the `creating` one of a create that did not
 * finish. Null once a later release removed that worktree (a row is void once
 * its worktree is gone), and unless the worktree there is the one it recorded.
 * `exact`: the admin dir's token, id and inode match the row, or (`creating`)
 * its lock carries the row's token. A row without a token (written before it)
 * matches when the admin dir is no older than the row, which a re-added
 * worktree also passes, so it is never exact. Anything else is someone else's
 * worktree.
 */
function ownedBy(cwd: string, plan: FanoutFile, slice: Slice, entry: WorktreeEntry): Owned | null {
  const rows = rowsAt(cwd, plan, slice, entry.path);
  const row = rows.findLast(
    ({ type }) => type === "fanout.worktree.created" || type === "fanout.worktree.creating",
  );
  if (!row || rows.some((later) => later.seq > row.seq && isRemoval(later))) return null;
  if (row.type === "fanout.worktree.creating") {
    if (typeof row.adminToken !== "string") return null;
    const admin = creatingAdmin(cwd, row.adminToken);
    return admin && entry.lockReason === creatingReason(row.adminToken)
      ? { row, exact: true, begun: { token: row.adminToken, admin } }
      : null;
  }
  const admin = adminDir(entry.path);
  if (!admin) return null;
  if (typeof row.adminToken === "string")
    return row.adminToken === admin.token && row.adminId === admin.id && row.adminIno === admin.ino
      ? { row, exact: true, begun: null }
      : null;
  const made = admin.birthMs ?? admin.mtimeMs;
  if (made + CLOCK_SLACK_MS < Date.parse(row.at)) return null;
  return { row, exact: false, begun: null };
}

const isRemoval = (row: Row): boolean =>
  row.type === "fanout.worktree.released" && row.outcome === "removed";

/** The admin dir whose lock carries `token`: found without the tree, which may be half there. */
function creatingAdmin(cwd: string, token: string): string | null {
  const common = gitCommonDir(cwd);
  if (!common) return null;
  const root = path.join(common, "worktrees");
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(root);
  } catch {
    return null;
  }
  const id = ids.find(
    (name) =>
      readBytes(path.join(root, name, "locked"))
        ?.toString()
        .trim() === creatingReason(token),
  );
  return id === undefined ? null : path.join(root, id);
}

/**
 * Git was killed while it wrote the files of a new worktree: it writes the
 * index last, so without one nobody has worked there yet.
 */
const isHalfWritten = (begun: Owned["begun"]): boolean =>
  begun !== null && !fs.existsSync(path.join(begun.admin, "index"));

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

/** The install log, in the worker's scratch dir (outside the worktree). */
const INSTALL_LOG = "deps-install.log";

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
function scratchProblem(dir: string, env: NodeJS.ProcessEnv): string | null {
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

const scratchBlocked = (problem: Error) =>
  fanoutFail(
    "blocked",
    `the worker scratch dir is not safe to use: ${problem.message}`,
    "move that path away (Workit makes it as a real directory this user owns), then run create again",
  );

/** Make the worker's scratch dir (mode 0700); an Error when its place is not safe to use. */
function ensureScratch(dir: string): string | Error {
  const problem = scratchProblem(dir, process.env);
  if (problem) return new Error(problem);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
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
  const ledger = readLedger(cwd);
  for (const row of ledger.ok ? ledger.value.rows : [])
    if (
      (row.type === "fanout.worktree.created" || row.type === "fanout.worktree.creating") &&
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
 * Remove a worker's out-of-tree scratch dir: only a real directory this user
 * owns under the scratch root, reached through no symlink (rm unlinks a
 * symlink inside it, never follows one). Its repo dir goes too once empty.
 * True when it was removed.
 */
export function removeWorkerScratch(dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (scratchProblem(dir, env) || !fs.existsSync(dir)) return false;
  removeTree(dir);
  const parent = path.dirname(path.resolve(dir));
  if (parent !== path.resolve(scratchRoot(env)))
    try {
      fs.rmdirSync(parent);
    } catch {
      // Another worker's scratch is still there.
    }
  return true;
}

/** The node_modules directories a cut short install left, removed: an install starts clean. */
function dropModules(dir: string, depth = 0): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(dir, entry.name);
    if (entry.name === "node_modules") removeTree(child);
    else if (depth < 2 && !entry.name.startsWith(".")) dropModules(child, depth + 1);
  }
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
  const pending = pendingRelease(cwd, plan, slice, target);
  if (pending) {
    const finished = finishRelease(cwd, plan, slice, target, pending, input.actor);
    if (!finished.ok) return finished;
  }
  let worktrees = listWorktrees(cwd);
  const localRef = `refs/heads/${slice.branch}`;
  let existing = worktrees.find((entry) => samePath(entry.path, target));
  const base = {
    fanout: plan.name,
    slice: slice.id,
    branch: slice.branch,
    base: slice.base,
    path: target,
  };
  let begun: ({ row: Row } & NonNullable<Owned["begun"]>) | null = null;
  if (existing) {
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
        `remove it yourself (git worktree remove ${target}) once you know what it holds`,
      );
    if (owned.begun) begun = { ...owned.begun, row: owned.row };
    // Killed between its last record and the unlock.
    else if (isCreating(existing)) gitRun(cwd, ["worktree", "unlock", existing.path]);
  }
  if (begun) {
    stopStrays(begun.token);
    if (isHalfWritten(begun)) {
      removeTree(existing?.path ?? target);
      removeTree(begun.admin);
      worktrees = listWorktrees(cwd);
      existing = undefined;
      begun = null;
    }
  }
  if (existing && !begun) {
    excludeScratch(cwd);
    const kept = ensureScratch(scratch);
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
          ...deps.notes,
        ],
      },
    };
  }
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
    if (existing?.branch === null) fs.rmSync(path.join(begun.admin, "index.lock"), { force: true });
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
    const intent = appendObserved(cwd, {
      type: "fanout.worktree.creating",
      actor: input.actor,
      fanout: plan.name,
      slice: slice.id,
      branch: slice.branch,
      path: target,
      scratch,
      mode,
      dirExisted,
      adminToken: token,
      ...(base.base === slice.base ? {} : { startBase: base.base }),
    });
    if (!intent.ok)
      return fanoutFail(
        "unavailable",
        `cannot record the worktree in the ledger (${intent.error}); nothing was made`,
      );
    const lock = ["--lock", "--reason", creatingReason(token)];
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
          // The worktree was made by this call a moment ago and is clean.
          gitRun(cwd, ["worktree", "unlock", target]);
          gitRun(cwd, ["worktree", "remove", target], SLOW);
        }
        return fanoutFail(
          branched.code,
          `workit git branch ${slice.branch} refused: ${branched.error}`,
          branched.unblock ??
            `fix the branch name in the plan, then workit fanout worktree create ${slice.id}`,
        );
      }
      notes.push(...branched.data.notes);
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
  const made = ensureScratch(scratch);
  if (made instanceof Error) return scratchBlocked(made);
  if (begun) dropModules(target);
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
  gitRun(cwd, ["worktree", "unlock", target]);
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
  const ledger = readLedger(cwd);
  const rows = ledger.ok ? ledger.value.rows : [];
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
  const ledger = readLedger(cwd);
  const rows = ledger.ok ? ledger.value.rows : [];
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
  /** The worker's out-of-tree scratch dirs removed with the worktree. */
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

/**
 * The `releasing` row of a release that moved the slice's tree away and did
 * not get to its end, or null. One that stopped before the move left the
 * worktree whole, so that is released (or used) like any other.
 */
function pendingRelease(cwd: string, plan: FanoutFile, slice: Slice, target: string): Row | null {
  const row = rowsAt(cwd, plan, slice, target).findLast(
    (candidate) => candidate.type !== "fanout.worktree.released" || isRemoval(candidate),
  );
  if (row?.type !== "fanout.worktree.releasing" || typeof row.aside !== "string") return null;
  return fs.existsSync(row.aside) || !fs.existsSync(target) ? row : null;
}

/**
 * The end of a release, from the moved tree on: git's admin dir, the tree, the
 * scratch dirs, then the record. Each step is skipped when an earlier run did
 * it, so a release that fails or is killed here goes on when it runs again.
 */
function finishRelease(
  cwd: string,
  plan: FanoutFile,
  slice: Slice,
  target: string,
  row: Row,
  actor: LedgerActor,
): FanoutResult<{ scratch: string[] }> {
  const aside = String(row.aside);
  let scratch: string[] = [];
  try {
    const common = gitCommonDir(cwd);
    const admin = common ? path.join(common, "worktrees", String(row.adminId)) : null;
    // The id alone may be a later worktree's; the inode is the dir's own to its last file.
    if (admin && fs.existsSync(admin) && worktreeDeps.stat(admin).ino.toString() === row.adminIno) {
      const token = readBytes(path.join(admin, FANOUT_TOKEN_FILE))?.toString().trim() ?? null;
      if (token === row.adminToken || !fs.existsSync(target)) removeTree(admin);
    }
    removeTree(aside);
    scratch = workerScratchesOf(cwd, target).filter((dir) => removeWorkerScratch(dir));
    if (row.dirExisted === true) fs.mkdirSync(target, { recursive: true });
  } catch (error) {
    return fanoutFail(
      "failed",
      `the worktree of slice ${slice.id} is released, but what is left of it cannot be deleted: ${(error as Error).message}`,
      `close what holds it open or fix its permissions, then workit fanout worktree release ${slice.id} goes on`,
      { path: target, left: aside },
    );
  }
  const recorded = appendObserved(cwd, {
    type: "fanout.worktree.released",
    actor,
    fanout: plan.name,
    slice: slice.id,
    branch: slice.branch,
    path: row.path,
    head: row.head,
    uncommittedCount: row.uncommittedCount,
    uncommitted: row.uncommitted,
    forced: row.forced,
    outcome: "removed",
  });
  return recorded.ok
    ? { ok: true, data: { scratch } }
    : fanoutFail(
        "unavailable",
        `the worktree of slice ${slice.id} is gone, but that cannot be recorded in the ledger (${recorded.error})`,
        `workit fanout worktree release ${slice.id} records it`,
      );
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
  const worktrees = listWorktrees(cwd);
  const index = worktrees.findIndex((entry) => samePath(entry.path, target));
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
  const finish = (row: Row): FanoutResult<ReleaseOutcome> => {
    const finished = finishRelease(cwd, plan, slice, target, row, input.actor);
    if (!finished.ok) return { ...finished, data: { ...out, ...finished.data } };
    out.removed = true;
    out.scratch = finished.data.scratch;
    if (out.unpushed)
      out.notes.push(`${slice.branch} is kept with ${out.unpushed} commit(s) not on the remote`);
    return { ok: true, data: out };
  };
  const pending = pendingRelease(cwd, plan, slice, target);
  if (pending) {
    out.head = typeof pending.head === "string" ? pending.head : null;
    out.dirty = Array.isArray(pending.uncommitted) ? pending.uncommitted.map(String) : [];
    out.forced = pending.forced === true;
    out.unpushed = unpushedCount(cwd, slice.branch);
    out.notes.push("went on with a release that had stopped before its end");
    return finish(pending);
  }
  if (index < 0) {
    if (fs.existsSync(target))
      return fanoutFail(
        "blocked",
        `${target} is not a worktree of this repository; nothing was removed`,
        "remove it yourself once you know what it holds",
      );
    out.notes.push(`no worktree at ${target}; nothing to release`);
    return { ok: true, data: out };
  }
  const entry = worktrees[index];
  if (index === 0)
    return fanoutFail("blocked", `${target} is the main checkout; it is never released`);
  if (inside(cwd, entry.path))
    return fanoutFail(
      "blocked",
      `this command runs inside ${entry.path}`,
      `run it from the main checkout: workit fanout --cwd <main checkout> worktree release ${slice.id}`,
    );
  if (entry.branch !== null && entry.branch !== `refs/heads/${slice.branch}`)
    return fanoutFail(
      "blocked",
      `${entry.path} is on ${entry.branch.replace(/^refs\/heads\//u, "")}, not slice ${slice.id}'s ${slice.branch}; nothing was removed`,
    );
  const owned = ownedBy(cwd, plan, slice, entry);
  if (!owned)
    return fanoutFail(
      "blocked",
      `${entry.path} was not made by workit fanout worktree create for slice ${slice.id} (no ledger row); nothing was removed`,
      `remove it yourself (git worktree remove ${entry.path}) once you know what it holds`,
    );
  if (input.force && !owned.exact)
    return fanoutFail(
      "blocked",
      `${entry.path} was created before workit recorded worktree identity, so it cannot be told from a worktree someone re-added there; --force is refused and nothing was removed`,
      `release it without --force, or remove it yourself (git worktree remove ${entry.path}) once you know what it holds`,
    );
  if (entry.locked && !isCreating(entry))
    return fanoutFail(
      "failed",
      `${entry.path} is locked${entry.lockReason ? ` (${entry.lockReason})` : ""}; nothing was removed`,
      `git worktree unlock ${entry.path}, then release again`,
    );
  out.head = entry.head;
  const caller = input.actor.session ?? null;
  const held = heldWithin(entry.path, { env, caller });
  if (held.length)
    return fanoutFail(
      "blocked",
      `${entry.path} has a registered process this session may not stop: ${heldLines(held)}; nothing was removed`,
      `stop it (workit stop ${held[0].id}) or let its owner stop it, then release again`,
      { ...out },
    );
  if (owned.begun) stopStrays(owned.begun.token);
  const admin = owned.begun?.admin ?? adminDir(entry.path)?.path ?? null;
  // Git never got to the end of its files: there is no work in them, and no status to read.
  const half = isHalfWritten(owned.begun);
  const dirty = half ? [] : uncommitted(entry.path);
  if (!Array.isArray(dirty)) return dirty;
  out.dirty = dirty;
  out.unpushed = unpushedCount(cwd, slice.branch);
  if (!input.force && !half && admin && hasSubmodules(entry.path, admin))
    return fanoutFail(
      "failed",
      `${entry.path} contains submodules, whose own commits would go with it; nothing was removed`,
      `push what they hold, then release again with --force`,
      { ...out },
    );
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
  const refuse = () =>
    fanoutFail(
      "blocked",
      `${entry.path} has ${out.dirty.length} uncommitted change${out.dirty.length === 1 ? "" : "s"} (${out.dirty.slice(0, 3).join(", ")}${out.dirty.length > 3 ? ", …" : ""}); recorded in the ledger, nothing removed`,
      `commit them on ${slice.branch} (workit git commit), or pass --force to drop them`,
      { ...out },
    );
  const refused = out.dirty.length > 0 && !input.force;
  // Record first: once the worktree is gone its state cannot be read back, and
  // this row is what a release that stops half way is finished by.
  const recorded = appendObserved(cwd, {
    ...row,
    ...(refused
      ? { type: "fanout.worktree.released", outcome: "refused" }
      : {
          type: "fanout.worktree.releasing",
          aside: path.join(
            path.dirname(entry.path),
            `.${path.basename(entry.path)}.releasing-${randomBytes(8).toString("hex")}`,
          ),
          adminId: admin ? path.basename(admin) : null,
          adminIno: admin ? worktreeDeps.stat(admin).ino.toString() : null,
          adminToken: admin
            ? (readBytes(path.join(admin, FANOUT_TOKEN_FILE))?.toString().trim() ?? null)
            : null,
          dirExisted: owned.row.dirExisted === true,
        }),
  });
  if (!recorded.ok)
    return fanoutFail(
      "unavailable",
      `cannot record the worktree state in the ledger (${recorded.error}); nothing was removed`,
    );
  if (refused) return refuse();
  const stopped = await stopProcesses({ within: entry.path }, `released slice ${slice.id}`, {
    env,
    actor: input.actor,
    caller,
  });
  out.procsStopped = stopped.stopped.map((proc) => proc.id);
  out.notes.push(...stopped.stopped.map((proc) => `stopped process ${proc.id} (${proc.cmd})`));
  const left = [...stopped.skipped, ...stopped.failed];
  if (left.length)
    return fanoutFail(
      "blocked",
      `${entry.path} still runs a registered process: ${heldLines(left)}; nothing was removed`,
      `stop it (workit stop ${left[0].id}), then release again`,
      { ...out },
    );
  if (!input.force && !half) {
    // A process may have written on its way out.
    const late = uncommitted(entry.path);
    if (!Array.isArray(late)) return late;
    out.dirty = late;
    if (late.length) {
      appendObserved(cwd, {
        ...row,
        type: "fanout.worktree.released",
        uncommittedCount: late.length,
        uncommitted: rowSample(late),
        outcome: "refused",
      });
      return refuse();
    }
  }
  const releasing = recorded.value as Row;
  try {
    // One step: before it the worktree is whole, after it the path is free.
    if (fs.existsSync(entry.path)) fs.renameSync(entry.path, String(releasing.aside));
  } catch (error) {
    return fanoutFail(
      "failed",
      `${entry.path} cannot be moved away: ${(error as Error).message}; nothing was removed`,
      "close what has it open (a shell, an editor, a server) or fix the permissions, then release again",
      { ...out },
    );
  }
  return finish(releasing);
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
