// Nothing a finished change made stays in the way (#653). After a merge, the
// branch's clean worktree (made by `workit fanout worktree create`, or under
// the managed root) and its local branch go, and the ledger says what went.
// `workit gc --worktrees` sweeps what earlier changes left: merged or
// squash-merged clean worktrees in Workit's places (the managed root
// `<state>/worktrees`, the pre-move root `~/.cache/workit-wt`, legacy
// `<repo>-wt`/`workit-wt` dirs beside a project, the temp dir), stale
// registrations, and local branches whose remote is gone once merged.
// A worktree is not deleted but moved to the trash beside it (trashWorktree)
// with its worker scratch dirs, and a deleted branch keeps a backup ref, both
// for TRASH_DAYS (a trash over TRASH_BYTES lets its oldest worktrees go
// sooner): git can hide work from every check, so a miss costs a restore
// (`workit gc --restore`).
// Ignored files under a regenerable dir (the built-in list, plus the repo's
// `cleanup.regenerable` globs in .workit/checks.json) do not keep a worktree
// and are deleted at once. What cannot be read is kept: a dirty, locked or
// unmerged worktree, the main checkout and the checkout the command runs in
// are kept and named. A slice worktree the merge ran inside is marked landed
// and goes once no process has its cwd there: at the end of that merge, else
// at the next merge or gc.
import { personLine } from "./person-command";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCheckConfig } from "../check-config";
import { defaultTrunk, gitRun, nulList, trunkRef } from "../fanout";
import {
  SCRATCH_DIR,
  TRASH_REASON,
  isTrashed,
  listWorktrees,
  registeredWorktrees,
  removeWorkerScratch,
  trashedScratchOf,
  workerScratchesOf,
  type WorktreeEntry,
} from "../fanout-worktree";
import { failure, success, type ForgeResult, type PrState } from "../forge/types";
import { gitRedirectsIn } from "../git/env-redirect";
import { gitDirs } from "../git/facts";
import {
  GIT_TIMEOUTS,
  currentBranch,
  gitNetwork,
  hasCommit,
  parseRemoteUrl,
  pushRemoteName,
  pushUrl,
  redactRemote,
  remoteNames,
  type GitNetworkAuth,
} from "../git/rev";
import { pushTargetIsStable } from "./pr-create";
import { t3WorktreesDirs } from "../hooks/t3-state";
import { FANOUT_TOKEN_FILE } from "../hooks/worktree-confine";
import {
  appendObserved,
  ledgerPath,
  parseKeepTarget,
  type KeepTarget,
  type LedgerActor,
  type ReadRow,
} from "../ledger";
import { resolveStore } from "../store/paths";
import { gitFlowOf, isProtectedTarget, resolveBranchPolicyFor } from "./branch";
import { activeSession } from "./live-session";
import { FRESH_MS, helperHold, sliceFacts, type SliceFacts } from "./cleanup-new-work";
import { workspaceReleaseTracks, trackBranches } from "./release-tracks";
import { heldWithin, stopProcesses } from "./procs";
import { removeTree } from "./remove-tree";
import { leaseDir, parseLease, staleReason } from "./resources";
import {
  classifyLockOwner,
  localLockHost,
  parseMetadataLockOrNull,
  processStartOf,
  TASK_STORE_LOCK,
} from "./store-lock";
import { isWorkitMarkerPath } from "./task-store";
import { legacyWorktreesDir, stateDir, worktreesDir } from "./workit-paths.mjs";
import { matchWorkspace, workspaceCleanup } from "./workspaces";
import { decisionRows } from "../ledger-queries";
import { askGitBytes, gitStep, unlessStopped } from "../git/run";

const SLOW = GIT_TIMEOUTS.worktree;
/** Dirty paths named in output and ledger rows. */
const DIRTY_SHOWN = 5;
/** Run once a dirty worktree is dealt with; gc removes it when it is merged and clean. */
export const RELEASE_COMMAND = "workit gc --worktrees --apply";

/** Where Workit makes worktrees: `<state>/worktrees/<repo>/<slice>`, never beside the project. */
export function managedWorktreeRoot(env: NodeJS.ProcessEnv = process.env): string {
  return worktreesDir(env);
}

/**
 * Every root whose worktrees are Workit's: the managed root, and the pre-move
 * `~/.cache/workit-wt` (its worktrees are never moved; they go once merged).
 */
export function managedWorktreeRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  return [worktreesDir(env), legacyWorktreesDir(env)];
}

/**
 * One comparable form for a path from git (`C:/Users/runneradmin/...`) and one
 * Workit computes (`C:\Users\RUNNER~1\...`): the real path (long names,
 * symlinks resolved; resolved as written when missing), `/` separators, and
 * case folded where the filesystem ignores case (as fanout's samePath does).
 */
const canonical = (target: string): string => {
  let real: string;
  try {
    real = fs.realpathSync.native(target);
  } catch {
    real = path.resolve(target);
  }
  const slashed = real.replace(/\\/gu, "/").replace(/\/+$/u, "");
  return process.platform === "win32" || process.platform === "darwin"
    ? slashed.toLowerCase()
    : slashed;
};

/** `child` is `parent` or under it, both read through `canonical`. */
const inside = (child: string, parent: string): boolean => {
  const from = canonical(parent);
  const to = canonical(child);
  return to === from || to.startsWith(from.endsWith("/") ? from : `${from}/`);
};

const missing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** The names in `dir`: none when it does not exist, null when it cannot be read. */
const namesIn = (dir: string): string[] | null => {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    return missing(error) ? [] : null;
  }
};

/** The text of `file`, or null when it cannot be read. */
const textOf = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** What `git <args>` prints, byte for byte (one char per byte), or null when it fails. */
const gitBytes = (cwd: string, args: string[], input = ""): string | null => {
  const run = askGitBytes(cwd, args, {
    input: Buffer.from(input, "latin1"),
    timeoutMs: SLOW,
    env: {
      ...process.env,
      PATH: process.env.PATH ?? "",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      LANGUAGE: "C",
    },
  });
  return run.ok ? run.stdout.toString("latin1") : null;
};

/**
 * Why no cleanup runs, or null: under a git hook's `GIT_INDEX_FILE`,
 * `GIT_DIR` and the like, git would judge another index or repository than the
 * worktree's own.
 */
const redirected = (): string | null => {
  const names = gitRedirectsIn(process.env);
  return names.length
    ? `no cleanup: ${names.join(", ")} set, so git would not read each worktree's own state`
    : null;
};

/** managed: under a managed root (current or pre-move); legacy: `<parent>/<repo>-wt/<x>`; scratch: the temp dir. */
export type WorktreePlace = "managed" | "legacy" | "scratch" | "other";

export function placeOf(worktree: string, env: NodeJS.ProcessEnv = process.env): WorktreePlace {
  if (managedWorktreeRoots(env).some((root) => inside(worktree, root))) return "managed";
  if (path.basename(path.dirname(canonical(worktree))).endsWith("-wt")) return "legacy";
  if ([os.tmpdir(), "/tmp"].some((dir) => fs.existsSync(dir) && inside(worktree, dir)))
    return "scratch";
  return "other";
}

/** Ours of before: `<parent>/<repo>-wt/<x>`, with its project at `<parent>/<repo>`. */
const isBesideProject = (worktree: string): boolean => {
  const dir = gitDirOf(worktree);
  // `<project>/.git/worktrees/<x>`
  return (
    dir !== null &&
    path.posix.dirname(canonical(worktree)) === `${canonical(path.resolve(dir, "../../.."))}-wt`
  );
};

/** `/<project>/<branch>`, and the repositories of a project that has several in `/<project>/<branch>-<16 hex>/`. */
const T3_THREAD = /^\/[^/]+\/(?:[^/]+|[^/]+-[0-9a-f]{16}(?:-\d+)?\/.+)$/u;

/**
 * A host's own worktree, and why it stays: Claude Code's `.claude/worktrees/agent-*`, or the one of a
 * thread in T3 Code. The host owns the directory, so Workit never removes it; its
 * branch goes once merged and checked out nowhere (`gc --branches`).
 */
const hostOwned = (worktree: string, env: NodeJS.ProcessEnv): string | null => {
  const at = canonical(worktree);
  if (/\/\.claude\/worktrees\/[^/]+$/u.test(at))
    return "a host-owned worktree (.claude/worktrees); the host removes it";
  // The person may have named a folder there in which others stand too, so only its own form counts.
  const isOfT3 =
    t3WorktreesDirs(env).some(
      (dir) => inside(at, dir) && T3_THREAD.test(at.slice(canonical(dir).length)),
    ) &&
    !managedWorktreeRoots(env).some((root) => inside(worktree, root)) &&
    !isBesideProject(worktree) &&
    !isFanoutWorktree(worktree);
  return isOfT3 ? "a worktree of a T3 Code thread; remove it there" : null;
};

/** The commit of a local branch, or null when there is none. */
const branchTip = (cwd: string, branch: string): string | null => {
  const tip = gitRun(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  return tip.ok ? tip.stdout.trim() : null;
};

/** What each git-dir entry says is under way; removing the worktree would lose its state. */
const OPERATIONS: readonly [string, string][] = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase or am"],
  ["BISECT_LOG", "bisect"],
  ["BISECT_START", "bisect"],
  ["MERGE_HEAD", "merge"],
  ["MERGE_AUTOSTASH", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["sequencer", "cherry-pick or revert sequence"],
];

/** The worktree's own git dir (`<common>/worktrees/<id>`), or null when git cannot say. */
const gitDirOf = (worktree: string): string | null => {
  const dir = gitRun(worktree, ["rev-parse", "--absolute-git-dir"]);
  return dir.ok ? dir.stdout.trim() : null;
};

/** "a <op> is in progress" when the worktree's own git dir holds one of OPERATIONS or cannot be read; else null. */
const operationInProgress = (worktree: string): string | null => {
  const dir = gitDirOf(worktree);
  const names = dir === null ? null : namesIn(dir);
  if (!names?.length) return "its git dir cannot be read";
  const found = OPERATIONS.find(([entry]) => names.includes(entry));
  return found ? `a ${found[1]} is in progress` : null;
};

/** The files of a git dir that name the branches a detached rebase or bisect works on. */
const WORKS_ON = [
  "rebase-merge/head-name",
  "rebase-merge/update-refs",
  "rebase-apply/head-name",
  "BISECT_START",
];

const worksOn = (admin: string, branch: string): boolean =>
  WORKS_ON.some((file) =>
    textOf(path.join(admin, file))
      ?.split(/\r?\n/u)
      .some((line) => line === `refs/heads/${branch}` || line === branch),
  );

/**
 * An operation under way anywhere in the repository (with `branch`: one that
 * works on that branch), read from the admin
 * dirs (the common git dir and each `<common>/worktrees/<id>/`), never
 * through a worktree's path: a locked worktree whose directory is away, or a
 * prunable one, still has its rebase state there. `unreadable` when an admin
 * dir cannot be listed (the caller keeps the branch: fail closed).
 */
export function operationsUnderway(
  cwd: string,
  branch?: string,
): { where: string; busy: string } | { unreadable: string } | null {
  const root = gitDirs(cwd)?.commonDir;
  if (!root) return { unreadable: `git rev-parse --git-common-dir failed in ${cwd}` };
  const admins = [root];
  try {
    const nested = path.join(root, "worktrees");
    if (fs.existsSync(nested))
      for (const name of fs.readdirSync(nested)) admins.push(path.join(nested, name));
  } catch {
    return { unreadable: `${path.join(root, "worktrees")} cannot be read` };
  }
  for (const admin of admins) {
    let names: Set<string>;
    try {
      names = new Set(fs.readdirSync(admin));
    } catch {
      return { unreadable: `${admin} cannot be read` };
    }
    const found = OPERATIONS.find(([entry]) => names.has(entry));
    if (!found || (branch !== undefined && !worksOn(admin, branch))) continue;
    let where = admin;
    try {
      // A linked worktree's admin dir names its `.git` file in `gitdir`.
      if (admin !== root)
        where = path.resolve(
          path.dirname(fs.readFileSync(path.join(admin, "gitdir"), "utf8").trim()),
        );
    } catch {
      // keep the admin dir as the place
    }
    return { where, busy: `a ${found[1]} is in progress` };
  }
  return null;
}

/** `workit fanout worktree create` marked this worktree's admin dir with its token. */
const isFanoutWorktree = (worktree: string): boolean => {
  const dir = gitDirOf(worktree);
  return dir !== null && fs.existsSync(path.join(dir, FANOUT_TOKEN_FILE));
};

/**
 * Settings under which git reads every file itself: no fsmonitor hook or
 * daemon, no untracked cache and no loose stat comparison answers for it.
 */
const FULL_READ = [
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.checkStat=default",
  "core.trustctime=true",
].flatMap((setting) => ["-c", setting]);

type StatusEntry = { code: string; file: string };

/**
 * `git status` entries, untracked files one by one; null when git cannot say.
 * A directory it cannot open is only a warning, and the files in it are
 * missing from the list, so that is "cannot say" too.
 */
function statusOf(checkout: string, flags: readonly string[]): StatusEntry[] | null {
  const status = gitRun(checkout, [
    ...FULL_READ,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    ...flags,
  ]);
  if (!status.ok || /could not open|unable to|cannot |Permission denied/iu.test(status.stderr))
    return null;
  const out: StatusEntry[] = [];
  const fields = nulList(status.stdout);
  for (let index = 0; index < fields.length; index++) {
    const line = fields[index];
    // A rename's source follows as its own field.
    if (line[0] === "R" || line[0] === "C") index++;
    out.push({ code: line.slice(0, 2), file: line.slice(3) });
  }
  return out;
}

/**
 * Ignored paths under these directories are rebuilt by a tool; removing them
 * loses nothing. Only ignored paths are matched, so a tracked `bin/` of
 * scripts never is. User secrets (`.env*`), databases and custom ignored files
 * are never listed here.
 */
const REGENERABLE = new Set([
  "node_modules",
  SCRATCH_DIR,
  "dist",
  "build",
  "bin",
  "target",
  "coverage",
  ".turbo",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".astro",
  ".vite",
  ".parcel-cache",
  ".cache",
  ".wrangler",
  "test-results",
  "playwright-report",
]);

/**
 * Multi-segment regenerable directories (contiguous path segments), so
 * `supabase/.temp` and `supabase/.branches` match at any depth without
 * matching an arbitrary `.temp/` or `.branches/` elsewhere.
 */
const REGENERABLE_NESTED: readonly (readonly [string, string])[] = [
  ["supabase", ".temp"],
  ["supabase", ".branches"],
];

/**
 * The repo's `cleanup.regenerable` globs (.workit/checks.json, read from
 * `cwd`); none when the config is missing or invalid, so nothing extra goes.
 */
export function repoRegenerable(cwd: string): string[] {
  const config = loadCheckConfig(cwd);
  return config.error ? [] : (config.regenerable ?? []);
}

/**
 * `file` (repo-relative, `/`-separated) is under a regenerable dir: one of its
 * segments is in the built-in list, a contiguous pair matches a built-in
 * nested dir, or it or a parent dir matches a repo glob. Anything nested under
 * such a dir counts, a `.env` included.
 */
const regenerablePath = (file: string, globs: readonly string[]): boolean => {
  const segments = file.replace(/\/+$/u, "").split("/");
  if (segments.some((segment) => REGENERABLE.has(segment))) return true;
  if (
    REGENERABLE_NESTED.some(([parent, child]) =>
      segments.some((segment, index) => segment === parent && segments[index + 1] === child),
    )
  )
    return true;
  return segments.some((_, index) => {
    const prefix = segments.slice(0, index + 1).join("/");
    return globs.some((glob) => matchWorkspace(glob, prefix));
  });
};

/**
 * An untracked path that is nobody's work: an old-runtime marker, or a
 * `node_modules` symlink (the rule `node_modules/` matches only directories,
 * so git calls the link untracked). Only the link goes, never its target.
 */
const isLeftover = (worktree: string, file: string): boolean => {
  if (isWorkitMarkerPath(worktree, file)) return true;
  if (path.posix.basename(file) !== "node_modules") return false;
  try {
    return fs.lstatSync(path.join(worktree, file)).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Where Claude Code writes type files by itself when a session runs in a plugin's checkout, and all it writes there. */
const HOST_TYPES = /(?:^|\/)\.claude-plugin\/types\/(.*)$/u;
const HOST_TYPE_FILES = new Set([
  ".gitignore",
  "tsconfig.json",
  "claude-code/index.d.ts",
  "claude-code-mcp/index.d.ts",
  "claude-code-tools/index.d.ts",
]);

/**
 * An ignored path that holds only files a host made by itself (HOST_TYPE_FILES,
 * exact): it keeps no worktree, and goes to the trash with it. Git names a
 * whole ignored directory, so every file in one is looked at.
 */
const isHostMade = (worktree: string, file: string): boolean => {
  const name = HOST_TYPES.exec(file)?.[1];
  if (name === undefined) return false;
  if (name !== "" && !name.endsWith("/")) return HOST_TYPE_FILES.has(name);
  try {
    return fs
      .readdirSync(path.join(worktree, file), { withFileTypes: true })
      .every((entry) =>
        entry.isDirectory()
          ? isHostMade(worktree, `${file}${entry.name}/`)
          : entry.isFile() && HOST_TYPE_FILES.has(`${name}${entry.name}`),
      );
  } catch {
    return false;
  }
};

const IGNORED_REASON = "ignored files that are not regenerable";

const listed = (paths: readonly string[]): string =>
  `${paths.slice(0, DIRTY_SHOWN).join(", ")}${paths.length > DIRTY_SHOWN ? `, … (${paths.length} in all)` : ""}`;

const count = (total: number, noun: string): string => `${total} ${noun}${total === 1 ? "" : "s"}`;

type Held = { paths: string[]; reason: string };

const UNREADABLE: Held = { paths: ["unreadable"], reason: "unreadable state" };

/** Another registered worktree inside `worktree`: moving this one would break it. */
function nestedHold(worktree: string): Held | null {
  const own = canonical(worktree);
  const registered = registeredWorktrees(worktree).map((entry) => path.resolve(entry.path));
  if (!registered.some((dir) => canonical(dir) === own)) return UNREADABLE;
  const inner = registered.filter(
    (dir) => canonical(dir) !== own && inside(dir, worktree) && fs.existsSync(dir),
  );
  return inner.length
    ? { paths: inner, reason: `another worktree inside it (${listed(inner)})` }
    : null;
}

/**
 * Why the worktree must stay, or null: uncommitted changes, ignored files no
 * tool rebuilds, a KEEP file, or another worktree inside it. Work git hides
 * from `git status` is not looked for: it goes to the trash with the tree.
 */
function keepReason(worktree: string, regenerable: readonly string[]): Held | null {
  const all = statusOf(worktree, ["--ignore-submodules=none", "--ignored=matching"]);
  if (all === null) return UNREADABLE;
  const dirty = all
    .filter(
      (entry) =>
        entry.code !== "!!" &&
        !entry.file.startsWith(`${SCRATCH_DIR}/`) &&
        !(entry.code === "??" && isLeftover(worktree, entry.file)),
    )
    .map((entry) => entry.file);
  if (dirty.length > 0)
    return {
      paths: dirty,
      reason: `${count(dirty.length, "uncommitted change")} (${listed(dirty)})`,
    };
  // `matching` names the path a rule matched, never an unignored parent that holds nothing else.
  const valuable = all
    .filter(
      (entry) =>
        entry.code === "!!" &&
        !regenerablePath(entry.file, regenerable) &&
        !isWorkitMarkerPath(worktree, entry.file) &&
        !isHostMade(worktree, entry.file),
    )
    .map((entry) => entry.file);
  if (valuable.length > 0)
    return { paths: valuable, reason: `${IGNORED_REASON} (${listed(valuable)})` };
  if (holdsKeep(path.join(worktree, SCRATCH_DIR)))
    return { paths: [SCRATCH_DIR], reason: `a ${KEEP_FILE} file in ${SCRATCH_DIR}` };
  return nestedHold(worktree);
}

export type ProcessCwd = { pid: number; name: string; cwd: string };

/** What reads the running processes' working directories; tests swap it. */
export const cwdProbe = {
  /** Every process whose cwd this user may read; null where Workit cannot tell (not Linux). */
  list: (): ProcessCwd[] | null => {
    if (process.platform !== "linux") return null;
    let names: string[];
    try {
      names = fs.readdirSync("/proc").filter((name) => /^\d+$/u.test(name));
    } catch {
      return null;
    }
    return names.flatMap((pid) => {
      try {
        const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
        const name = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
        return [{ pid: Number(pid), name, cwd }];
      } catch {
        // gone meanwhile, or another user's
        return [];
      }
    });
  },
};

/** Why `dir` cannot go yet: a process has its cwd in it (this one counts), or null. */
const processHold = (dir: string): string | null => {
  const own = { pid: process.pid, name: "workit", cwd: process.cwd() };
  const held = (cwdProbe.list() ?? [own]).filter(({ cwd }) => inside(cwd, dir));
  return held.length
    ? `a process runs in it (${held[0].name}, pid ${held[0].pid}${held.length > 1 ? `, and ${held.length - 1} more` : ""})`
    : null;
};

/**
 * Why `worktree` is in use right now, or null: it came back from the trash
 * less than a day ago, a live heavy-lease holder's cwd is inside it, a helper
 * other than `options.session` is at work on it (helperHold), or a session
 * outside `options.session`'s family was active there within the TTL
 * (activeSession; a running host pid alone does not count). `automatic`: nobody
 * asked for this cleanup, so that family counts too.
 */
export function liveHold(
  worktree: string,
  options: {
    env?: NodeJS.ProcessEnv;
    session?: string | null;
    automatic?: boolean;
    now?: number;
    /** A checkout of its repository, whose ledger is read already. */
    repo?: string;
  } = {},
): string | null {
  const env = options.env ?? process.env;
  const session = options.automatic ? null : (options.session ?? null);
  const restored = restoredHold(worktree);
  if (restored) return restored;
  const dir = leaseDir(env);
  const slots = namesIn(dir);
  if (!slots) return `the heavy leases cannot be read (${dir})`;
  for (const name of slots.filter((slot) => /^slot-\d+\.json$/u.test(slot))) {
    let text: string | null = null;
    try {
      text = fs.readFileSync(path.join(dir, name), "utf8");
    } catch (error) {
      if (missing(error)) continue;
      return `a heavy lease cannot be read (${path.join(dir, name)})`;
    }
    const lease = parseLease(text);
    if (lease?.cwd && inside(lease.cwd, worktree) && !staleReason(lease))
      return `a heavy lease holder runs in it (${lease.check}, pid ${lease.pid})`;
  }
  const active = activeSession(
    worktree,
    session,
    stateDir(env),
    options.now === undefined ? {} : { now: new Date(options.now) },
  );
  return active
    ? `another live session works in it (${active.session}${active.pid ? `, pid ${active.pid}` : ""})`
    : helperHold(worktree, {
        env,
        session,
        now: options.now ?? Date.now(),
        repo: options.repo ?? worktree,
      });
}

/** In the worktree's own git dir, so it goes with the worktree: the state its merge left it in. */
const LANDED_FILE = "workit-landed.json";

/**
 * The branch ref (null: detached) and commit a landed worktree was left at,
 * and the branch tip that merged (its commits are on no ref once the branch goes).
 */
type Landed = { branch: string | null; head: string; merged: string | null };

const landedFile = (worktree: string): string | null => {
  const dir = gitDirOf(worktree);
  return dir === null ? null : path.join(dir, LANDED_FILE);
};

/** Mark a managed worktree whose change merged: the next merge or gc may remove it unasked. */
const markLanded = (worktree: string, state: Landed): void => {
  const file = landedFile(worktree);
  try {
    if (file) fs.writeFileSync(file, JSON.stringify(state));
  } catch {
    // Unmarked, it waits for `gc --worktrees`.
  }
};

const landedState = (worktree: string): Landed | null => {
  const dir = gitDirOf(worktree);
  return dir === null ? null : landedIn(dir);
};

/** landedState, from the worktree's git dir. */
const landedIn = (admin: string): Landed | null => {
  try {
    const value = JSON.parse(
      fs.readFileSync(path.join(admin, LANDED_FILE), "utf8"),
    ) as Partial<Landed>;
    return typeof value?.head === "string"
      ? {
          head: value.head,
          branch: typeof value.branch === "string" ? value.branch : null,
          merged: typeof value.merged === "string" ? value.merged : null,
        }
      : null;
  } catch {
    return null;
  }
};

const unmarkLanded = (worktree: string): void => {
  const file = landedFile(worktree);
  if (file) fs.rmSync(file, { force: true });
};

const GONE = "another cleanup took it";

/**
 * What only the moment of removal can tell, read last: the worktree is still
 * on `branch` (null: detached) at `head`, nothing is under way in it, it
 * holds no work (keepReason), and no process or session is in it. The reason
 * it stays, or null.
 */
function removalCheck(
  worktree: string,
  at: Omit<Landed, "merged">,
  regenerable: readonly string[],
  use: { env: NodeJS.ProcessEnv; session: string | null; automatic?: boolean; repo: string },
): string | null {
  if (!fs.existsSync(worktree)) return GONE;
  const head = gitRun(worktree, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const branch = gitRun(worktree, ["symbolic-ref", "--quiet", "HEAD"]);
  if (!head.ok) return "unreadable state";
  if (head.stdout.trim() !== at.head || (branch.ok ? branch.stdout.trim() : null) !== at.branch)
    return "it moved during cleanup";
  return (
    keepReason(worktree, regenerable)?.reason ??
    operationInProgress(worktree) ??
    processHold(worktree) ??
    liveHold(worktree, use)
  );
}

/** A file of this name anywhere in a worker's scratch dir keeps the whole dir. */
const KEEP_FILE = "KEEP";

/** `dir` holds a KEEP file, or a directory that cannot be read; dependencies and git dirs are not searched. */
const holdsKeep = (dir: string): boolean => {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  return (
    entries.some((entry) => entry.name === KEEP_FILE) ||
    entries.some(
      (entry) =>
        entry.isDirectory() &&
        entry.name !== "node_modules" &&
        entry.name !== ".git" &&
        holdsKeep(path.join(dir, entry.name)),
    )
  );
};

/** Why a worker's scratch dir stays where it is, as the end of a line that names it; or null. */
const scratchHold = (dir: string): string | null => {
  // A symlink in its place is never followed (removeWorkerScratch refuses it).
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  if (holdsKeep(dir)) return ` holds a ${KEEP_FILE} file`;
  const busy = processHold(dir);
  return busy && `: ${busy}`;
};

/** The worker scratch dirs of a gone worktree that may go too; one that holds a KEEP file or a process stays, with a note. */
const freeScratches = (dirs: readonly string[], notes: string[]): string[] =>
  dirs.filter((dir) => {
    const held = scratchHold(dir);
    if (held) notes.push(`kept worker scratch ${dir}${held.replace(/^ /u, ": it ")}`);
    return !held;
  });

/** Bytes under a directory, symlinks not followed. */
export function directoryBytes(dir: string): number {
  let total = 0;
  const pending = [dir];
  while (pending.length) {
    const current = pending.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(file);
      else
        try {
          total += fs.lstatSync(file).size;
        } catch {
          // gone meanwhile
        }
    }
  }
  return total;
}

/**
 * Patches in one form whatever the user's config says: no external diff,
 * textconv or colour, submodule changes included, and whole from a
 * subdirectory too (`diff.relative` cuts it).
 */
const PATCH = [
  "-p",
  "--binary",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--submodule=short",
  "--ignore-submodules=none",
  "--no-relative",
];

/**
 * `git patch-id` of each patch in `diff`, whitespace included, as `[id,
 * commit]`. None where git cannot (`--verbatim` needs git 2.39): nothing is
 * then proven landed by patch id, so it is kept.
 */
const patchIds = (cwd: string, diff: string): string[][] =>
  (gitBytes(cwd, ["patch-id", "--verbatim"], diff) ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" "));

/**
 * The patch id of every commit `git log <args>` lists: "" for one that
 * changes nothing, null for one git gives no id for. A merge counts by what it
 * holds beyond merging its parents cleanly. Null when git cannot say.
 */
function commitPatches(cwd: string, args: string[]): Map<string, string | null> | null {
  const log = gitBytes(cwd, [
    "-c",
    "log.showRoot=true",
    "log",
    ...PATCH,
    "--diff-merges=remerge",
    "--no-show-signature",
    "--format=commit %H",
    ...args,
  ]);
  if (log === null) return null;
  const ids = new Map(patchIds(cwd, log).map(([id, sha]) => [sha, id]));
  // In a patch every other line starts with a sign, a space or a header word.
  const parts = log.split(/^commit ([0-9a-f]{40,64})$/mu);
  const out = new Map<string, string | null>();
  for (let at = 1; at < parts.length; at += 2)
    out.set(parts[at], parts[at + 1].trim() ? (ids.get(parts[at]) ?? null) : "");
  return out;
}

/** A commit with this patch id loses nothing: it changes nothing, or `landed` has its patch. */
const settled = (id: string | null | undefined, landed: ReadonlySet<string>): boolean =>
  id === "" || (typeof id === "string" && landed.has(id));

/** The trunk's patch ids since a merge base, by merge base. */
type TrunkPatches = Map<string, Set<string>>;

const trunkPatchesSince = (
  cwd: string,
  base: string,
  target: string,
  cache: TrunkPatches,
): Set<string> => {
  let landed = cache.get(base);
  if (!landed) {
    const log = gitBytes(cwd, [
      "log",
      ...PATCH,
      "--no-merges",
      "--no-show-signature",
      "--format=commit %H",
      `${base}..${target}`,
    ]);
    landed = new Set(log === null ? [] : patchIds(cwd, log).map(([id]) => id));
    cache.set(base, landed);
  }
  return landed;
};

export type MergeProof = "merged" | "squash-merged";

/**
 * Whether `tip` landed on `target`: an ancestor (merged), or its whole change
 * since the merge base is one commit's patch on `target`, whitespace included
 * (squash-merged). `patches` caches the target's patch ids per merge base.
 */
export function mergeProof(
  cwd: string,
  tip: string,
  target: string,
  patches: TrunkPatches = new Map(),
): MergeProof | null {
  if (gitRun(cwd, ["merge-base", "--is-ancestor", tip, target]).ok) return "merged";
  const base = gitRun(cwd, ["merge-base", target, tip]);
  if (!base.ok) return null;
  const from = base.stdout.trim();
  const diff = gitBytes(cwd, ["diff", ...PATCH, from, tip]);
  const own = diff ? patchIds(cwd, diff)[0]?.[0] : undefined;
  if (!own) return null;
  return trunkPatchesSince(cwd, from, target, patches).has(own) ? "squash-merged" : null;
}

/** Remove `dir` when it is empty; true when it went. */
const removeIfEmpty = (dir: string): boolean => {
  try {
    if (fs.readdirSync(dir).length) return false;
    fs.rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
};

/**
 * The managed `<repo>` dir or the legacy `-wt` dir that held a removed
 * worktree, once empty; then the pre-move root too, once nothing is left in it.
 */
const tidyParent = (
  worktree: string,
  place: WorktreePlace,
  env: NodeJS.ProcessEnv,
): string | null => {
  if (place !== "managed" && place !== "legacy") return null;
  const parent = path.dirname(worktree);
  if (!removeIfEmpty(parent)) return null;
  const old = legacyWorktreesDir(env);
  if (place === "managed" && canonical(path.dirname(parent)) === canonical(old)) removeIfEmpty(old);
  return parent;
};

const firstLine = (text: string): string => text.trim().split("\n")[0] ?? "";

/** The remote no longer has `branch` (`git ls-remote` found no such head); false when it cannot tell. */
export function remoteBranchGone(cwd: string, branch: string): boolean {
  if (!branch || branch.startsWith("-")) return false;
  const remote = pushRemoteName(cwd, branch) ?? "origin";
  const found = gitRun(
    cwd,
    ["ls-remote", "--exit-code", "--heads", remote, `refs/heads/${branch}`],
    GIT_TIMEOUTS.network,
  );
  // --exit-code: 2 = no matching ref; anything else (network, auth) is unknown.
  return found.status === 2;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a merged worktree and a deleted branch can be restored. */
const TRASH_DAYS = 14;
/** The size one repository's trash may reach before its oldest entries go early. */
const TRASH_BYTES = 5 * 1024 ** 3;
/** Beside the worktree, so the move never crosses volumes (it would fail). */
const TRASH_DIR = ".trash";
/** `<TRASH_REFS>/<yyyymmdd>[_<n>]/<branch>`: a deleted branch's tip. Local: Workit pushes and fetches named refs only. */
const TRASH_REFS = "refs/workit/trash";

/** A merged worktree in the trash; its lock reason (`git worktree list`) is all the state there is. */
export type TrashEntry = {
  /** What `workit gc --restore` takes. */
  name: string;
  path: string;
  /** Where it was, and where a restore puts it. */
  from: string;
  /** The branch it was on, or null when detached. */
  branch: string | null;
  /** The commit it was on. */
  head: string;
  /** When it was trashed (ISO), and the last day it is kept. */
  at: string;
  until: string;
};

export type TrashedBranch = { name: string; tip: string; ref: string; at: string; until: string };

/** The day `days` after `at`, as yyyy-mm-dd; "unknown" when `at` is no date. */
const dayAfter = (at: string, days: number): string => {
  const time = Date.parse(at);
  return Number.isNaN(time) ? "unknown" : new Date(time + days * DAY_MS).toISOString().slice(0, 10);
};

/** Why git refused `args`, or null when it ran. */
const gitError = (cwd: string, args: string[], timeoutMs?: number): string | null => {
  const run = gitRun(cwd, args, timeoutMs);
  return run.ok ? null : firstLine(run.stderr).replace(/^fatal: /u, "") || `git ${args[0]} failed`;
};

/** The directory name a stamp carries; `fallback` when it is no plain name. */
const slugOf = (stamped: string, fallback: string): string => {
  try {
    return path.basename(decodeURIComponent(stamped)) || fallback;
  } catch {
    return fallback;
  }
};

/** Still where it was: a trash move that has not happened yet, or was cut short. */
const unmoved = (entry: TrashEntry): boolean => entry.path === entry.from;

/** The worktrees in the trash: locked ones whose reason starts with TRASH_REASON. */
export const trashEntries = (cwd: string): TrashEntry[] =>
  registeredWorktrees(cwd)
    .filter(isTrashed)
    .map((entry) => {
      const [, at = "", branch = "-", head = "", slug = ""] = (entry.lockReason ?? "").split(" ");
      const now = path.resolve(entry.path);
      const dir = path.dirname(now);
      return {
        name: path.basename(now),
        path: now,
        from:
          path.basename(dir) === TRASH_DIR
            ? path.join(path.dirname(dir), slugOf(slug, path.basename(now)))
            : now,
        branch: branch === "-" ? null : branch,
        head,
        at,
        until: dayAfter(at, TRASH_DAYS),
      };
    });

/** Where git has the worktree of the git dir `admin`, or null when it cannot be read. */
const treeOf = (admin: string): string | null => {
  const link = textOf(path.join(admin, "gitdir"))?.trim();
  return link ? path.dirname(path.resolve(admin, link)) : null;
};

/** The git dir of every linked worktree, by worktree path; read from the admin dirs, so of one that is away too. */
const adminDirs = (cwd: string): Map<string, string> => {
  const out = new Map<string, string>();
  const common = gitRun(cwd, ["rev-parse", "--git-common-dir"]);
  if (!common.ok) return out;
  const root = path.join(path.resolve(cwd, common.stdout.trim()), "worktrees");
  for (const name of namesIn(root) ?? []) {
    const admin = path.join(root, name);
    const tree = treeOf(admin);
    if (tree) out.set(tree, admin);
  }
  return out;
};

/** What linkSync says where the filesystem has no hard links. */
const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"]);

/** A name beside `file` that no other process writes, on another machine or after this pid is used again either. */
const draftOf = (file: string): string =>
  path.join(path.dirname(file), `workit-draft-${process.pid}-${randomUUID().slice(0, 8)}`);

/** Write `file` whole or not at all: who reads it, also after a kill, finds the old text or the new one. */
const writeWhole = (file: string, text: string): void => {
  const draft = draftOf(file);
  try {
    fs.writeFileSync(draft, text);
    fs.renameSync(draft, file);
  } finally {
    fs.rmSync(draft, { force: true });
  }
};

/**
 * Create `file` with its text in one step, so nobody sees it empty; throws
 * EEXIST when it is there, before it writes a draft: whoever only waits leaves
 * nothing in a directory that the owner may be deleting.
 */
const createWhole = (file: string, text: string): void => {
  if (fs.existsSync(file)) throw Object.assign(new Error(`${file} exists`), { code: "EEXIST" });
  const draft = draftOf(file);
  try {
    fs.writeFileSync(draft, text);
    fs.linkSync(draft, file);
  } catch (error) {
    if (!NO_LINKS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    fs.writeFileSync(file, text, { flag: "wx" });
  } finally {
    fs.rmSync(draft, { force: true });
  }
};

/** In a worktree's git dir: who moves, purges or restores it now. */
const CLAIM_FILE = "workit-claim";

/** This process's start time, read once: macOS spawns `ps` for it, and a sweep claims every branch it deletes. */
let ownStart: string | null = null;

/**
 * Create the claim file `name` in `dir`: a function that releases it, or why
 * it cannot be had. A claim whose owner died is not removed but followed by
 * one named after it, which only one process can create; the last of that
 * chain holds. The first file goes first on release, so whoever still finds it
 * knows that the chain is whole.
 */
const claimIn = (dir: string, name: string): (() => void) | string => {
  const first = path.join(dir, name);
  ownStart ??= processStartOf(process.pid);
  const mine = JSON.stringify({
    pid: process.pid,
    processStart: ownStart,
    host: localLockHost(),
    nonce: randomUUID(),
  });
  for (;;) {
    const dead: { file: string; text: string }[] = [];
    let file = first;
    try {
      for (;;)
        try {
          createWhole(file, mine);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const text = fs.readFileSync(file, "utf8");
          const owner = parseMetadataLockOrNull(text);
          const age = Date.now() - fs.statSync(file).mtimeMs;
          if (classifyLockOwner(owner, age, localLockHost(), TASK_STORE_LOCK).state !== "stale")
            return `another cleanup, purge or restore is working on it${owner ? ` (pid ${owner.pid})` : ""}; try again`;
          dead.push({ file, text });
          file = `${first}-${owner?.nonce ?? `torn-${dead.length}`}`;
        }
    } catch (error) {
      if (!missing(error)) return (error as Error).message;
      if (!fs.existsSync(dir)) return GONE;
      // Released while it was read.
      continue;
    }
    const expected = dead[0]?.text ?? mine;
    if (textOf(first) === expected)
      return () => {
        // A purge removes the git dir, and a new worktree may have its name by now.
        if (textOf(first) !== expected) return;
        for (const old of [...dead.map((claim) => claim.file), file])
          fs.rmSync(old, { force: true });
      };
    fs.rmSync(file, { force: true });
  }
};

/** Claim a worktree, so that a cleanup, a purge and a restore of it never overlap. */
const claimWorktree = (admin: string | undefined): (() => void) | string =>
  admin ? claimIn(admin, CLAIM_FILE) : "its git dir cannot be found";

/** In the common git dir, one per branch (`<BRANCH_CLAIM><hash of its name>`): who deletes, restores or forgets it now. */
const BRANCH_CLAIM = "workit-branch-";
/** Beside it (`<RESTORED_MARK><hash of the exact name>`): the restore that brought the branch back, which no cleanup undoes for RESTORED_DAYS. */
const RESTORED_MARK = "workit-restored-";

const nameHash = (name: string): string =>
  createHash("sha256").update(name).digest("hex").slice(0, 32);

/** The end of a branch's claim. Lower case: `X` and `x` are one ref file where the filesystem ignores case. */
const branchHash = (branch: string): string => nameHash(branch.toLowerCase());

const restoredMark = (cwd: string, branch: string): string | null => {
  const common = gitDirs(cwd)?.commonDir;
  return common ? path.join(common, `${RESTORED_MARK}${nameHash(branch)}`) : null;
};

const RESTORED_DAYS = 7;
/** When (ms) which branch was restored, and at which commit. */
type Restored = { at: number; branch: string; tip: string };

const readMark = (file: string): Restored | null => {
  try {
    const mark = JSON.parse(textOf(file) ?? "null") as Partial<Restored> | null;
    return typeof mark?.at === "number" &&
      !Number.isNaN(new Date(mark.at).getTime()) &&
      typeof mark.branch === "string" &&
      typeof mark.tip === "string"
      ? { at: mark.at, branch: mark.branch, tip: mark.tip }
      : null;
  } catch {
    return null;
  }
};

/** A killed write leaves a draft that tidyBranchClaims removes. */
const writeMark = (file: string, mark: Restored): void => writeWhole(file, JSON.stringify(mark));

/** Why no cleanup takes `branch` at `tip`: it was restored there in the last RESTORED_DAYS; else null. */
const restoredBranchHold = (cwd: string, branch: string, tip: string): string | null => {
  const file = restoredMark(cwd, branch);
  const mark = file ? readMark(file) : null;
  if (mark?.branch !== branch || mark.tip !== tip) return null;
  if (Date.now() - mark.at >= RESTORED_DAYS * DAY_MS) return null;
  const at = new Date(Math.min(mark.at, Date.now())).toISOString();
  return `restored ${at.slice(0, 10)}, kept until ${dayAfter(at, RESTORED_DAYS)}`;
};

/**
 * Run `act` while no other process deletes the branch, drops a backup ref of
 * it or restores it; `held` answers when one does. Whoever needs a claim of a
 * worktree too takes that one first.
 */
const underBranch = <T>(
  cwd: string,
  branch: string,
  act: () => T,
  held: (reason: string) => T,
): T => {
  const common = gitDirs(cwd)?.commonDir;
  const claim = common
    ? claimIn(common, `${BRANCH_CLAIM}${branchHash(branch)}`)
    : "its git dir cannot be found";
  if (typeof claim === "string") return held(claim);
  try {
    return act();
  } finally {
    claim();
  }
};

/**
 * Remove the branch claims, and drafts of one, that killed processes left, for
 * nobody else may ask for that branch again; and the marks of restores that
 * are over: too old, or the branch is gone.
 */
const tidyBranchClaims = (cwd: string): void => {
  if (redirected()) return;
  const common = gitDirs(cwd)?.commonDir;
  const names = (common && namesIn(common)?.filter((name) => name.startsWith("workit-"))) || [];
  if (!common || !names.length) return;
  const attempt = (act: () => void) => {
    try {
      act();
    } catch {
      // Not ours to change, or a read-only git dir: it stays.
    }
  };
  const remove = (name: string) =>
    attempt(() => fs.rmSync(path.join(common, name), { force: true }));
  const claims = names.filter((name) => name.startsWith(BRANCH_CLAIM));
  for (const first of new Set(claims.map((name) => name.split("-").slice(0, 3).join("-")))) {
    const claim = claimIn(common, first);
    if (typeof claim === "string") continue;
    // Without its first file a chain is what a killed release left.
    if (!names.includes(first)) for (const name of claims) if (name.startsWith(first)) remove(name);
    claim();
  }
  for (const name of names) {
    if (name.startsWith(RESTORED_MARK)) {
      const file = path.join(common, name);
      // One that nobody can read holds nothing and stays: its branch, and so its claim, is unknown.
      const branch = readMark(file)?.branch;
      if (branch === undefined) continue;
      // Read again under the claim: a restore writes the mark before it makes the branch.
      underBranch(
        cwd,
        branch,
        () => {
          const mark = readMark(file);
          if (!restoredBranchHold(cwd, branch, branchTip(cwd, branch) ?? "")) remove(name);
          // The clock was ahead: its days count from now.
          else if (mark && mark.at > Date.now())
            attempt(() => writeMark(file, { ...mark, at: Date.now() }));
        },
        () => {},
      );
    }
    if (!/^workit-draft-\d+(?:-[\da-f]+)?$/u.test(name)) continue;
    const at = fs.statSync(path.join(common, name), { throwIfNoEntry: false })?.mtimeMs;
    if (at !== undefined && Date.now() - at > 60_000) remove(name);
  }
};

/** In the trashed worktree's git dir: the inode of its trash dir, the tree's size, and that a purge began to delete it. */
const TRASHED_FILE = "workit-trashed.json";
type TrashRecord = { dir: number | null; bytes: number | null; purging: boolean };

const readRecord = (admin: string | undefined): TrashRecord | null => {
  const text = admin ? textOf(path.join(admin, TRASHED_FILE)) : null;
  try {
    const value = text ? (JSON.parse(text) as Partial<TrashRecord>) : null;
    return (
      value && {
        dir: typeof value.dir === "number" ? value.dir : null,
        bytes: typeof value.bytes === "number" ? value.bytes : null,
        purging: value.purging === true,
      }
    );
  } catch {
    return null;
  }
};

const writeRecord = (admin: string, tree: string, bytes: number | null, purging: boolean): void => {
  const record: TrashRecord = { dir: fs.statSync(path.dirname(tree)).ino, bytes, purging };
  writeWhole(path.join(admin, TRASHED_FILE), JSON.stringify(record));
};

/** In the trashed worktree's git dir: its worker scratch dirs, each with its own place, its place in the trash and its mark. */
const SCRATCH_FILE = "workit-scratch.json";
/** In a scratch dir that is in the trash: the mark of the entry it belongs to. Its place alone proves nothing: a later slice of that name gets the same one. */
const SCRATCH_MARK = ".workit-trashed";
type TrashedScratch = { from: string; path: string; mark: string };
const UNMARKED = "nothing in it says that it belongs to this entry";

/**
 * The scratch dirs recorded for the worktree of `admin` that are in the trash:
 * `ours` has its mark; without one it is in doubt, so nothing touches it. One
 * with another mark is another entry's, and not listed.
 */
const scratchesIn = (admin: string | undefined): (TrashedScratch & { ours: boolean })[] => {
  try {
    const list = JSON.parse(
      (admin && textOf(path.join(admin, SCRATCH_FILE))) || "[]",
    ) as TrashedScratch[];
    return list.flatMap(({ from, path: at, mark }) => {
      if (typeof from !== "string" || typeof at !== "string" || !fs.existsSync(at)) return [];
      const found = textOf(path.join(at, SCRATCH_MARK));
      return found === null || found === mark
        ? [{ from, path: at, mark, ours: found !== null }]
        : [];
    });
  } catch {
    return [];
  }
};

const recordScratches = (admin: string, list: readonly TrashedScratch[]): void =>
  writeWhole(
    path.join(admin, SCRATCH_FILE),
    JSON.stringify(list.map(({ from, path: at, mark }) => ({ from, path: at, mark }))),
  );

const unmarkScratch = (dir: string): void =>
  fs.rmSync(path.join(dir, SCRATCH_MARK), { force: true });

/** What a trashed worktree's scratch dirs need: where they are, whose state dir, and where to say what stayed. */
type ScratchMove = { dirs: readonly string[]; env: NodeJS.ProcessEnv; notes: string[] };

/**
 * Move the scratch dirs of a worktree to the trash with its entry `name`;
 * those that went. Where each goes is recorded first, then it is marked, so a
 * cleanup killed midway leaves none that a restore or a purge does not know.
 */
const trashScratches = (admin: string, name: string, move: ScratchMove): string[] => {
  const places = freeScratches(move.dirs, move.notes).flatMap((from) => {
    const at = trashedScratchOf(from, name, move.env);
    if (at === null) return [];
    const mark = randomUUID();
    return [{ from, path: fs.existsSync(at) ? `${at}-${mark.slice(0, 8)}` : at, mark }];
  });
  if (!places.length) return [];
  const failed = (from: string, error: unknown) => {
    move.notes.push(`kept worker scratch ${from}: ${(error as Error).message}`);
    return false;
  };
  try {
    // One that a restore had to leave in the trash goes on with its worktree.
    recordScratches(admin, [...scratchesIn(admin), ...places]);
  } catch (error) {
    for (const { from } of places) failed(from, error);
    return [];
  }
  return places
    .filter(({ from, path: at, mark }) => {
      try {
        fs.mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 });
        writeWhole(path.join(from, SCRATCH_MARK), mark);
        fs.renameSync(from, at);
        return true;
      } catch (error) {
        return failed(from, error);
      }
    })
    .map(({ from }) => from);
};

/** Remove the dirs that held a trashed scratch, once empty: `.trash/<name>`, `.trash` and the repo's. */
const tidyScratch = (at: string): void => {
  const entry = path.dirname(at);
  if (removeIfEmpty(entry) || !fs.existsSync(entry))
    if (removeIfEmpty(path.dirname(entry))) removeIfEmpty(path.dirname(path.dirname(entry)));
};

/** Put the scratch dirs of a restored worktree back, never over what is there now; the record keeps only those that stay in the trash. */
const restoreScratches = (admin: string, notes: string[]): void => {
  for (const { from, path: at, ours } of scratchesIn(admin)) {
    const stays = `its worker scratch stays in ${at}`;
    if (!ours) {
      notes.push(`${stays}: ${UNMARKED}`);
      continue;
    }
    try {
      if (fs.lstatSync(from, { throwIfNoEntry: false }) && !removeIfEmpty(from)) {
        notes.push(`${stays}: ${from} is taken`);
        continue;
      }
      fs.mkdirSync(path.dirname(from), { recursive: true, mode: 0o700 });
      fs.renameSync(at, from);
      unmarkScratch(from);
      tidyScratch(at);
      notes.push(`its worker scratch is back in ${from}`);
    } catch (error) {
      notes.push(
        `${fs.existsSync(at) ? stays : `its worker scratch is back in ${from}`}: ${(error as Error).message}`,
      );
    }
  }
  try {
    if (fs.existsSync(path.join(admin, SCRATCH_FILE))) recordScratches(admin, scratchesIn(admin));
  } catch {
    // What is back has no place in the trash any more, and the marks tell a later one apart.
  }
};

/** Why a trashed scratch dir keeps its entry in the trash, or null. */
const trashedScratchHold = (admin: string | undefined, env: NodeJS.ProcessEnv): string | null => {
  for (const { path: at, ours } of scratchesIn(admin)) {
    const held =
      (ours ? null : `: ${UNMARKED}`) ??
      scratchHold(at) ??
      (trashedScratchOf(at, "-", env) ? null : " is not a scratch dir of this state dir");
    if (held) return `its worker scratch ${at}${held}`;
  }
  return null;
};

/**
 * Why a trash entry whose tree is missing is not known to be deleted, or null:
 * its trash dir is missing or another one, as when the state dir was moved or
 * is not mounted. Only with that very dir there, by its record, was the tree
 * deleted by hand.
 */
const unreachable = (cwd: string, entry: TrashEntry, record: TrashRecord | null): string | null => {
  const dir = path.dirname(entry.path);
  try {
    fs.lstatSync(entry.path);
    return null;
  } catch (error) {
    if (missing(error))
      try {
        if (record?.dir === fs.statSync(dir).ino) return null;
      } catch {
        // The dir is away too.
      }
  }
  return `${entry.path} cannot be reached: its directory was moved, unmounted or deleted; if it is gone for good, the user runs \`${personLine(["git", "-C", path.resolve(cwd), "worktree", "remove", "--force", "--force", entry.path])}\``;
};

/** Remove an empty trash dir, unless an entry is still registered there: a missing dir reads as unreachable. */
const tidyTrash = (cwd: string, dir: string): void => {
  if (!trashEntries(cwd).some((entry) => path.dirname(entry.path) === dir)) removeIfEmpty(dir);
};

/** Point a trashed tree's HEAD at its commit. Not `git switch --detach`: that runs the post-checkout hook. */
const detachTrashed = (tree: string, head: string): string | null =>
  gitError(tree, ["update-ref", "--no-deref", "HEAD", head, head]);

/** The branches trashed trees are still on: a cleanup was cut short, or is under way. */
const attachedTrash = (
  cwd: string,
): { entry: TrashEntry; branch: string; head: string | null }[] => {
  const entries = new Map(trashEntries(cwd).map((entry) => [entry.path, entry]));
  return registeredWorktrees(cwd).flatMap(({ path: tree, branch, head }) => {
    const entry = entries.get(path.resolve(tree));
    return entry && branch ? [{ entry, branch, head }] : [];
  });
};

/** Finish what a cleanup killed between the move and the detach left; the branch may go only then. */
const finishTrash = (cwd: string): void => {
  const attached = attachedTrash(cwd).filter(
    ({ entry, head }) => !unmoved(entry) && head === entry.head,
  );
  const admins = attached.length ? adminDirs(cwd) : null;
  for (const { entry } of attached) {
    const claim = claimWorktree(admins?.get(entry.path));
    if (typeof claim === "string") continue;
    detachTrashed(entry.path, entry.head);
    claim();
  }
};

/** The deleted branches with a backup ref, oldest first. */
export const trashedBranches = (cwd: string): TrashedBranch[] =>
  gitRun(cwd, ["for-each-ref", "--format=%(refname)%09%(objectname)", TRASH_REFS])
    .stdout.split("\n")
    .flatMap((line) => {
      const [ref, tip] = line.split("\t");
      const [, y, m, d, name] =
        /^refs\/workit\/trash\/(\d{4})(\d\d)(\d\d)(?:_\d)?\/(.+)$/u.exec(ref) ?? [];
      if (!name) return [];
      const at = `${y}-${m}-${d}`;
      return [{ name, tip, ref, at, until: dayAfter(at, TRASH_DAYS) }];
    });

/** Keep `tip` under TRASH_REFS before its branch is deleted, returning the backup ref written. */
function backupBranchRef(
  cwd: string,
  branch: string,
  tip: string,
): { ok: true; ref: string; existed: boolean } | { ok: false; error: string } {
  const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  let failed: string | null = null;
  // Another tip of the same name today, or `x` beside `x/y`, needs a place of its own (`_` sorts after `/`).
  for (let nth = 1; nth < 10; nth++) {
    const ref = `${TRASH_REFS}/${day}${nth > 1 ? `_${nth}` : ""}/${branch}`;
    const there = gitRun(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    if (there.ok && there.stdout.trim() === tip) return { ok: true, ref, existed: true };
    failed = gitError(cwd, ["update-ref", ref, tip, ""]);
    if (failed === null) return { ok: true, ref, existed: false };
  }
  return { ok: false, error: `no backup ref (${failed})` };
}

/** Keep `tip` under TRASH_REFS before its branch is deleted; why it cannot, or null. */
function backupBranch(cwd: string, branch: string, tip: string): string | null {
  const backed = backupBranchRef(cwd, branch, tip);
  return backed.ok ? null : backed.error;
}

/** Refs each worktree has for itself. */
const OWN_REFS = ["refs/worktree", "refs/bisect", "refs/rewritten"];

/** Where a trashed worktree's own refs are pinned, by its stamp. */
const pinsOf = (at: string, head: string): string =>
  `refs/workit/trashed/${at.replace(/\D/gu, "")}-${head.slice(0, 12)}`;

/**
 * `git gc` run in one worktree does not see another's own refs, so what only
 * they reach would be pruned: a shared ref holds each while it is in the
 * trash. Why one cannot be made, or null.
 */
const pinOwnRefs = (worktree: string, pins: string): string | null => {
  const own = gitRun(worktree, ["for-each-ref", "--format=%(refname) %(objectname)", ...OWN_REFS]);
  if (!own.ok) return firstLine(own.stderr);
  for (const line of own.stdout.split("\n").filter(Boolean)) {
    const [ref, sha] = line.split(" ");
    const failed = gitError(worktree, ["update-ref", ref.replace(/^refs/u, pins), sha]);
    if (failed) return failed;
  }
  return null;
};

const unpin = (cwd: string, pins: string): void => {
  const refs = gitRun(cwd, ["for-each-ref", "--format=%(refname)", pins]);
  for (const ref of refs.stdout.split("\n").filter(Boolean)) gitRun(cwd, ["update-ref", "-d", ref]);
};

/** Delete the ignored files a tool rebuilds: nearly all of a trashed tree's size. A worker's notes in it go with the tree. */
const dropRegenerable = (tree: string, globs: readonly string[]): void => {
  for (const { code, file } of statusOf(tree, ["--ignored=matching"]) ?? [])
    if (code === "!!" && file.split("/")[0] !== SCRATCH_DIR && regenerablePath(file, globs))
      try {
        // Without the slash: a link goes, never what it points at.
        removeTree(path.join(tree, file.replace(/\/+$/u, "")));
      } catch {
        // It goes with the tree.
      }
};

/**
 * Lock `worktree` as `git worktree lock --reason` does, but never over a lock
 * made meanwhile, and with its text at once: an empty one is what `git worktree
 * lock` without a reason writes, so a cleanup killed in between must not leave
 * that. Why it cannot be had, or null.
 */
const takeLock = (worktree: string, admin: string, reason: string): string | null => {
  const file = path.join(admin, "locked");
  try {
    createWhole(file, `${reason}\n`);
    return null;
  } catch (error) {
    if (!fs.existsSync(worktree)) return GONE;
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return (error as Error).message;
  }
  try {
    const held = fs.readFileSync(file, "utf8").trim();
    if (held.startsWith(TRASH_REASON)) return "a cleanup that was cut short has locked it";
    return held ? `it is locked: ${firstLine(held)}` : "it is locked";
  } catch {
    return "it is locked";
  }
};

const isAt = (admin: string, place: string): boolean => {
  const tree = treeOf(admin);
  return tree !== null && canonical(tree) === canonical(place);
};

/**
 * Move the worktree of `admin`; why it is not at `to`, or null. Git puts it
 * inside a directory that came to be at `to` meanwhile and calls that done, so
 * where it is now is read from its own git dir, and only that goes back.
 */
const moveTree = (cwd: string, admin: string, from: string, to: string): string | null => {
  const move = (source: string, target: string) =>
    gitError(cwd, ["worktree", "move", "--force", "--force", source, target], SLOW);
  const failed = move(from, to);
  if (failed !== null || isAt(admin, to)) return failed;
  const taken = `${to} was taken meanwhile`;
  const now = treeOf(admin);
  if (now === null) return `${taken}, and its git dir cannot be read`;
  // An empty trash dir may have been removed since.
  fs.mkdirSync(path.dirname(from), { recursive: true });
  const stuck = fs.existsSync(from) ? `${from} is taken too` : move(now, from);
  return stuck === null ? taken : `${taken}; it is in ${now} now: ${stuck}`;
};

/**
 * Move a merged worktree to the trash beside it, detached at `head`. It stays
 * registered and locked, so git keeps its commits, reflog and index through
 * any gc (its own refs need pinOwnRefs). The claim comes first, then the lock:
 * no sweep sees it half moved. A step that fails is undone; `kept` says why.
 */
export function trashWorktree(
  cwd: string,
  worktree: string,
  branch: string | null,
  head: string,
  scratch: ScratchMove = { dirs: [], env: process.env, notes: [] },
): { trashed: TrashEntry; scratch: string[] } | { kept: string } {
  const admin = gitDirOf(worktree);
  if (admin === null)
    return { kept: fs.existsSync(worktree) ? "its git dir cannot be read" : GONE };
  if (path.basename(path.dirname(admin)) !== "worktrees")
    return { kept: "it is no linked worktree" };
  const claim = claimWorktree(admin);
  if (typeof claim === "string") return { kept: claim };
  try {
    const kept = keepHold(cwd, [worktree], branch);
    if (kept) return { kept };
    return moveToTrash(cwd, worktree, admin, branch, head, scratch);
  } finally {
    claim();
  }
}

/** trashWorktree under its claim. */
function moveToTrash(
  cwd: string,
  worktree: string,
  admin: string,
  branch: string | null,
  head: string,
  scratch: ScratchMove,
): { trashed: TrashEntry; scratch: string[] } | { kept: string } {
  const slug = path.basename(worktree);
  const at = new Date().toISOString();
  const reason = [TRASH_REASON, at, branch ?? "-", head, encodeURIComponent(slug)].join(" ");
  const names = new Set(trashEntries(cwd).map((entry) => entry.name));
  const dir = path.join(path.dirname(worktree), TRASH_DIR);
  // Only the worktree is claimed, not the name: a plain `-2` may be the name of another worktree that is trashed right now.
  let name = slug;
  while (names.has(name) || fs.existsSync(path.join(dir, name)))
    name = `${slug}-${randomUUID().slice(0, 8)}`;
  const target = path.join(dir, name);
  const locked = takeLock(worktree, admin, reason);
  if (locked) return { kept: locked };
  let failed: string | null;
  const pins = pinsOf(at, head);
  try {
    fs.mkdirSync(dir, { recursive: true });
    failed = pinOwnRefs(worktree, pins) ?? moveTree(cwd, admin, worktree, target);
  } catch (error) {
    failed = (error as Error).message;
  }
  if (failed === null) {
    failed = detachTrashed(target, head);
    if (failed !== null && moveTree(cwd, admin, target, worktree) !== null)
      return {
        kept: `${failed}; it is in the trash: ${personLine(["workit", "gc", "--restore", name])}`,
      };
  }
  if (failed !== null) {
    // Not back in its place: it stays locked, with its commits.
    if (!isAt(admin, worktree)) return { kept: failed };
    unpin(cwd, pins);
    gitRun(cwd, ["worktree", "unlock", worktree]);
    tidyTrash(cwd, dir);
    return { kept: failed };
  }
  dropRegenerable(target, repoRegenerable(cwd));
  const moved = trashScratches(admin, name, scratch);
  try {
    const bytes = [target, ...scratchesIn(admin).map((entry) => entry.path)].map(directoryBytes);
    writeRecord(
      admin,
      target,
      bytes.reduce((sum, one) => sum + one, 0),
      false,
    );
  } catch {
    // Unrecorded, its size is measured when asked for.
  }
  return {
    trashed: {
      name,
      path: target,
      from: worktree,
      branch,
      head,
      at,
      until: dayAfter(at, TRASH_DAYS),
    },
    scratch: moved,
  };
}

export type TrashPurge = {
  /** `early`: before its days were over, for the size limit. */
  purged: { name: string; at: string; early?: true }[];
  branches: { name: string; at: string }[];
  kept: { name: string; reason: string }[];
  /** Directories left empty, removed. */
  dirs: string[];
  /** Why the trash stays over its size limit. */
  over?: string;
};

/** Why a trash entry stays whatever is decided: changed since, or in use; null when it may go. */
const purgeHold = (
  cwd: string,
  entry: TrashEntry,
  record: TrashRecord | null,
  env: NodeJS.ProcessEnv,
): string | null => {
  // A restore or a cleanup that was cut short: a worktree in its place is no trash.
  if (unmoved(entry) && fs.existsSync(entry.path))
    return `it is in its own place, ${entry.path}; ${personLine(["workit", "gc", "--restore", entry.name])} finishes that`;
  const away = unreachable(cwd, entry, record);
  if (away) return away;
  const now = registeredWorktrees(cwd).find((tree) => path.resolve(tree.path) === entry.path);
  if (now?.head !== entry.head || !now.lockReason?.includes(entry.at))
    return "it moved since it was trashed";
  if (!fs.existsSync(entry.path)) return null;
  // What a killed purge left of a tree reads as changed.
  const changed = record?.purging
    ? null
    : (keepReason(entry.path, repoRegenerable(cwd))?.reason ?? operationInProgress(entry.path));
  return changed ?? processHold(entry.path) ?? liveHold(entry.path, { env });
};

/**
 * Delete one trash entry for good, under its claim; why it stays, or null.
 * `taken`: another process has the claim, so the entry is leaving anyway. The
 * record says so before the first file goes: a purge killed midway is finished
 * by the next one, and a restore does not take what is left for the whole.
 */
const purgeEntry = (
  cwd: string,
  entry: TrashEntry,
  admin: string | undefined,
  keeps: () => ReturnType<typeof readKeeps>,
  env: NodeJS.ProcessEnv,
  taken: () => void,
): string | null => {
  const claim = claimWorktree(admin);
  if (!admin) return String(claim);
  if (typeof claim === "string") {
    taken();
    return claim;
  }
  try {
    const record = readRecord(admin);
    // The keeps last: the other checks take time.
    const held =
      purgeHold(cwd, entry, record, env) ??
      trashedScratchHold(admin, env) ??
      keepHold(cwd, [entry.path, entry.from], entry.branch, keeps);
    if (held) return held;
    if (fs.existsSync(entry.path)) {
      writeRecord(admin, entry.path, record?.bytes ?? null, true);
      removeTree(entry.path);
    }
    // Before git's record of the entry, which says where they are.
    for (const { path: at, ours } of scratchesIn(admin)) {
      if (!ours) continue;
      removeWorkerScratch(at, env);
      tidyScratch(at);
    }
    const failed = gitError(cwd, ["worktree", "remove", "--force", "--force", entry.path], SLOW);
    if (!failed || fs.existsSync(entry.path)) return failed;
    // The name may be another worktree's by now: that one is not touched, and this one is gone.
    const tree = treeOf(admin);
    if (tree && tree !== entry.path) return null;
    // Git deletes the claim with the rest: somebody who waits for it can write there before the
    // directory goes, and git then leaves it. With a HEAD or a lock and no tree it is being made.
    if (!tree && ["HEAD", "locked"].some((name) => fs.existsSync(path.join(admin, name))))
      return failed;
    removeTree(admin);
    return null;
  } catch (error) {
    return (error as Error).message;
  } finally {
    claim();
  }
};

/**
 * Delete for good what has been in the trash for `days`: worktrees nobody
 * changed, uses or keeps, and backup refs of branches nobody keeps and no
 * entry that stays was on. Then, while the trash is over `limit.bytes`, its
 * oldest worktrees too (their commits stay under the backup refs), but none
 * younger than a day: a miss must still cost only a restore.
 */
export function purgeTrash(
  cwd: string,
  days: number = TRASH_DAYS,
  env: NodeJS.ProcessEnv = process.env,
  limit: { bytes?: number } = {},
): TrashPurge {
  const out: TrashPurge = { purged: [], branches: [], kept: [], dirs: [] };
  tidyBranchClaims(cwd);
  const expired = (at: string, after: number) => Date.now() - Date.parse(at) >= after * DAY_MS;
  // A ref knows its day, not its hour: it stays through the last one.
  const branches = trashedBranches(cwd).filter((entry) => expired(entry.at, days + 1));
  const admins = adminDirs(cwd);
  let left = trashEntries(cwd)
    .toSorted((a, b) => a.at.localeCompare(b.at))
    .map((entry) => {
      const admin = admins.get(entry.path);
      return { entry, admin, record: readRecord(admin), merged: admin && landedIn(admin)?.merged };
    });
  if (!left.length && !branches.length) return out;
  const stop = redirected();
  const keeps = keepReader(cwd);
  /** Entries another process purges or restores now: they no longer count for the size limit. */
  const leaving = new Set<TrashEntry>();
  const drop = ({ entry, admin }: (typeof left)[number], early: boolean): boolean => {
    const reason = stop ?? purgeEntry(cwd, entry, admin, keeps, env, () => leaving.add(entry));
    if (reason) {
      out.kept.push({
        name: entry.name,
        reason: early ? `${reason} (the trash is over its size limit)` : reason,
      });
      return false;
    }
    out.purged.push({ name: entry.name, at: entry.at, ...(early ? { early } : {}) });
    left = left.filter((other) => other.entry !== entry);
    unpin(cwd, pinsOf(entry.at, entry.head));
    tidyTrash(cwd, path.dirname(entry.path));
    const parent = tidyParent(entry.from, placeOf(entry.from, env), env);
    if (parent) out.dirs.push(parent);
    return true;
  };
  const due = left.filter(({ entry, record }) => expired(entry.at, days) || record?.purging);
  for (const item of due) drop(item, false);
  const sized = left
    .filter(({ entry }) => !unmoved(entry) && !leaving.has(entry) && fs.existsSync(entry.path))
    .map((item) => ({ item, bytes: item.record?.bytes ?? directoryBytes(item.entry.path) }));
  let total = sized.reduce((sum, { bytes }) => sum + bytes, 0);
  for (const { item, bytes } of sized) {
    if (total <= (limit.bytes ?? TRASH_BYTES)) break;
    if (!expired(item.entry.at, 1))
      out.over = "the trash is over its size limit; what was trashed in the last 24 hours stays";
    else if (!due.includes(item) && (drop(item, true) || leaving.has(item.entry))) total -= bytes;
  }
  for (const { name, ref, tip, at } of branches) {
    const user = left.find(
      ({ entry, merged }) => entry.branch === name || entry.head === tip || merged === tip,
    );
    const reason =
      stop ??
      (user ? `its worktree ${user.entry.name} stays in the trash` : null) ??
      underBranch<string | null>(
        cwd,
        name,
        () => keepHold(cwd, [], name, keeps) ?? gitError(cwd, ["update-ref", "-d", ref, tip]),
        (held) => held,
      );
    if (reason) out.kept.push({ name, reason });
    else out.branches.push({ name, at });
  }
  return out;
}

/** What a purge adds to its `cleanup.removed` ledger row, or null when nothing went. */
const purgeRow = (purge: TrashPurge): Record<string, string[]> | null =>
  purge.purged.length || purge.branches.length
    ? {
        purged: purge.purged.map((entry) => entry.name),
        purgedBranches: purge.branches.map((entry) => entry.name),
      }
    : null;

/** Write the ledger row of a purge that no other cleanup row carries. */
const recordPurge = (cwd: string, purge: TrashPurge, actor: LedgerActor, trigger: string) => {
  const row = purgeRow(purge);
  return row
    ? appendObserved(cwd, {
        type: "cleanup.removed",
        actor,
        trigger,
        worktrees: [],
        branches: [],
        ...row,
      })
    : null;
};

/** `gc --trash --purge-now`: purgeTrash for all of it, whatever its age (a branch's backup counts one day more). */
export function emptyTrash(
  cwd: string,
  actor: LedgerActor,
  env: NodeJS.ProcessEnv = process.env,
): TrashPurge & { recorded: { id: string } | { error: string } | null } {
  const purge = purgeTrash(cwd, -1, env);
  const row = recordPurge(cwd, purge, actor, "gc --trash --purge-now");
  return {
    ...purge,
    recorded: row && (row.ok ? { id: String(row.value.id) } : { error: row.error }),
  };
}

export const trashedLine = (entry: TrashEntry): string =>
  `moved ${entry.name} to the trash (kept until ${entry.until}); undo: ${personLine(["workit", "gc", "--restore", entry.name])}`;

const keptLine = (worktree: string, reason: string): string =>
  `kept ${path.basename(worktree)}: ${reason}`;

export const purgeLines = (purge: TrashPurge): string[] => [
  ...purge.purged.map(
    ({ name, at, early }) =>
      `purged ${name} from the trash (trashed ${at.slice(0, 10)})${early ? ": the oldest one, and the trash was over its size limit" : ""}`,
  ),
  ...purge.branches.map(({ name, at }) => `purged branch ${name} from the trash (trashed ${at})`),
  ...purge.kept.map(({ name, reason }) => `kept ${name}: ${reason}`),
  ...(purge.over ? [purge.over] : []),
];

/** In the worktree's own git dir: the commit it was restored at, so the next sweep does not take it right back. */
const RESTORED_FILE = "workit-restored";

const restoredHold = (worktree: string): string | null => {
  const dir = gitDirOf(worktree);
  if (dir === null) return null;
  try {
    const file = path.join(dir, RESTORED_FILE);
    if (Date.now() - fs.statSync(file).mtimeMs >= FRESH_MS) return null;
    const head = gitRun(worktree, ["rev-parse", "--verify", "--quiet", "HEAD"]).stdout.trim();
    return fs.readFileSync(file, "utf8").trim() === head
      ? "restored from the trash in the last 24 hours"
      : null;
  } catch (error) {
    unlessStopped(error);
    return null;
  }
};

export type TrashRestore = {
  /** Where the worktree is again; null when only a branch came back. */
  path: string | null;
  /** The branch that is back, or null. */
  branch: string | null;
  /** How many tracked files are not in the restored worktree; absent when none is known to be. */
  missing?: number;
  notes: string[];
};

/**
 * Say which tracked files a restored worktree lacks: a purge that was killed
 * may have deleted them (Workit 3.2.1 and older leave no record of that), or
 * the user did before the cleanup, so nothing is brought back unasked. Git
 * leaves out skip-worktree files. The command it names writes only files that
 * are not there: `git restore -- .` would undo an edit, a hidden one too.
 */
const noteMissing = (tree: string, out: TrashRestore): void => {
  const deleted = gitBytes(tree, [...FULL_READ, "ls-files", "-z", "--deleted"]);
  if (deleted === null) {
    out.notes.push("git cannot list its files, so some may be missing");
    return;
  }
  const files = nulList(deleted);
  if (!files.length) return;
  out.missing = files.length;
  const shown = files.slice(0, 3).map((file) =>
    Buffer.from(file, "latin1")
      .toString()
      .replace(/\p{Cc}/gu, "?"),
  );
  out.notes.push(
    `${count(files.length, "tracked file")} missing (${shown.join(", ")}${files.length > 3 ? ", ..." : ""}); ${personLine(["git", "-C", tree, "checkout-index", "--all", "--index", "--quiet"])} brings back what is missing and changes no other file (it exits 1 when it left an edited file alone). Files that git does not track may be gone too.`,
  );
};

/**
 * Under the branch's claim: make the local branch `name` at `tip` again and
 * drop its backup refs; why it cannot, or null. A branch that is there keeps
 * them: a Workit that does not know the claim may be deleting it. The mark
 * tells every cleanup, one that judged the branch before too, not to delete it.
 */
const reviveBranch = (cwd: string, name: string, tip: string): string | null => {
  const ref = `refs/heads/${name}`;
  const now = gitRun(cwd, ["rev-parse", "--verify", "--quiet", ref]);
  if (now.ok && now.stdout.trim() !== tip)
    return `${name} is at ${now.stdout.trim().slice(0, 12)} now`;
  try {
    const mark = restoredMark(cwd, name);
    const restored: Restored = { at: Date.now(), branch: name, tip };
    if (mark) writeMark(mark, restored);
  } catch (error) {
    return (error as Error).message;
  }
  if (now.ok) return null;
  const failed = gitError(cwd, ["update-ref", ref, tip, ""]);
  if (failed) return failed;
  for (const backup of trashedBranches(cwd))
    if (backup.name === name && backup.tip === tip)
      gitRun(cwd, ["update-ref", "-d", backup.ref, tip]);
  return null;
};

/**
 * The branch step of a restore: back on `entry.branch` at its commit, else
 * detached there with a note. `backup`: of the branch its merge deleted when
 * it detached the worktree on the trunk.
 */
const restoreBranchOf = (
  cwd: string,
  entry: TrashEntry,
  backup: TrashedBranch | undefined,
  out: TrashRestore,
): void => {
  if (!entry.branch) {
    if (!backup || reviveBranch(cwd, backup.name, backup.tip)) return;
    out.branch = backup.name;
    out.notes.push(`it is detached, as it was; git switch ${backup.name} puts it on its branch`);
    return;
  }
  const head = gitRun(entry.from, ["rev-parse", "--verify", "--quiet", "HEAD"]).stdout.trim();
  const ref = `refs/heads/${entry.branch}`;
  const elsewhere = nativeWorktrees(cwd).find((tree) => tree.branch === ref);
  if (!head && gitRun(entry.from, ["symbolic-ref", "--quiet", "HEAD"]).stdout.trim() !== ref) {
    out.notes.push(`its HEAD cannot be read; its commit is ${entry.head}`);
    return;
  }
  // No head: its branch was deleted while it was still on it, and comes back at the recorded commit.
  const failed =
    (!head || head === entry.head ? null : `it moved to ${head.slice(0, 12)} in the trash`) ??
    (elsewhere ? `${entry.branch} is checked out in ${elsewhere.path}` : null) ??
    reviveBranch(cwd, entry.branch, entry.head) ??
    gitError(entry.from, ["symbolic-ref", "-m", "workit gc --restore", "HEAD", ref]);
  if (failed)
    out.notes.push(
      `${failed}; ${head ? "the worktree stays detached" : `its commit is ${entry.head}`}`,
    );
  else out.branch = entry.branch;
};

/**
 * Undo trashWorktree for the trash entry `name`: back at its old path, on its
 * branch, which is made again when missing. When no worktree has that name, a
 * deleted branch that has comes back from its backup ref.
 */
export function restoreTrash(cwd: string, name: string): TrashRestore | { error: string } {
  const stop = redirected();
  if (stop) return { error: stop };
  const out: TrashRestore = { path: null, branch: null, notes: [] };
  const entry = trashEntries(cwd).find((item) => item.name === name);
  if (!entry) {
    const backup = trashedBranches(cwd).findLast((item) => item.name === name);
    if (!backup) return { error: `nothing in the trash is named ${name}` };
    const failed = underBranch(
      cwd,
      name,
      () => reviveBranch(cwd, name, backup.tip),
      (held) => held,
    );
    return failed ? { error: `cannot restore ${name}: ${failed}` } : { ...out, branch: name };
  }
  const admin = adminDirs(cwd).get(entry.path);
  const claim = claimWorktree(admin);
  if (!admin || typeof claim === "string")
    return { error: `cannot restore ${name}: ${String(claim)}` };
  try {
    // Another restore, or a purge, may have had it until now.
    const now = trashEntries(cwd).find((item) => item.name === name);
    if (now?.at !== entry.at || now.path !== entry.path)
      return { error: `cannot restore ${name}: it is no longer in the trash` };
    const tip = entry.branch ? null : landedIn(admin)?.merged;
    const backup = tip ? trashedBranches(cwd).findLast((item) => item.tip === tip) : undefined;
    const restore = () => restoreEntry(cwd, entry, admin, backup, out);
    const branch = entry.branch ?? backup?.name;
    // Before the worktree moves: once it is out of the trash, no second restore puts it on its branch.
    return branch
      ? underBranch<ReturnType<typeof restore>>(cwd, branch, restore, (held) => ({
          error: `cannot restore ${name}: ${held}`,
        }))
      : restore();
  } finally {
    claim();
  }
}

/** restoreTrash for one worktree, under its claim and its branch's. */
function restoreEntry(
  cwd: string,
  entry: TrashEntry,
  admin: string,
  backup: TrashedBranch | undefined,
  out: TrashRestore,
): TrashRestore | { error: string } {
  const { name } = entry;
  const record = readRecord(admin);
  const away = unreachable(cwd, entry, record);
  if (away)
    return { error: `${away}; its commit is ${entry.head} (git branch <name> ${entry.head})` };
  if (!fs.existsSync(entry.path))
    return {
      error: `${entry.path} was deleted by hand; its commit is ${entry.head} (git branch <name> ${entry.head})`,
    };
  if (record?.purging)
    return {
      error: `the purge of ${name} was cut short, so its files are not whole; its commit is ${entry.head} (git branch <name> ${entry.head})`,
    };
  if (!fs.existsSync(path.join(entry.path, ".git")))
    return {
      error: `${entry.path} has no .git file, so git cannot restore it; its commit is ${entry.head} (git branch <name> ${entry.head})`,
    };
  if (!unmoved(entry)) {
    if (fs.existsSync(entry.from))
      return { error: `${entry.from} is taken; move that away, then restore ${name} again` };
    // It stays locked, so still in the trash for every sweep, until all is back.
    const failed = moveTree(cwd, admin, entry.path, entry.from);
    if (failed) return { error: `cannot restore ${name}: ${failed}` };
    tidyTrash(cwd, path.dirname(entry.path));
  }
  out.path = entry.from;
  noteMissing(entry.from, out);
  restoreBranchOf(cwd, entry, backup, out);
  unmarkLanded(entry.from);
  restoreScratches(admin, out.notes);
  const head = gitRun(entry.from, ["rev-parse", "HEAD"]).stdout.trim();
  fs.writeFileSync(path.join(admin, RESTORED_FILE), `${head}\n`);
  const failed = gitError(cwd, ["worktree", "unlock", entry.from]);
  if (failed) out.notes.push(`git worktree unlock failed: ${failed}`);
  else unpin(cwd, pinsOf(entry.at, entry.head));
  return out;
}

export type MergeCleanup = {
  /** The local branch was deleted. */
  branchDeleted: boolean;
  /** The clean Workit worktree that was on the branch, moved to the trash. */
  worktreeRemoved: string | null;
  /** Its out-of-tree worker scratch dirs, moved to the trash with it. */
  scratchRemoved: string[];
  /** A worktree or checkout kept for uncommitted changes, with the paths. */
  dirty: { path: string; paths: string[] } | null;
  /** The registered processes stopped before their worktree went or their checkout switched. */
  procsStopped: Array<{ id: string; cmd: string }>;
  /** The checkout this ran in, moved off the merged branch: onto the trunk, or detached at the remote trunk. */
  switched: { path: string; to: string; head: string } | null;
  /** Worktrees earlier merges marked landed, moved to the trash now that nothing uses them. */
  landedRemoved: string[];
  /** Where those worktrees are in the trash. */
  trashed: TrashEntry[];
  /** Why anything was kept: one line each. */
  notes: string[];
  /** The ledger row that lists what was removed, when anything was. */
  recorded: { id: string } | { error: string } | null;
};

export type CleanupOptions = {
  actor: LedgerActor;
  /** What ran the cleanup: `pr merge`, `verify-delivery merge`. */
  trigger: string;
  env?: NodeJS.ProcessEnv;
  /** Why the branch must stay because an open PR/MR uses it, or null; the forge is asked only when given. */
  openPr?: (branch: string) => string | null;
};

/**
 * The repo's worktrees with native paths: git prints `C:/Users/...` on
 * Windows, so notes, `switched.path` and the ledger row name the path the way
 * the filesystem and the caller spell it (`C:\Users\...`). Comparisons go
 * through `canonical` either way.
 */
const nativeWorktrees = (cwd: string): WorktreeEntry[] =>
  listWorktrees(cwd).map((entry) => ({ ...entry, path: path.resolve(entry.path) }));

/** The user's keep for one branch, worktree or process: the decision that recorded it. */
export type KeepDecision = KeepTarget & { decision: string };

/** The keeps one row records; null for each value that cannot be read as one. */
const keepsIn = (row: ReadRow, cwd: string): (KeepDecision | null)[] => {
  if (row.type !== "decision" || row.superseded || row.keep === undefined) return [];
  if (!Array.isArray(row.keep)) return [null];
  return row.keep.map((value) => {
    const parsed = parseKeepTarget(String(value), cwd);
    return parsed ? { ...parsed, decision: row.id } : null;
  });
};

/** Every keep the user recorded (`workit ledger decision … --keep`), superseded ones left out. */
export function keepDecisions(cwd: string): KeepDecision[] {
  const ledger = decisionRows(cwd);
  return ledger.ok
    ? ledger.value.rows.flatMap((row) => keepsIn(row, cwd)).filter((keep) => keep !== null)
    : [];
}

/** keepDecisions for a removal: a ledger, row or keep that cannot be read may keep anything, so it is an error. */
const readKeeps = (cwd: string): { keeps: KeepDecision[]; error: string | null } => {
  const ledger = decisionRows(cwd);
  const unreadable = (why: string) => ({
    keeps: [],
    error: `the keep decisions cannot be read (${why})`,
  });
  if (!ledger.ok) return unreadable(ledger.error);
  if (ledger.value.skipped)
    return unreadable(`${count(ledger.value.skipped, "damaged row")} in ${ledger.value.path}`);
  const keeps: KeepDecision[] = [];
  for (const row of ledger.value.rows)
    for (const keep of keepsIn(row, cwd)) {
      if (!keep) return unreadable(`decision ${row.id} keeps something Workit cannot read`);
      keeps.push(keep);
    }
  return { keeps, error: null };
};

const keptBy = (
  keeps: readonly KeepDecision[],
  kind: KeepTarget["kind"],
  match: (target: string) => boolean,
): KeepDecision | undefined => keeps.findLast((keep) => keep.kind === kind && match(keep.target));

/** readKeeps for many items: each call looks at the ledger file, and reads it again only when that changed. */
const keepReader = (cwd: string): (() => ReturnType<typeof readKeeps>) => {
  const file = ledgerPath(cwd);
  if (!file.ok) return () => readKeeps(cwd);
  let last: { key: string; read: ReturnType<typeof readKeeps> } | null = null;
  return () => {
    // Before the read: a row added in between is read again next time.
    const stat = fs.statSync(file.value, { bigint: true, throwIfNoEntry: false });
    const key = stat ? [stat.ino, stat.size, stat.mtimeNs].join(" ") : "none";
    if (last?.key !== key) last = { key, read: readKeeps(cwd) };
    return last.read;
  };
};

/**
 * The keep decision, read now, that holds one of the worktrees `dirs` or
 * `branch`, or why the keeps cannot be read; null when neither. Read under the
 * item's claim right before it goes: a list made earlier misses later keeps.
 */
const keepHold = (
  cwd: string,
  dirs: readonly string[],
  branch: string | null,
  read = () => readKeeps(cwd),
): string | null => {
  const { keeps, error } = read();
  if (error) return error;
  const own = new Set(dirs.map(canonical));
  const kept =
    keptBy(keeps, "worktree", (target) => own.has(canonical(target))) ??
    keptBy(keeps, "branch", (target) => target === branch);
  return kept ? `decision ${kept.decision} keeps it` : null;
};

/** How long a keep waits for whoever works on the same item. */
const KEEP_WAIT_MS = 3000;

/**
 * Run `record`, which writes a decision with the keeps `values`, while no
 * cleanup or purge can begin to delete what they name. `absent`: the keeps of
 * something that is not here. `refuse` answers, and nothing is recorded, when
 * the deletion of one has begun, or (`busy`) when somebody else still worked
 * on one after KEEP_WAIT_MS. Each try claims all of them or none, so keeps
 * that wait for each other never hold each other up.
 */
export function underKeeps<T>(
  cwd: string,
  values: readonly string[],
  record: (absent: string[]) => T,
  refuse: (reason: string, busy: boolean) => T,
): T {
  const targets = values
    .flatMap((value) => parseKeepTarget(value, cwd) ?? [])
    .filter(({ kind }) => kind !== "proc");
  const common = targets.length ? gitDirs(cwd)?.commonDir : null;
  if (!common) return record([]);
  const dirs = new Set(
    targets.filter(({ kind }) => kind === "worktree").map(({ target }) => canonical(target)),
  );
  const names = new Set(targets.filter(({ kind }) => kind === "branch").map((one) => one.target));
  const begun = (what: string, head: string | null) =>
    `${what}: its deletion has begun; its commit is ${head} (git branch <name> ${head})`;
  /** What the first try found, with its commit: gone at a later one, it was deleted meanwhile. */
  let first: { trees: (KeepTree & { there: boolean })[]; tips: Map<string, string | null> } | null =
    null;
  for (const end = Date.now() + KEEP_WAIT_MS; ;) {
    const trees = keepTrees(cwd, dirs, names);
    first ??= {
      trees: trees.map((tree) => ({ ...tree, there: fs.existsSync(tree.at) })),
      tips: new Map([...names].map((name) => [name, branchTip(cwd, name)])),
    };
    const claims: (() => void)[] = [];
    try {
      let busy: string | null = null;
      const claim = (what: string, dir: string, name: string) => {
        if (busy) return;
        const taken = claimIn(dir, name);
        if (typeof taken === "string") busy = `${what}: ${taken}`;
        else claims.push(taken);
      };
      // Worktrees first, then branches, as everyone who needs both.
      for (const { at, admin } of trees) if (admin) claim(at, admin, CLAIM_FILE);
      for (const [hash, name] of new Map([...names].map((one) => [branchHash(one), one])))
        claim(name, common, `${BRANCH_CLAIM}${hash}`);
      const tips = new Map([...names].map((name) => [name, branchTip(cwd, name)]));
      /** The place and the branch of a half-deleted entry are in use again: the keep means what is there now. */
      const reused = ({ path: at, from, branch }: TrashEntry): boolean =>
        !dirs.has(canonical(at)) &&
        (!dirs.has(canonical(from)) ||
          trees.some((tree) => !tree.entry && canonical(tree.at) === canonical(from))) &&
        (!branch || !names.has(branch) || Boolean(tips.get(branch)));
      for (const { at, admin, entry, head } of trees)
        if (entry && !reused(entry) && readRecord(admin)?.purging)
          return refuse(begun(at, head), false);
      const gone = first.trees.find(({ at, admin, there }) => {
        if (!admin || !fs.existsSync(admin)) return true;
        if (!there || fs.existsSync(at)) return false;
        // Its tree went while this waited, and git may still be deleting its git dir; a restore moved it.
        const now = treeOf(admin);
        return !now || now === at || !fs.existsSync(now);
      });
      if (gone) return refuse(begun(gone.at, gone.head), false);
      for (const [name, tip] of first.tips)
        if (tip && !tips.get(name)) return refuse(begun(name, tip), false);
      // No tree and no record: git is deleting the rest, or an older entry is out of reach. Time tells.
      const leaving = trees.some(
        ({ at, admin, entry }) => entry && !fs.existsSync(at) && !readRecord(admin),
      );
      if (!busy && !(leaving && Date.now() < end))
        return record(
          targets.flatMap((one) =>
            keepIsHere(cwd, one, trees, tips) ? [] : `${one.kind}:${one.target}`,
          ),
        );
      if (busy && Date.now() >= end) return refuse(busy, true);
    } finally {
      for (const release of claims) release();
    }
    // Not in step with another one that waits.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 40);
  }
}

/** A linked worktree that a keep names, by its place or its branch; `entry` when it is in the trash. */
type KeepTree = {
  at: string;
  admin: string | undefined;
  head: string | null;
  branch: string | null;
  entry: TrashEntry | undefined;
};

const keepTrees = (
  cwd: string,
  dirs: ReadonlySet<string>,
  names: ReadonlySet<string>,
  retry = true,
): KeepTree[] => {
  const trash = new Map(trashEntries(cwd).map((entry) => [entry.path, entry]));
  const trees = registeredWorktrees(cwd)
    .slice(1)
    .flatMap((tree) => {
      const at = path.resolve(tree.path);
      const entry = trash.get(at);
      const branch = shortBranch(tree.branch);
      const named =
        [at, entry?.from].some((dir) => dir && dirs.has(canonical(dir))) ||
        [branch, entry?.branch].some((name) => name && names.has(name));
      return named ? [{ at, entry, branch, head: entry?.head ?? tree.head }] : [];
    });
  const admins = trees.length ? adminDirs(cwd) : null;
  const found = trees.map((tree) => ({ ...tree, admin: admins?.get(tree.at) }));
  if (!retry || found.every(({ admin }) => admin)) return found;
  // Moved, or deleted, between the two reads: only a deleted one is not listed again.
  const again = keepTrees(cwd, dirs, names, false);
  return again.length < found.length ? found : again;
};

/** Something by the name of the keep is here: also in the trash, or as the backup of a deleted branch. */
const keepIsHere = (
  cwd: string,
  { kind, target }: KeepTarget,
  trees: readonly KeepTree[],
  tips: ReadonlyMap<string, string | null>,
): boolean =>
  kind === "worktree"
    ? fs.existsSync(target) ||
      trees.some(({ at, entry }) =>
        [at, entry?.from].some((dir) => dir && canonical(dir) === canonical(target)),
      )
    : Boolean(tips.get(target)) ||
      trees.some(({ branch, entry }) => [branch, entry?.branch].includes(target)) ||
      trashedBranches(cwd).some(({ name }) => name === target);

const procLine = (proc: { id: string; cmd: string; reason: string }): string =>
  `process ${proc.id} (${proc.cmd}) ${proc.reason}`;

/** Why a registered process this caller may not stop keeps `dir`; a registry that cannot be read keeps it too. */
const registeredHold = (
  dir: string,
  env: NodeJS.ProcessEnv,
  caller: string | null,
): string | null => {
  try {
    return heldWithin(dir, { env, caller }).map(procLine).join("; ") || null;
  } catch (error) {
    return `its registered processes cannot be read (${firstLine((error as Error).message)})`;
  }
};

/**
 * Stop the registered processes in `dir` (rows under `except` left out)
 * before it goes or switches branch; null when all stopped, else why the
 * place is kept. A row this caller may not stop (kept, another owner, a
 * terminal start, workspace keep) keeps it and nothing is stopped (ruling 1).
 */
async function stopWithin(
  dir: string,
  except: readonly string[],
  options: CleanupOptions,
  env: NodeJS.ProcessEnv,
  out: MergeCleanup,
): Promise<string | null> {
  const caller = options.actor.session ?? null;
  const held = heldWithin(dir, { env, caller, except });
  if (held.length) return held.map(procLine).join("; ");
  const report = await stopProcesses({ within: dir, except }, `delivered (${options.trigger})`, {
    env,
    actor: options.actor,
    caller,
  });
  out.procsStopped.push(...report.stopped.map((proc) => ({ id: proc.id, cmd: proc.cmd })));
  const left = [...report.skipped, ...report.failed];
  return left.length ? left.map(procLine).join("; ") : null;
}

/**
 * Why `branch` is no longer at `head` (a commit landed while processes
 * stopped or the trunk was fetched), or null: the worktree's HEAD and the
 * branch ref must both still be `head`.
 */
const movedFrom = (cwd: string, worktree: string, branch: string, head: string): string | null => {
  const at = gitRun(worktree, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const ref = gitRun(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  const now = [at.ok ? at.stdout.trim() : "(unreadable)", ref.ok ? ref.stdout.trim() : "(gone)"];
  const moved = now.find((sha) => sha !== head);
  return moved === undefined
    ? null
    : `${branch} moved during cleanup (${head.slice(0, 12)} -> ${moved.slice(0, 12)})`;
};

/** Tracked or untracked, non-ignored changes in a checkout; null when git cannot say. */
const checkoutChanges = (checkout: string): string[] | null =>
  statusOf(checkout, [])
    ?.filter((entry) => !(entry.code === "??" && isLeftover(checkout, entry.file)))
    .map((entry) => entry.file) ?? null;

/**
 * Move the checkout this command runs in off the merged `branch` (ruling 2):
 * clean, nothing under way, no other live session or lease holder, the
 * change on the remote trunk by patch id, the local trunk behind the remote
 * one. Then its processes stop, it switches to the trunk and fast-forwards
 * (or detaches at the remote trunk: with the trunk checked out elsewhere, and
 * always in a `slice` worktree, which is then marked landed so it can go).
 * Never a reset, a forced checkout, a stash or an ignored file overwritten.
 * Returns why it was kept, or null once it moved.
 */
async function leaveMergedBranch(
  cwd: string,
  entry: WorktreeEntry,
  worktrees: readonly WorktreeEntry[],
  branch: string,
  tip: string,
  options: CleanupOptions,
  env: NodeJS.ProcessEnv,
  out: MergeCleanup,
  slice: boolean,
): Promise<string | null> {
  const checkout = entry.path;
  const busy = operationInProgress(checkout);
  if (busy) return busy;
  const changes = checkoutChanges(checkout);
  if (changes === null) return "git status failed";
  if (changes.length) {
    out.dirty = { path: checkout, paths: changes.slice(0, DIRTY_SHOWN) };
    return `it has ${count(changes.length, "uncommitted change")} (${listed(changes)}); commit, move or discard them, then switch to the trunk yourself`;
  }
  const live = liveHold(checkout, { env, session: options.actor.session });
  if (live) return live;
  const trunk = defaultTrunk(cwd);
  if (trunk === branch) return `${branch} is the trunk`;
  const remote = pushRemoteName(cwd, trunk) ?? "origin";
  const remoteRef = `refs/remotes/${remote}/${trunk}`;
  const fetched = fetchTrunk(cwd, remote, trunk);
  if (!fetched.ok) return `could not fetch ${remote}/${trunk} (${firstLine(fetched.stderr)})`;
  // The merge this runs for is proof enough for a slice: it goes to the trash, not away.
  if (!slice && !mergeProof(cwd, tip, remoteRef))
    return `its change is not on ${remote}/${trunk} by patch id yet`;
  const localTrunk = gitRun(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${trunk}`]);
  if (
    localTrunk.ok &&
    !gitRun(cwd, ["merge-base", "--is-ancestor", localTrunk.stdout.trim(), remoteRef]).ok
  )
    return `local ${trunk} has commits that are not on ${remote}/${trunk}`;
  const nested = worktrees
    .filter((other) => other.path !== checkout && inside(other.path, checkout))
    .map((other) => other.path);
  const procs = await stopWithin(checkout, nested, options, env, out);
  if (procs) return procs;
  // The fetch and the stop take time: a commit or an edit made meanwhile keeps the checkout.
  const moved = movedFrom(cwd, checkout, branch, tip);
  if (moved) return moved;
  const late = checkoutChanges(checkout);
  if (late === null || late.length)
    return late === null ? "git status failed" : "it changed while its processes stopped";
  const trunkElsewhere = worktrees.some(
    (other) => other.path !== checkout && other.branch === `refs/heads/${trunk}`,
  );
  if (slice || trunkElsewhere) {
    const detached = gitRun(checkout, [...SWITCH, "--detach", remoteRef], SLOW);
    if (!detached.ok) return `git switch --detach failed (${firstLine(detached.stderr)})`;
    out.switched = { path: checkout, to: `${remote}/${trunk} (detached)`, head: "" };
    if (!slice)
      out.notes.push(
        `${checkout} is detached at ${remote}/${trunk}: ${trunk} is checked out in another worktree; \`${RELEASE_COMMAND}\` removes this one once you are done`,
      );
  } else {
    const switched = gitRun(
      checkout,
      localTrunk.ok
        ? [...SWITCH, trunk]
        : [...SWITCH, "--create", trunk, "--track", `${remote}/${trunk}`],
      SLOW,
    );
    if (!switched.ok) return `git switch ${trunk} failed (${firstLine(switched.stderr)})`;
    out.switched = { path: checkout, to: trunk, head: "" };
    const forwarded = gitRun(
      checkout,
      ["merge", "--quiet", "--ff-only", "--no-overwrite-ignore", remoteRef],
      SLOW,
    );
    if (!forwarded.ok)
      out.notes.push(
        `switched ${checkout} to ${trunk}, but it did not fast-forward to ${remote}/${trunk} (${firstLine(forwarded.stderr)})`,
      );
  }
  out.switched.head = gitRun(checkout, ["rev-parse", "HEAD"]).stdout.trim();
  if (slice) markLanded(checkout, { branch: null, head: out.switched.head, merged: tip });
  return null;
}

/** An ignored file the trunk tracks is the user's (a `.env`): by default git replaces it. */
const SWITCH = ["switch", "--quiet", "--no-overwrite-ignore"];

const fetchTrunk = (cwd: string, remote: string, trunk: string) =>
  gitRun(
    cwd,
    [
      "fetch",
      "--quiet",
      "--no-tags",
      remote,
      `+refs/heads/${trunk}:refs/remotes/${remote}/${trunk}`,
    ],
    GIT_TIMEOUTS.network,
  );

const NEXT_SWEEP = `the next \`workit pr merge\` or \`${RELEASE_COMMAND}\` removes it once nothing holds it`;
/** Why a landed worktree is no longer one: a commit or a switch since. */
const MOVED = "it moved since its merge";

/**
 * Remove, from the main checkout, the worktrees merges marked landed and
 * nothing uses any more: the slice this merge ran inside (`own`) and what
 * earlier merges had to leave. `held` are the ones this merge handled and
 * already named. One that stays is named with the reason.
 */
function sweepLanded(
  main: string,
  own: string | null,
  held: ReadonlySet<string>,
  options: CleanupOptions,
  env: NodeJS.ProcessEnv,
  out: MergeCleanup,
): void {
  const marked = nativeWorktrees(main)
    .slice(1)
    .filter((entry) => !entry.prunable && !held.has(entry.path) && landedState(entry.path));
  if (!marked.length) return;
  // Only a branch merged while its worktree was in use still needs its proof fetched.
  if (marked.some((entry) => entry.branch)) {
    const trunk = defaultTrunk(main);
    fetchTrunk(main, pushRemoteName(main, trunk) ?? "origin", trunk);
  }
  // Where processes' cwds cannot be read, the caller's shell may still be in it: the next sweep takes it.
  const blind = own !== null && cwdProbe.list() === null;
  const only = new Set(marked.map((entry) => entry.path).filter((dir) => !blind || dir !== own));
  if (blind) out.notes.push(`worktree ${own} has landed; ${NEXT_SWEEP}`);
  const sweep = sweepWorktrees(main, {
    apply: true,
    actor: options.actor,
    env,
    landed: { only, trigger: options.trigger },
  });
  for (const removed of sweep.removed) {
    if (removed === own) {
      out.worktreeRemoved = removed;
      out.switched = null;
    } else out.landedRemoved.push(removed);
  }
  out.trashed.push(...sweep.trashed);
  out.scratchRemoved.push(...sweep.removedScratch);
  for (const entry of sweep.kept)
    out.notes.push(
      `worktree ${entry.path} has landed: ${entry.reason}; ${entry.reason === MOVED ? "it is yours again and no merge removes it" : NEXT_SWEEP}`,
    );
  out.notes.push(...sweep.notes);
  if (sweep.recorded && (!out.recorded || "error" in sweep.recorded)) out.recorded = sweep.recorded;
}

/**
 * cleanMergedBranch for the branch that just merged, then sweepLanded and
 * purgeTrash. Workspace `cleanup: keep` turns all of them off.
 */
export async function cleanupAfterMerge(
  cwd: string,
  branch: string,
  mergedHead: string,
  options: CleanupOptions,
): Promise<MergeCleanup> {
  const env = options.env ?? process.env;
  // Read first: the checkout this runs in may be gone at the end.
  const main = nativeWorktrees(cwd)[0]?.path;
  const keep = workspaceCleanup(cwd).mode === "keep";
  const held = new Set<string>();
  const out = await cleanMergedBranch(cwd, branch, mergedHead, options, env, held);
  if (!main || keep) return out;
  sweepLanded(main, out.switched?.path ?? null, held, options, env, out);
  const purge = purgeTrash(main, TRASH_DAYS, env);
  out.notes.push(...purgeLines(purge));
  recordPurge(main, purge, options.actor, options.trigger);
  return out;
}

/**
 * After a merge of `branch` at `mergedHead`, unless workspace `cleanup:
 * keep` or a keep decision says otherwise: stop the registered processes in
 * its clean worktree and remove it when Workit made it (fanout-marked or
 * under the managed root); move the checkout this runs in off the branch
 * when it is clean (leaveMergedBranch); then delete the local branch once
 * nothing has it checked out. The main checkout when this runs elsewhere,
 * someone else's worktree, a dirty one, one with a process this caller may
 * not stop, a local branch with commits beyond the merged head, and one an
 * open PR uses are kept and named.
 */
async function cleanMergedBranch(
  cwd: string,
  branch: string,
  mergedHead: string,
  options: CleanupOptions,
  env: NodeJS.ProcessEnv,
  held: Set<string>,
): Promise<MergeCleanup> {
  const out: MergeCleanup = {
    branchDeleted: false,
    worktreeRemoved: null,
    scratchRemoved: [],
    dirty: null,
    procsStopped: [],
    switched: null,
    landedRemoved: [],
    trashed: [],
    notes: [],
    recorded: null,
  };
  if (!branch || branch.startsWith("-") || !mergedHead) return out;
  const elsewhere = redirected();
  if (elsewhere) {
    out.notes.push(elsewhere);
    return out;
  }
  const ref = `refs/heads/${branch}`;
  const tip = gitRun(cwd, ["rev-parse", "--verify", "--quiet", ref]);
  if (!tip.ok) return out;
  const head = tip.stdout.trim();
  const setting = workspaceCleanup(cwd);
  if (setting.mode === "keep") {
    out.notes.push(
      `kept: workspace cleanup keep${setting.from ? ` (${setting.from})` : ""}${setting.invalid === undefined ? "" : `, read from the unknown value ${JSON.stringify(setting.invalid)} (auto or keep)`}; local ${branch}, its worktrees and their processes stay`,
    );
    return out;
  }
  if (head !== mergedHead && !gitRun(cwd, ["merge-base", "--is-ancestor", head, mergedHead]).ok) {
    out.notes.push(`local ${branch} has commits that were not merged; kept it`);
    return out;
  }
  const { keeps, error: unreadable } = readKeeps(cwd);
  if (unreadable) {
    out.notes.push(`kept: local ${branch}, its worktrees and their processes: ${unreadable}`);
    return out;
  }
  const branchKept = keptBy(keeps, "branch", (target) => target === branch);
  if (branchKept) {
    out.notes.push(
      `kept: local ${branch}, its worktrees and their processes (decision ${branchKept.decision})`,
    );
    return out;
  }
  const openPr = options.openPr?.(branch) ?? null;
  if (openPr) {
    out.notes.push(`local ${branch} is kept: ${openPr}`);
    return out;
  }
  const worktrees = nativeWorktrees(cwd);
  const done = async (): Promise<MergeCleanup> => {
    if (out.worktreeRemoved || out.branchDeleted || out.procsStopped.length || out.switched) {
      const row = appendObserved(cwd, {
        type: "cleanup.removed",
        actor: options.actor,
        trigger: options.trigger,
        branch,
        head,
        worktrees: out.worktreeRemoved ? [out.worktreeRemoved] : [],
        ...(out.trashed.length ? { trash: out.trashed.map((entry) => entry.path) } : {}),
        branches: out.branchDeleted ? [branch] : [],
        procs: out.procsStopped.map((proc) => proc.id),
        ...(out.switched ? { switched: out.switched } : {}),
      });
      out.recorded = row.ok ? { id: String(row.value.id) } : { error: row.error };
    }
    return out;
  };
  const regenerable = repoRegenerable(cwd);
  // The checkout this runs in: the deepest worktree holding cwd (one nested in the main checkout wins).
  const own = worktrees
    .filter((entry) => inside(cwd, entry.path))
    .toSorted((a, b) => canonical(b.path).length - canonical(a.path).length)[0];
  for (const [index, entry] of worktrees.entries()) {
    if (entry.branch !== ref) continue;
    const worktreeKept = keptBy(
      keeps,
      "worktree",
      (target) => canonical(target) === canonical(entry.path),
    );
    if (worktreeKept) {
      out.notes.push(
        `kept: worktree ${entry.path} and local ${branch} (decision ${worktreeKept.decision})`,
      );
      return done();
    }
    const host = index > 0 ? hostOwned(entry.path, env) : null;
    if (host) {
      out.notes.push(`local ${branch} is checked out in ${entry.path}, ${host}; kept both`);
      return done();
    }
    const place = placeOf(entry.path, env);
    const slice = index > 0 && (place === "managed" || isFanoutWorktree(entry.path));
    // Merged, so whatever keeps it now, a later merge or gc may take it.
    if (slice) {
      markLanded(entry.path, { branch: ref, head, merged: head });
      held.add(entry.path);
    }
    if (entry === own) {
      const kept = await leaveMergedBranch(
        cwd,
        entry,
        worktrees,
        branch,
        head,
        options,
        env,
        out,
        slice,
      );
      if (kept) {
        out.notes.push(`local ${branch} is checked out in ${entry.path}: ${kept}; kept both`);
        return done();
      }
      held.delete(entry.path);
      continue;
    }
    if (index === 0) {
      out.notes.push(`local ${branch} is checked out in ${entry.path}; kept it`);
      return done();
    }
    const busy = operationInProgress(entry.path);
    if (busy) {
      out.notes.push(`worktree ${entry.path}: ${busy}; kept it and local ${branch}`);
      return done();
    }
    if (!slice) {
      out.notes.push(
        `local ${branch} is checked out in ${entry.path}, not a Workit worktree; kept both`,
      );
      return done();
    }
    const live = liveHold(entry.path, { env, session: options.actor.session });
    if (live) {
      out.notes.push(`worktree ${entry.path}: ${live}; kept it and local ${branch}`);
      return done();
    }
    const state = keepReason(entry.path, regenerable);
    if (state) {
      out.dirty = { path: entry.path, paths: state.paths.slice(0, DIRTY_SHOWN) };
      out.notes.push(
        `worktree ${entry.path} has ${state.reason}; kept it and local ${branch}. Commit, move or discard them, then \`${RELEASE_COMMAND}\``,
      );
      return done();
    }
    const procs = await stopWithin(entry.path, [], options, env, out);
    if (procs) {
      out.notes.push(`worktree ${entry.path}: ${procs}; kept it and local ${branch}`);
      return done();
    }
    // The stop takes time: a commit or an edit made meanwhile keeps the worktree and branch.
    const moved = movedFrom(cwd, entry.path, branch, head);
    if (moved) {
      out.notes.push(`worktree ${entry.path}: ${moved}; kept it and local ${branch}`);
      return done();
    }
    const late = removalCheck(entry.path, { branch: ref, head }, regenerable, {
      env,
      session: options.actor.session,
      repo: cwd,
    });
    if (late) {
      out.notes.push(`worktree ${entry.path}: ${late}; kept it and local ${branch}`);
      return done();
    }
    const scratches = workerScratchesOf(cwd, entry.path, env);
    const trash = trashWorktree(cwd, entry.path, branch, head, {
      dirs: scratches,
      env,
      notes: out.notes,
    });
    if ("kept" in trash) {
      out.notes.push(`${keptLine(entry.path, trash.kept)}; local ${branch} stays too`);
      return done();
    }
    out.worktreeRemoved = entry.path;
    out.trashed.push(trash.trashed);
    out.scratchRemoved = trash.scratch;
  }
  finishTrash(cwd);
  const left = nativeWorktrees(cwd);
  const attached = attachedTrash(cwd).find((tree) => tree.branch === ref);
  // A worktree mid-rebase or mid-bisect shows a detached HEAD, so it never
  // names the branch it works on; update-ref (unlike branch -D) would not
  // notice. Any operation under way in any worktree, read from the admin
  // dirs (a locked or prunable worktree's directory may be gone), keeps the
  // branch; an admin dir that cannot be read keeps it too.
  const underway = operationsUnderway(cwd);
  if (underway && "unreadable" in underway)
    out.notes.push(
      `cannot tell whether an operation is under way (${underway.unreadable}); kept local ${branch}`,
    );
  else if (underway)
    out.notes.push(
      `worktree ${underway.where}: ${underway.busy}; kept local ${branch} until it ends`,
    );
  else if (attached)
    out.notes.push(
      `kept local ${branch}: it is checked out in ${attached.entry.path}, which a cleanup did not finish moving; ${personLine(["workit", "gc", "--restore", attached.entry.name])} undoes that`,
    );
  else if (!left.some((entry) => entry.branch === ref)) {
    // Compare-and-delete: a commit that lands after the last check keeps the branch.
    const failed = dropRef(cwd, branch, head);
    if (failed === null) out.branchDeleted = true;
    else
      out.notes.push(
        `could not delete local ${branch} at ${head.slice(0, 12)}: ${failed}; kept it`,
      );
  }
  return done();
}

/** What a merge cleanup did and kept, one line each, for `pr merge` and `verify-delivery merge`. */
export function cleanupLines(cleanup: MergeCleanup, branch: string | null): string[] {
  return [
    ...cleanup.procsStopped.map((proc) => `stopped process ${proc.id} (${proc.cmd})`),
    ...cleanup.trashed.map(trashedLine),
    ...(cleanup.switched
      ? [
          `switched ${cleanup.switched.path} to ${cleanup.switched.to} at ${cleanup.switched.head.slice(0, 12)}`,
        ]
      : []),
    ...(cleanup.branchDeleted ? [`deleted local ${branch}`] : []),
    ...cleanup.notes,
    ...(cleanup.recorded && "error" in cleanup.recorded
      ? [`ledger: cleanup not recorded (${cleanup.recorded.error})`]
      : []),
  ];
}

/**
 * When the worktree last moved: its admin dir's HEAD (written on checkout) and
 * the log of it (a commit, a merge). `git status` may rewrite the index, so
 * that is not used. 0 when unknown.
 */
const lastUsedMs = (worktree: string): number => {
  const dir = gitDirOf(worktree);
  if (dir === null) return 0;
  return Math.max(
    ...["HEAD", path.join("logs", "HEAD")].map(
      (file) => fs.statSync(path.join(dir, file), { throwIfNoEntry: false })?.mtimeMs ?? 0,
    ),
  );
};

export type SweepCandidate = {
  path: string;
  branch: string | null;
  head: string | null;
  place: WorktreePlace;
  /** merged / squash-merged into the trunk, or stale (its directory is gone). */
  reason: MergeProof | "stale";
  bytes: number;
};

export type SweepKept = { path: string; branch: string | null; reason: string };

export type SweepBranch = { name: string; reason: MergeProof };

export type WorktreeSweep = {
  apply: boolean;
  trunk: string | null;
  /** Worktrees gc removes (with --apply) or would remove. */
  removable: SweepCandidate[];
  /** Local branches whose remote is gone, merged, checked out nowhere. */
  goneBranches: SweepBranch[];
  kept: SweepKept[];
  /** --apply only: what went (a stale registration for good, the rest to the trash). */
  removed: string[];
  /** --apply only: where the removed worktrees are in the trash. */
  trashed: TrashEntry[];
  /** --apply only: what the trash kept for its 14 days and let go. */
  purge: TrashPurge | null;
  deletedBranches: string[];
  removedDirs: string[];
  /** Empty legacy `<repo>-wt` dirs beside the project: removed with --apply, listed without. */
  emptyLegacyDirs: string[];
  /** --apply only: the removed worktrees' out-of-tree worker scratch dirs that went with them, to the trash too. */
  removedScratch: string[];
  notes: string[];
  recorded: { id: string } | { error: string } | null;
};

const shortBranch = (ref: string | null): string | null =>
  ref?.startsWith("refs/heads/") ? ref.slice(11) : ref;

/**
 * Local branches whose upstream is configured but gone: name → tip. `own`: those
 * whose upstream has their full name. Another name is what the branch was cut from.
 */
function goneUpstreams(cwd: string): {
  gone: Map<string, string>;
  own: Set<string>;
  error: string | null;
} {
  const out = new Map<string, string>();
  const own = new Set<string>();
  const refs = gitStep(
    cwd,
    [
      "for-each-ref",
      "--format=%(refname:lstrip=2)%09%(objectname)%09%(upstream:track)%09%(upstream:remoteref)",
      "refs/heads",
    ],
    {
      mayCrash: true,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        PATH: process.env.PATH ?? "",
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
        LANGUAGE: "C",
      },
    },
  );
  if (!refs.ok) {
    const detail = refs.signal
      ? `git for-each-ref crashed (${refs.signal})`
      : `git for-each-ref failed${refs.stderr.trim() ? ` (${refs.stderr.trim().slice(0, 200)})` : ""}`;
    return {
      gone: out,
      own,
      error: `${detail} while listing gone upstreams; the repository may be damaged — run \`git fsck\``,
    };
  }
  for (const line of refs.stdout.split("\n")) {
    const [name, sha, track, upstream] = line.split("\t");
    if (!name || !sha || track !== "[gone]") continue;
    out.set(name, sha);
    if (upstream === `refs/heads/${name}`) own.add(name);
  }
  return { gone: out, own, error: null };
}

/**
 * List (and with `apply`, remove) what finished changes left: clean worktrees
 * in Workit's places whose commit landed on the trunk, stale registrations,
 * and merged local branches whose remote is gone. `landed` narrows it to
 * those worktrees, marked by a merge, and nothing else. Every removal is
 * recorded in one ledger row.
 */
export function sweepWorktrees(
  cwd: string,
  options: {
    apply: boolean;
    actor: LedgerActor;
    env?: NodeJS.ProcessEnv;
    /** Nobody asked for it (`gc --auto`): the caller's own family is no reason to go on. */
    automatic?: boolean;
    landed?: { only: ReadonlySet<string>; trigger: string };
  },
): WorktreeSweep {
  const env = options.env ?? process.env;
  const { landed } = options;
  const use = { env, session: options.actor.session, automatic: options.automatic, repo: cwd };
  const trunkName = defaultTrunk(cwd);
  const trunk = trunkRef(cwd, trunkName);
  const out: WorktreeSweep = {
    apply: options.apply,
    trunk,
    removable: [],
    goneBranches: [],
    kept: [],
    removed: [],
    trashed: [],
    purge: null,
    deletedBranches: [],
    removedDirs: [],
    emptyLegacyDirs: [],
    removedScratch: [],
    notes: [],
    recorded: null,
  };
  const elsewhere = redirected();
  if (elsewhere) {
    out.notes.push(elsewhere);
    return out;
  }
  const upstreams = goneUpstreams(cwd);
  if (upstreams.error) {
    out.notes.push(upstreams.error);
    return out;
  }
  const gone = upstreams.gone;
  const facts = sliceFacts(cwd);
  /** Work of its own is on the branch, or its own remote branch came and went. The trunk is nobody's new branch. */
  const worked = (branch: string, tip: string): boolean =>
    branch === trunkName || upstreams.own.has(branch) || facts.hasOwnWork(branch, tip);
  const patches: TrunkPatches = new Map();
  const proven = (tip: string | null): MergeProof | null =>
    tip && trunk ? mergeProof(cwd, tip, trunk, patches) : null;
  if (options.apply) finishTrash(cwd);
  const trees = nativeWorktrees(cwd);
  const regenerable = repoRegenerable(cwd);
  const { keeps, error: unreadable } = readKeeps(cwd);
  for (const [index, entry] of trees.entries()) {
    if (index === 0) continue;
    const branch = shortBranch(entry.branch);
    const keep = (reason: string) => out.kept.push({ path: entry.path, branch, reason });
    if (landed && !landed.only.has(entry.path)) continue;
    if (entry.prunable) {
      const held = keepHold(cwd, [entry.path], branch);
      if (held) {
        keep(held);
        continue;
      }
      out.removable.push({
        ...pick(entry, branch),
        place: placeOf(entry.path, env),
        reason: "stale",
        bytes: 0,
      });
      continue;
    }
    if (inside(cwd, entry.path)) {
      keep("the checkout this command runs in");
      continue;
    }
    if (entry.locked) {
      keep(
        entry.lockReason
          ? "locked"
          : `locked without a reason; if you did not lock it, ${personLine(["git", "worktree", "unlock", entry.path])}`,
      );
      continue;
    }
    const host = hostOwned(entry.path, env);
    if (host) {
      keep(host);
      continue;
    }
    if (unreadable) {
      keep(unreadable);
      continue;
    }
    const kept =
      keptBy(keeps, "worktree", (target) => canonical(target) === canonical(entry.path)) ??
      keptBy(keeps, "branch", (target) => target === branch);
    if (kept) {
      keep(`decision ${kept.decision} keeps it`);
      continue;
    }
    if (landed) {
      const mark = landedState(entry.path);
      if (mark?.head !== entry.head || mark?.branch !== entry.branch) {
        // Someone went on working in it: it is theirs until it merges again.
        unmarkLanded(entry.path);
        keep(MOVED);
        continue;
      }
    }
    const busy = operationInProgress(entry.path);
    if (busy) {
      keep(busy);
      continue;
    }
    const place = placeOf(entry.path, env);
    if (place === "other" && !isFanoutWorktree(entry.path)) {
      keep("not in a Workit worktree or temp location");
      continue;
    }
    // Its merge recorded this very tip, on this branch: patch ids miss a squash next to a later trunk change.
    const mark = landedState(entry.path);
    const isMarked = mark !== null && mark.branch === entry.branch;
    const marked = isMarked && branch !== null && mark.merged === entry.head;
    const landing = proven(entry.head) ?? (marked ? "merged" : null);
    if (!landing) {
      keep(
        `not merged into ${trunk ?? trunkName}${branch && gone.has(branch) ? " (its remote branch is gone)" : ""}`,
      );
      continue;
    }
    const live = liveHold(entry.path, use) ?? processHold(entry.path);
    if (live) {
      keep(live);
      continue;
    }
    const procs = registeredHold(entry.path, env, options.actor.session);
    if (procs) {
      keep(procs);
      continue;
    }
    const state = keepReason(entry.path, regenerable);
    if (state) {
      keep(state.reason);
      continue;
    }
    // A worktree without a commit of its own is new, not merged (#1540): its
    // slice keeps it while it is open, and a recent use for a day. A detached
    // one is finished only where its merge left it: a reviewer's looks the same.
    const finished =
      Boolean(landed) ||
      marked ||
      (branch === null ? isMarked && mark.head === entry.head : worked(branch, entry.head ?? ""));
    const open = finished ? null : facts.hold({ branch, worktree: entry.path });
    if (open) {
      keep(open);
      continue;
    }
    if (!finished && Date.now() - lastUsedMs(entry.path) < FRESH_MS) {
      keep("no commits of its own and used in the last 24 hours");
      continue;
    }
    out.removable.push({
      ...pick(entry, branch),
      place,
      reason: landing,
      bytes: landed ? 0 : directoryBytes(entry.path),
    });
  }
  const sweptBranches = new Set(out.removable.map((entry) => entry.branch).filter(Boolean));
  // The trash counts: a tree a killed cleanup left there may still be on its branch.
  const checkedOut = new Set(registeredWorktrees(cwd).map((entry) => shortBranch(entry.branch)));
  const isLongLived = gone.size || sweptBranches.size ? longLived(cwd, trunkName) : () => false;
  for (const [name, tip] of landed ? [] : gone) {
    if (name === trunkName || sweptBranches.has(name) || checkedOut.has(name)) continue;
    if (isLongLived(name)) {
      out.kept.push({
        path: "",
        branch: name,
        reason: "remote branch gone, but a long-lived branch of the branch policy",
      });
      continue;
    }
    const kept = keptBy(keeps, "branch", (target) => target === name);
    const held =
      unreadable ??
      (kept ? `decision ${kept.decision} keeps it` : restoredBranchHold(cwd, name, tip));
    if (held) {
      out.kept.push({ path: "", branch: name, reason: held });
      continue;
    }
    const proof = proven(tip);
    const isNew = proof && !worked(name, tip) ? newBranchHold(cwd, facts, name) : null;
    if (isNew) out.kept.push({ path: "", branch: name, reason: isNew });
    else if (proof) out.goneBranches.push({ name, reason: proof });
    else
      out.kept.push({
        path: "",
        branch: name,
        reason: `remote branch gone, but not merged into ${trunk ?? trunkName}`,
      });
  }
  const main = trees[0]?.path;
  const legacyDir = main ? path.join(path.dirname(main), `${path.basename(main)}-wt`) : null;
  const isEmptyDir = (dir: string): boolean => {
    try {
      return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0;
    } catch {
      return false;
    }
  };
  if (!landed && legacyDir && isEmptyDir(legacyDir)) out.emptyLegacyDirs.push(legacyDir);
  if (!options.apply) {
    for (const dir of out.emptyLegacyDirs)
      out.notes.push(`would remove empty legacy dir ${dir} (--apply)`);
    return out;
  }

  const dropBranch = (name: string, tip: string) => {
    const failed = deleteBranch(cwd, name, tip);
    if (failed) out.notes.push(failed);
    else out.deletedBranches.push(name);
  };
  let stale = false;
  const scratches = new Map(
    out.removable.map((candidate) => [candidate.path, workerScratchesOf(cwd, candidate.path, env)]),
  );
  for (const candidate of out.removable) {
    if (candidate.reason === "stale") {
      stale = true;
      continue;
    }
    const at = {
      branch: candidate.branch ? `refs/heads/${candidate.branch}` : null,
      head: candidate.head ?? "",
    };
    const late = removalCheck(candidate.path, at, regenerable, use);
    if (late) {
      out.kept.push({ path: candidate.path, branch: candidate.branch, reason: late });
      continue;
    }
    const trash = trashWorktree(cwd, candidate.path, candidate.branch, at.head, {
      dirs: scratches.get(candidate.path) ?? [],
      env,
      notes: out.notes,
    });
    if ("kept" in trash) {
      out.notes.push(keptLine(candidate.path, trash.kept));
      continue;
    }
    out.removed.push(candidate.path);
    out.trashed.push(trash.trashed);
    out.removedScratch.push(...trash.scratch);
    if (
      candidate.branch &&
      !isLongLived(candidate.branch) &&
      !registeredWorktrees(cwd).some((entry) => entry.branch === `refs/heads/${candidate.branch}`)
    )
      dropBranch(candidate.branch, at.head);
  }
  if (stale) {
    const failed = pruneStale(cwd);
    if (failed === null)
      for (const candidate of out.removable.filter((c) => c.reason === "stale")) {
        out.removed.push(candidate.path);
        // No trash entry to go with, and nobody asked for the notes in it.
        for (const dir of scratches.get(candidate.path) ?? [])
          if (fs.existsSync(dir))
            out.notes.push(
              `kept worker scratch ${dir}: its worktree is gone; workit gc --scratch lists it`,
            );
      }
    else out.notes.push(failed);
  }
  for (const entry of out.goneBranches) dropBranch(entry.name, gone.get(entry.name) ?? "");
  if (!landed) {
    out.purge = purgeTrash(cwd, TRASH_DAYS, env);
    out.removedDirs.push(...out.purge.dirs);
  }
  const purged = out.purge && purgeRow(out.purge);
  for (const dir of out.emptyLegacyDirs) if (removeIfEmpty(dir)) out.removedDirs.push(dir);
  if (out.removed.length || out.deletedBranches.length || out.removedDirs.length || purged) {
    const row = appendObserved(cwd, {
      type: "cleanup.removed",
      actor: options.actor,
      trigger: landed?.trigger ?? "gc --worktrees",
      worktrees: out.removed,
      branches: out.deletedBranches,
      dirs: out.removedDirs,
      ...(out.trashed.length ? { trash: out.trashed.map((entry) => entry.path) } : {}),
      ...purged,
      ...(out.removedScratch.length ? { scratch: out.removedScratch } : {}),
    });
    out.recorded = row.ok ? { id: String(row.value.id) } : { error: row.error };
  }
  return out;
}

/**
 * `git worktree prune`, with every registration it would drop claimed; why it
 * did not run, or null. It takes them all or none, so one that is kept keeps
 * the others too.
 */
export const pruneStale = (cwd: string): string | null => {
  const admins = adminDirs(cwd);
  const claims: (() => void)[] = [];
  try {
    for (const tree of nativeWorktrees(cwd).filter((entry) => entry.prunable)) {
      const admin = admins.get(tree.path);
      const claim = admin ? claimWorktree(admin) : null;
      if (typeof claim === "function") claims.push(claim);
      const held =
        (typeof claim === "string" ? claim : null) ??
        keepHold(cwd, [tree.path], shortBranch(tree.branch));
      if (held) return `stale registrations stay: ${tree.path}: ${held}`;
    }
    const failed = gitError(cwd, ["worktree", "prune"], SLOW);
    return failed && `git worktree prune failed: ${failed}`;
  } finally {
    for (const claim of claims) claim();
  }
};

const pick = (entry: WorktreeEntry, branch: string | null) => ({
  path: entry.path,
  branch,
  head: entry.head,
});

/** Forget the settings of a deleted branch. The file is read first: most have none, and git is a process more. */
const dropBranchConfig = (cwd: string, branch: string): void => {
  const common = gitDirs(cwd)?.commonDir;
  const text = common ? textOf(path.join(common, "config")) : null;
  if (text?.includes(`"${branch.replaceAll('"', '\\"')}"`))
    gitRun(cwd, ["config", "--local", "--remove-section", `branch.${branch}`]);
};

/**
 * Back `branch` up at `tip` and delete it, as every deletion of a local branch
 * here does; why it stayed, or null. One restored lately stays, also when the
 * caller judged it before that. Not `git branch -D`:
 * that deletes a commit made after the last look at the tip. What that
 * refuses (a worktree or a rebase on the branch) is refused here. Its trashed worktrees are claimed meanwhile, for a restore puts one
 * back on it, and then the branch, so the backup made or found here is still
 * there when the branch goes.
 */
export const dropRef = (cwd: string, branch: string, tip: string): string | null => {
  const entries = trashEntries(cwd).filter((entry) => entry.branch === branch);
  const admins = entries.length ? adminDirs(cwd) : null;
  const claims: (() => void)[] = [];
  try {
    for (const entry of entries) {
      const claim = claimWorktree(admins?.get(entry.path));
      if (typeof claim === "string") return claim;
      claims.push(claim);
    }
    return underBranch<string | null>(
      cwd,
      branch,
      () => {
        const ref = `refs/heads/${branch}`;
        const user = registeredWorktrees(cwd).find((tree) => tree.branch === ref);
        if (user) return `it is checked out in ${path.resolve(user.path)}`;
        const underway = operationsUnderway(cwd, branch);
        if (underway)
          return "unreadable" in underway
            ? `cannot tell whether an operation is under way (${underway.unreadable})`
            : `worktree ${underway.where}: ${underway.busy}`;
        const now = gitRun(cwd, ["rev-parse", "--verify", "--quiet", ref]);
        if (now.stdout.trim() !== tip) return now.ok ? "it moved meanwhile" : "it is gone already";
        const failed =
          restoredBranchHold(cwd, branch, tip) ??
          keepHold(cwd, [], branch) ??
          backupBranch(cwd, branch, tip) ??
          gitError(cwd, ["update-ref", "--no-deref", "-d", ref, tip]);
        if (failed === null) {
          dropBranchConfig(cwd, branch);
          const mark = restoredMark(cwd, branch);
          if (mark) fs.rmSync(mark, { force: true });
        }
        return failed;
      },
      (held) => held,
    );
  } finally {
    for (const claim of claims) claim();
  }
};

/** Delete a local branch still at `tip`, its backup ref made first; why it stayed, or null. */
const deleteBranch = (cwd: string, branch: string, tip: string): string | null => {
  const failed = dropRef(cwd, branch, tip);
  return failed && `could not delete local ${branch}: ${failed}`;
};

/** A PR/MR whose head branch has the asked name; `ours`: opened from the push repository, not a fork. */
export type BranchPr = {
  number: number;
  state: PrState;
  base: string;
  headSha: string | null;
  ours: boolean;
};

/**
 * The PRs of every branch in `names`, asked in one call (a call per branch
 * ran out of time). A name whose list was cut short is `"truncated"`.
 */
export type BranchForge = {
  listPrs: (names: readonly string[]) => ForgeResult<Map<string, BranchPr[] | "truncated">>;
};

/** Default time budget for `sweepBranches` before pausing with a resume cursor. */
const BRANCH_SWEEP_BUDGET_MS = 45_000;

/** Maximum branch names queried in a single forge GraphQL request. */
const BRANCH_PR_BATCH_SIZE = 40;

const BRANCH_CURSOR_FILE = "gc-branches-cursor.json";
const BRANCH_CURSOR_TTL_MS = 24 * 60 * 60 * 1000;

type BranchSweepCursor = {
  version: 1;
  apply: boolean;
  lastBranch: string;
  updatedAt: string;
  remaining: number;
  total: number;
};

const branchCursorPath = (cwd: string): string | null => {
  const store = resolveStore(cwd);
  return store instanceof Error ? null : path.join(store.dir, BRANCH_CURSOR_FILE);
};

const readBranchCursor = (cwd: string, now: number): BranchSweepCursor | null => {
  const cursorPath = branchCursorPath(cwd);
  if (!cursorPath) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cursorPath, "utf8")) as Partial<BranchSweepCursor>;
    if (
      raw?.version !== 1 ||
      typeof raw.lastBranch !== "string" ||
      !raw.lastBranch ||
      typeof raw.updatedAt !== "string" ||
      Number.isNaN(Date.parse(raw.updatedAt))
    )
      return null;
    if (now - Date.parse(raw.updatedAt) > BRANCH_CURSOR_TTL_MS) return null;
    return {
      version: 1,
      apply: raw.apply === true,
      lastBranch: raw.lastBranch,
      updatedAt: raw.updatedAt,
      remaining: typeof raw.remaining === "number" ? raw.remaining : 0,
      total: typeof raw.total === "number" ? raw.total : 0,
    };
  } catch {
    return null;
  }
};

const writeBranchCursor = (cwd: string, cursor: BranchSweepCursor): void => {
  const cursorPath = branchCursorPath(cwd);
  if (!cursorPath) return;
  try {
    fs.mkdirSync(path.dirname(cursorPath), { recursive: true });
    const temp = `${cursorPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(cursor)}\n`, { mode: 0o600 });
    fs.renameSync(temp, cursorPath);
  } catch {
    // Fail open: a missing cursor only restarts the next sweep from the beginning.
  }
};

const clearBranchCursor = (cwd: string): void => {
  const cursorPath = branchCursorPath(cwd);
  if (!cursorPath) return;
  try {
    fs.rmSync(cursorPath, { force: true });
  } catch {
    // Best effort cleanup.
  }
};

export type BranchSweep = {
  apply: boolean;
  trunk: string | null;
  /** Why the merged-PR check did not run (no forge access), or null when it did. */
  forgeSkipped: string | null;
  /** Local branches proven merged: gc deletes them (with --apply) or would. */
  deletable: { name: string; tip: string; reason: string }[];
  kept: { name: string; reason: string }[];
  /** --apply only: what went. */
  deleted: string[];
  /** Branch name this run resumed after, or null when started from the beginning. */
  resumedFrom?: string | null;
  /** Last branch checked when paused by the time budget, or null when finished. */
  stoppedAt?: string | null;
  /** Branches left unchecked when paused by the time budget. */
  remaining?: number;
  /** Total non-trunk local branches in this repository. */
  total?: number;
  notes: string[];
  recorded: { id: string } | { error: string } | null;
};

/** Long-lived by convention, whatever the policy says: gc never deletes them. */
const CONVENTIONAL_LONG_LIVED = ["main", "master", "develop", "production", "staging"];
const CONVENTIONAL_LONG_LIVED_PREFIXES = ["release/", "hotfix/"];

/**
 * The branches the workspace keeps receiving work on: the trunk and default
 * target, git-flow develop and production, every release track's branches,
 * the policy's protected names, and the conventional long-lived names and
 * `release/*`, `hotfix/*` (a repo with no policy or track configured). Never swept.
 */
function longLived(cwd: string, trunkName: string): (name: string) => boolean {
  const names = new Set([trunkName, ...CONVENTIONAL_LONG_LIVED]);
  try {
    const target = resolveBranchPolicyFor(cwd).defaultTargetBranch;
    if (typeof target === "string" && target) names.add(target);
  } catch (error) {
    unlessStopped(error);
    // an unreadable policy adds nothing; isProtectedTarget fails closed below
  }
  const flow = gitFlowOf(cwd);
  if (flow) for (const name of [flow.develop, flow.production]) names.add(name);
  for (const name of trackBranches(workspaceReleaseTracks(cwd).tracks)) names.add(name);
  return (name) =>
    names.has(name) ||
    CONVENTIONAL_LONG_LIVED_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    isProtectedTarget(cwd, name);
}

/** When `branch` last moved: its newest reflog entry, else its tip's commit time (epoch ms). */
const branchMovedMs = (cwd: string, facts: SliceFacts, branch: string): number => {
  const moved = facts.movedAt(branch);
  if (moved !== null) return moved;
  const commit = gitRun(cwd, ["log", "-n", "1", "--format=%ct", `refs/heads/${branch}`, "--"]);
  return commit.ok ? Number(commit.stdout.trim()) * 1000 || 0 : 0;
};

/** Why a branch with no commit of its own stays, or null: a slice may need it, or it moved in the last day. */
const newBranchHold = (
  cwd: string,
  facts: SliceFacts,
  branch: string,
  now = Date.now(),
): string | null =>
  facts.hold({ branch, worktree: null }) ??
  (now - branchMovedMs(cwd, facts, branch) < FRESH_MS
    ? "no commits of its own and created or moved in the last 24 hours (fresh)"
    : null);

/**
 * Commits on `tip` whose patch, whitespace included, is not on `trunk`; null
 * when git cannot say. Not `git cherry`: it ignores whitespace and skips merges.
 */
const unlandedCommits = (
  cwd: string,
  trunk: string,
  tip: string,
  patches: TrunkPatches,
): number | null => {
  const base = gitRun(cwd, ["merge-base", trunk, tip]);
  const own = base.ok ? commitPatches(cwd, [`${trunk}..${tip}`]) : null;
  if (!own?.size) return own && 0;
  const landed = trunkPatchesSince(cwd, base.stdout.trim(), trunk, patches);
  return [...own.values()].filter((id) => !settled(id, landed)).length;
};

type PrProof = { proof: string } | { keep: string } | null;

/** What the forge's `answer` says of `name` at `tip`: a merged PR into the trunk or a policy branch, an open PR, or nothing. */
function prProof(
  answer: ReturnType<BranchForge["listPrs"]>,
  name: string,
  tip: string,
  trunkName: string,
  isLongLived: (name: string) => boolean,
): PrProof {
  if (!answer.ok) return { keep: `PR lookup failed (${firstLine(answer.error)})` };
  const found = answer.data.get(name);
  if (!found) return { keep: "PR lookup failed (the forge did not answer for it)" };
  if (found === "truncated") return { keep: "it has more PRs than one lookup reads" };
  // A same-named branch in a fork is not ours, unless it is this very commit.
  const prs = found.filter((pr) => pr.ours || pr.headSha === tip);
  const open = prs.find((pr) => pr.state === "open");
  if (open) return { keep: `open PR #${open.number}` };
  const merged = prs.filter((pr) => pr.state === "merged" && pr.headSha === tip);
  const landed = merged.find((pr) => pr.base === trunkName || isLongLived(pr.base));
  if (landed) return { proof: `merged PR #${landed.number}` };
  return merged.length
    ? {
        keep: `PR #${merged[0].number} merged into ${merged[0].base}, not ${trunkName} or a long-lived branch (a stack parent)`,
      }
    : null;
}

/**
 * List (and with `apply`, delete) local branches whose work is on the trunk:
 * the tip is the head of a PR merged into the trunk or a long-lived branch
 * (forge connected), no commit is missing from the trunk by patch id, or
 * mergeProof holds. Kept and named: the trunk and long-lived
 * policy branches, one a decision keeps, a branch checked out in any worktree (a host's
 * `worktree-agent-*` one included), an open PR, a PR merged into a stack
 * parent, a commit not on the trunk, and a branch with no commits of its own
 * whose slice is open or that moved in the last 24 hours. Deletions are recorded in one ledger row.
 */
export function sweepBranches(
  cwd: string,
  options: {
    apply: boolean;
    actor: LedgerActor;
    /** null: no forge access; `forgeSkipped` names why. */
    forge: BranchForge | null;
    forgeSkipped?: string;
    now?: number;
    /** Explicitly continue from the saved resume cursor. */
    continue?: boolean;
    /** Maximum wall-clock budget in ms before pausing and saving a resume cursor. */
    budgetMs?: number;
    /** Clock source for deterministic budget checks (defaults to Date.now). */
    clock?: () => number;
  },
): BranchSweep {
  const trunkName = defaultTrunk(cwd);
  const trunk = trunkRef(cwd, trunkName);
  const out: BranchSweep = {
    apply: options.apply,
    trunk,
    forgeSkipped: options.forge ? null : (options.forgeSkipped ?? "no forge access"),
    deletable: [],
    kept: [],
    deleted: [],
    resumedFrom: null,
    stoppedAt: null,
    remaining: 0,
    total: 0,
    notes: [],
    recorded: null,
  };
  if (!trunk) {
    out.notes.push(`no trunk ref for ${trunkName}; nothing can be proven merged`);
    return out;
  }
  const { keeps, error: unreadable } = readKeeps(cwd);
  const stop = redirected() ?? unreadable;
  if (stop) {
    out.notes.push(`${stop}; every branch is kept`);
    return out;
  }
  const refs = gitRun(cwd, [
    "for-each-ref",
    "--format=%(refname:short)%09%(objectname)",
    "refs/heads",
  ]);
  if (!refs.ok) {
    out.notes.push(`cannot list local branches: ${firstLine(refs.stderr)}`);
    return out;
  }
  if (options.apply) {
    tidyBranchClaims(cwd);
    finishTrash(cwd);
  }
  const checkedOut = new Map<string, string>();
  for (const entry of registeredWorktrees(cwd)) {
    const name = shortBranch(entry.branch);
    if (name) checkedOut.set(name, path.resolve(entry.path));
  }
  const isLongLived = longLived(cwd, trunkName);
  const clock = options.clock ?? Date.now;
  const now = options.now ?? clock();
  const budgetMs = options.budgetMs ?? BRANCH_SWEEP_BUDGET_MS;
  const deadline = clock() + budgetMs;

  const allBranches = refs.stdout
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([name, tip]) => Boolean(name && tip && name !== trunkName && !name.startsWith("-")))
    .map(([name, tip]) => ({ name, tip }))
    .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  out.total = allBranches.length;

  const savedCursor = readBranchCursor(cwd, now);
  let activeBranches = allBranches;
  if (savedCursor && (options.continue || savedCursor.apply === options.apply)) {
    const after = allBranches.filter((entry) => entry.name > savedCursor.lastBranch);
    const skipped = allBranches.length - after.length;
    if (skipped > 0) {
      out.resumedFrom = savedCursor.lastBranch;
      out.notes.push(
        `resumed after ${savedCursor.lastBranch} (${skipped} earlier branch${skipped === 1 ? "" : "es"} skipped)`,
      );
      activeBranches = after;
    }
  } else if (options.continue) {
    out.notes.push("no saved resume point; checking from the beginning");
  }

  // One git call identifies every local branch already an ancestor of `trunk`
  // (`rev-list --count trunk..tip === 0`), avoiding per-branch `rev-list` spawns.
  const mergedRefs = gitRun(cwd, [
    "for-each-ref",
    `--merged=${trunk}`,
    "--format=%(refname:short)",
    "refs/heads",
  ]);
  const mergedSet = mergedRefs.ok ? new Set(mergedRefs.stdout.split("\n").filter(Boolean)) : null;

  const facts = sliceFacts(cwd);
  const newHold = (name: string, tip: string): string | null =>
    facts.hasOwnWork(name, tip) ? null : newBranchHold(cwd, facts, name, now);
  /** All that `tip` has beyond the trunk is merges. */
  const onlyMerges = (tip: string): boolean => {
    const own = gitRun(cwd, ["rev-list", "--count", "--no-merges", `${trunk}..${tip}`]);
    return own.ok && own.stdout.trim() === "0";
  };
  const candidates: { name: string; tip: string; noneOwn: boolean }[] = [];
  for (const { name, tip } of activeBranches) {
    const keep = (reason: string) => out.kept.push({ name, reason });
    if (isLongLived(name)) {
      keep("a long-lived branch of the branch policy");
      continue;
    }
    const where = checkedOut.get(name);
    if (where) {
      keep(`checked out in ${where}`);
      continue;
    }
    const kept = keptBy(keeps, "branch", (target) => target === name);
    const held = kept ? `decision ${kept.decision} keeps it` : restoredBranchHold(cwd, name, tip);
    if (held) {
      keep(held);
      continue;
    }
    const noneOwn =
      mergedSet !== null
        ? mergedSet.has(name)
        : (() => {
            const own = gitRun(cwd, ["rev-list", "--count", `${trunk}..${tip}`]);
            return own.ok && own.stdout.trim() === "0";
          })();
    const isNew = noneOwn ? newHold(name, tip) : null;
    if (isNew) {
      keep(isNew);
      continue;
    }
    candidates.push({ name, tip, noneOwn });
  }

  // Query the forge FIRST (in batches of BRANCH_PR_BATCH_SIZE) so branches
  // settled by a merged or open PR skip expensive git patch-id / diff scans.
  const patches: TrunkPatches = new Map();
  let processed = 0;
  let lastProcessed: string | null = null;
  let paused = false;

  for (let offset = 0; offset < candidates.length; offset += BRANCH_PR_BATCH_SIZE) {
    if (processed > 0 && clock() >= deadline) {
      paused = true;
      break;
    }
    const chunk = candidates.slice(offset, offset + BRANCH_PR_BATCH_SIZE);
    const answer = options.forge ? options.forge.listPrs(chunk.map((entry) => entry.name)) : null;
    for (const { name, tip, noneOwn } of chunk) {
      if (processed > 0 && clock() >= deadline) {
        paused = true;
        break;
      }
      const keep = (reason: string) => out.kept.push({ name, reason });
      const pr = answer ? prProof(answer, name, tip, trunkName, isLongLived) : null;
      if (pr && "keep" in pr) {
        keep(pr.keep);
        lastProcessed = name;
        processed += 1;
        continue;
      }
      let reason: string | null = pr?.proof ?? null;
      if (!reason && noneOwn) reason = `no commits off ${trunk}`;
      if (!reason) {
        const unlanded = unlandedCommits(cwd, trunk, tip, patches);
        // A merge of the base is no work of its own either.
        const isNew = unlanded === 0 && onlyMerges(tip) ? newHold(name, tip) : null;
        if (isNew) {
          keep(isNew);
          lastProcessed = name;
          processed += 1;
          continue;
        }
        if (unlanded === 0) reason = `every commit is on ${trunk} by patch id`;
        if (!reason) reason = mergeProof(cwd, tip, trunk, patches);
        if (!reason) {
          keep(
            unlanded === null
              ? `cannot tell whether its commits are on ${trunk}`
              : `${unlanded} commit${unlanded === 1 ? "" : "s"} not on ${trunk} by patch id`,
          );
          lastProcessed = name;
          processed += 1;
          continue;
        }
      }
      out.deletable.push({ name, tip, reason });
      lastProcessed = name;
      processed += 1;
    }
    if (paused) break;
  }

  if (options.apply) {
    for (const entry of out.deletable) {
      const failed = deleteBranch(cwd, entry.name, entry.tip);
      if (failed) out.notes.push(failed);
      else out.deleted.push(entry.name);
    }
    if (out.deleted.length) {
      const row = appendObserved(cwd, {
        type: "cleanup.removed",
        actor: options.actor,
        trigger: "gc --branches",
        worktrees: [],
        branches: out.deleted,
        heads: Object.fromEntries(
          out.deletable
            .filter((entry) => out.deleted.includes(entry.name))
            .map((entry) => [entry.name, entry.tip]),
        ),
      });
      out.recorded = row.ok ? { id: String(row.value.id) } : { error: row.error };
    }
  }

  const remaining = candidates.length - processed;
  if (paused && remaining > 0 && lastProcessed !== null) {
    out.stoppedAt = lastProcessed;
    out.remaining = remaining;
    writeBranchCursor(cwd, {
      version: 1,
      apply: options.apply,
      lastBranch: lastProcessed,
      updatedAt: new Date(now).toISOString(),
      remaining,
      total: out.total,
    });
    out.notes.push(
      `time budget reached (${processed} checked, ${remaining} remaining); run \`workit gc --branches${options.apply ? " --apply" : ""} --continue\` to resume after ${lastProcessed}`,
    );
  } else {
    clearBranchCursor(cwd);
  }

  return out;
}

/** A PR/MR returned for a remote branch sweep (#1198). */
export type RemoteBranchPr = {
  number: number;
  state: PrState;
  base: string;
  headSha: string | null;
  /** The PR/MR author's login/username; null when unknown. */
  author: string | null;
  /** True when the PR/MR head comes from the target repository itself (never a fork / cross-repo PR). */
  sameRepo: boolean;
};

/** Repository metadata needed to safely sweep remote branches (#1198). */
export type RemoteRepoState = {
  /** Default branch reported by the forge (e.g. "main"), or null when unknown. */
  defaultBranch: string | null;
  /** Branches marked protected by the forge (classic branch protection or rulesets). */
  protectedBranches: ReadonlySet<string>;
  /** Branches currently used as base (target) by any open PR/MR. */
  openBaseBranches: ReadonlySet<string>;
  /** Branches currently used as head (source, same-repo) by any open PR/MR. */
  openHeadBranches: ReadonlySet<string>;
  /** The authenticated forge login (for default author filtering), or null when unreadable. */
  viewer: string | null;
};

/** Forge queries for `workit gc --remote` (#1198). */
export type RemoteBranchForge = {
  repoState: () => ForgeResult<RemoteRepoState>;
  listPrs: (names: readonly string[]) => ForgeResult<Map<string, RemoteBranchPr[] | "truncated">>;
};

export type RemoteBranchSweep = {
  apply: boolean;
  remote: string;
  includeOthers: boolean;
  viewer: string | null;
  /** Merged, unmoved remote branches eligible for deletion. */
  deletable: { name: string; sha: string; pr: number; base: string; author: string | null }[];
  /** Closed (not merged), unmoved remote branches — listed separately, never deleted. */
  closedUnmerged: { name: string; sha: string; pr: number; base: string; author: string | null }[];
  /** Branches excluded by safety invariants (kept for JSON diagnostics, not listed in human output). */
  kept: { name: string; reason: string }[];
  /** --apply only: remote branches deleted, with their 14-day local backup refs. */
  deleted: { name: string; sha: string; backupRef: string; pr: number }[];
  /** --apply only: eligible branches whose deletion or backup failed. */
  failed: { name: string; sha: string; reason: string }[];
  notes: string[];
  recorded: { id: string } | { error: string } | null;
};

const FULL_SHA = /^[0-9a-f]{40,64}$/u;

/** Enumerate remote heads (and symbolic HEAD) strictly under `refs/heads/`; never tags. */
function listRemoteHeads(
  cwd: string,
  remote: string,
  url: string,
  timeoutMs: number,
  auth?: GitNetworkAuth | null,
): ForgeResult<{ defaultBranch: string | null; heads: Map<string, string> }> {
  const remoteRun = gitNetwork(
    cwd,
    ["ls-remote", "--symref", remote, "HEAD", "refs/heads/*"],
    timeoutMs,
    auth,
  );
  if (!remoteRun.ok)
    return failure(
      "unavailable",
      remoteRun.timedOut
        ? `git ls-remote ${url} timed out after ${timeoutMs} ms`
        : `git ls-remote ${url} failed: ${firstLine(remoteRun.stderr) || "unreachable or not authorized"}`,
    );
  let remoteDefault: string | null = null;
  const heads = new Map<string, string>();
  for (const row of remoteRun.stdout.split(/\r?\n/u)) {
    const symref = /^ref:\s+refs\/heads\/(.+)\tHEAD$/u.exec(row);
    if (symref) {
      remoteDefault = symref[1];
      continue;
    }
    const [sha = "", ref = ""] = row.split(/\s+/u);
    if (!FULL_SHA.test(sha) || !ref.startsWith("refs/heads/")) continue;
    const name = ref.slice("refs/heads/".length);
    if (!name || name.startsWith("-")) continue;
    heads.set(name, sha);
  }
  return success({ defaultBranch: remoteDefault, heads });
}

/**
 * List (and with `apply`, delete) merged, unmoved remote branches (#1198).
 *
 * Invariants:
 * - Never lists or deletes tags (only `refs/heads/*` are read and deleted).
 * - Never lists or deletes default, long-lived, policy-protected or forge-protected branches.
 * - Never lists or deletes a branch used as base (or head) by an open PR/MR.
 * - Never lists or deletes a fork / cross-repository PR's branch.
 * - Never lists or deletes another author's branch unless `includeOthers` is true.
 * - Only eligible when the live remote tip SHA still equals the merged PR's head SHA.
 * - Closed-unmerged (unmoved) PR branches are listed separately under `closedUnmerged` and never deleted.
 * - Before deleting each remote branch, fetches missing objects and writes a 14-day local backup ref
 *   under `refs/workit/trash/`, then atomically deletes with `--force-with-lease=refs/heads/<branch>:<sha>`.
 */
export function sweepRemoteBranches(
  cwd: string,
  options: {
    apply: boolean;
    actor: LedgerActor;
    forge: RemoteBranchForge;
    remote?: string | null;
    includeOthers?: boolean;
    auth?: GitNetworkAuth | null;
    timeoutMs?: number;
  },
): ForgeResult<RemoteBranchSweep> {
  const elsewhere = redirected();
  if (elsewhere) return failure("blocked", elsewhere);
  const configuredRemotes = remoteNames(cwd);
  if (options.remote !== undefined && options.remote !== null) {
    if (!options.remote || options.remote.startsWith("-"))
      return failure("invalid_input", "remote name must not be empty or start with -");
    if (!configuredRemotes.includes(options.remote))
      return failure("not_found", `remote "${options.remote}" is not configured`, "git remote -v");
  }
  const remote =
    options.remote ??
    pushRemoteName(cwd, currentBranch(cwd)) ??
    (configuredRemotes.includes("origin") ? "origin" : null);
  if (!remote)
    return failure("not_found", "no remote is configured", "git remote add origin <url>");
  const rawUrl = pushUrl(cwd, remote);
  if (!rawUrl)
    return failure(
      "blocked",
      `remote "${remote}" has no single push URL`,
      `git remote get-url --push --all ${remote}  # keep exactly one push URL`,
    );
  const local = parseRemoteUrl(rawUrl)?.protocol === "file";
  if (!local && !pushTargetIsStable(cwd, rawUrl))
    return failure(
      "blocked",
      `push_target_rewritten: the push URL of "${remote}" is rewritten by a url.*.insteadOf rule, so the destination is not the one checked`,
      "git config --get-regexp '^url\\.'  # remove the rewrite for this remote",
    );
  const { keeps, error: unreadableKeeps } = readKeeps(cwd);
  if (unreadableKeeps) return failure("blocked", `${unreadableKeeps}; every remote branch is kept`);

  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUTS.network;
  const safeUrl = redactRemote(rawUrl);
  const remoteHeads = listRemoteHeads(cwd, remote, safeUrl, timeoutMs, options.auth);
  if (!remoteHeads.ok) return remoteHeads;

  const repoState = options.forge.repoState();
  if (!repoState.ok) return repoState;
  const includeOthers = options.includeOthers === true;
  const viewer = repoState.data.viewer;
  if (!includeOthers && !viewer)
    return failure(
      "blocked",
      "cannot determine the authenticated forge login to filter branches by author",
      "authenticate with the forge CLI, or pass --include-others to include other authors' branches",
    );

  const trunkName = defaultTrunk(cwd);
  const isLongLived = longLived(cwd, trunkName);
  const protectedLower = new Set<string>([
    ...CONVENTIONAL_LONG_LIVED.map((name) => name.toLowerCase()),
    trunkName.toLowerCase(),
    ...[...repoState.data.protectedBranches].map((name) => name.toLowerCase()),
  ]);
  if (remoteHeads.data.defaultBranch)
    protectedLower.add(remoteHeads.data.defaultBranch.toLowerCase());
  if (repoState.data.defaultBranch) protectedLower.add(repoState.data.defaultBranch.toLowerCase());

  const out: RemoteBranchSweep = {
    apply: options.apply,
    remote,
    includeOthers,
    viewer,
    deletable: [],
    closedUnmerged: [],
    kept: [],
    deleted: [],
    failed: [],
    notes: [],
    recorded: null,
  };

  const toQuery: { name: string; sha: string }[] = [];
  for (const [name, sha] of remoteHeads.data.heads) {
    const lower = name.toLowerCase();
    if (protectedLower.has(lower) || isLongLived(name)) {
      out.kept.push({ name, reason: "default or protected branch" });
      continue;
    }
    if (repoState.data.openBaseBranches.has(name)) {
      out.kept.push({ name, reason: "used as base branch by an open PR" });
      continue;
    }
    if (repoState.data.openHeadBranches.has(name)) {
      out.kept.push({ name, reason: "has an open PR" });
      continue;
    }
    const keptDecision = keptBy(keeps, "branch", (target) => target === name);
    if (keptDecision) {
      out.kept.push({ name, reason: `decision ${keptDecision.decision} keeps it` });
      continue;
    }
    toQuery.push({ name, sha });
  }

  if (toQuery.length > 0) {
    const prAnswer = options.forge.listPrs(toQuery.map((entry) => entry.name));
    if (!prAnswer.ok) return prAnswer;
    const viewerLower = viewer?.toLowerCase() ?? null;
    const authorAllowed = (author: string | null): boolean =>
      includeOthers ||
      (viewerLower !== null && author !== null && author.toLowerCase() === viewerLower);

    for (const { name, sha } of toQuery) {
      const found = prAnswer.data.get(name);
      if (!found) {
        out.kept.push({ name, reason: "PR lookup did not answer for it" });
        continue;
      }
      if (found === "truncated") {
        out.kept.push({ name, reason: "more PRs than one lookup reads" });
        continue;
      }
      const sameRepoPrs = found.filter((pr) => pr.sameRepo);
      if (found.length > 0 && sameRepoPrs.length === 0) {
        out.kept.push({ name, reason: "fork / cross-repository PR" });
        continue;
      }
      const open = sameRepoPrs.find((pr) => pr.state === "open");
      if (open) {
        out.kept.push({ name, reason: `open PR #${open.number}` });
        continue;
      }
      const mergedAtTip = sameRepoPrs.find((pr) => pr.state === "merged" && pr.headSha === sha);
      if (mergedAtTip) {
        if (!authorAllowed(mergedAtTip.author)) {
          out.kept.push({
            name,
            reason: `authored by ${mergedAtTip.author ?? "unknown"} (pass --include-others to include)`,
          });
          continue;
        }
        out.deletable.push({
          name,
          sha,
          pr: mergedAtTip.number,
          base: mergedAtTip.base,
          author: mergedAtTip.author,
        });
        continue;
      }
      const mergedMoved = sameRepoPrs.find((pr) => pr.state === "merged");
      if (mergedMoved) {
        out.kept.push({ name, reason: `moved since merged PR #${mergedMoved.number}` });
        continue;
      }
      const closedAtTip = sameRepoPrs.find((pr) => pr.state === "closed" && pr.headSha === sha);
      if (closedAtTip) {
        if (!authorAllowed(closedAtTip.author)) {
          out.kept.push({
            name,
            reason: `closed PR authored by ${closedAtTip.author ?? "unknown"}`,
          });
          continue;
        }
        out.closedUnmerged.push({
          name,
          sha,
          pr: closedAtTip.number,
          base: closedAtTip.base,
          author: closedAtTip.author,
        });
        continue;
      }
      out.kept.push({ name, reason: "no merged PR at current tip" });
    }
  }

  if (!options.apply || out.deletable.length === 0) return success(out);

  // Ensure every candidate commit exists locally before creating its 14-day backup ref.
  const missingCommits = out.deletable.filter((entry) => !hasCommit(cwd, entry.sha));
  if (missingCommits.length > 0) {
    const batch = gitNetwork(
      cwd,
      [
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--quiet",
        remote,
        ...missingCommits.map((entry) => `refs/heads/${entry.name}`),
      ],
      timeoutMs,
      options.auth,
    );
    if (!batch.ok && missingCommits.length > 1) {
      for (const entry of missingCommits) {
        if (hasCommit(cwd, entry.sha)) continue;
        gitNetwork(
          cwd,
          [
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--quiet",
            remote,
            `refs/heads/${entry.name}`,
          ],
          timeoutMs,
          options.auth,
        );
      }
    }
  }

  for (const entry of out.deletable) {
    if (!hasCommit(cwd, entry.sha)) {
      out.failed.push({
        name: entry.name,
        sha: entry.sha,
        reason: "could not fetch commit for 14-day local backup ref; remote branch kept",
      });
      continue;
    }
    const backup = underBranch(
      cwd,
      entry.name,
      () => backupBranchRef(cwd, entry.name, entry.sha),
      (held) => ({ ok: false as const, error: held }),
    );
    if (!backup.ok) {
      out.failed.push({ name: entry.name, sha: entry.sha, reason: backup.error });
      continue;
    }
    const pushed = gitNetwork(
      cwd,
      [
        "push",
        "--porcelain",
        "--no-follow-tags",
        "--recurse-submodules=no",
        `--force-with-lease=refs/heads/${entry.name}:${entry.sha}`,
        remote,
        `:refs/heads/${entry.name}`,
      ],
      timeoutMs,
      options.auth,
    );
    if (!pushed.ok) {
      if (!backup.existed) gitRun(cwd, ["update-ref", "-d", backup.ref, entry.sha]);
      const text = `${pushed.stderr}\n${pushed.stdout}`;
      const reason = pushed.timedOut
        ? `timed out deleting ${remote}/${entry.name}`
        : /stale info/iu.test(text)
          ? `${remote}/${entry.name} moved since it was checked; kept`
          : firstLine(pushed.stderr || pushed.stdout) || `git push delete failed`;
      out.failed.push({ name: entry.name, sha: entry.sha, reason });
      continue;
    }
    out.deleted.push({ name: entry.name, sha: entry.sha, backupRef: backup.ref, pr: entry.pr });
  }

  if (out.deleted.length > 0) {
    const row = appendObserved(cwd, {
      type: "cleanup.removed",
      actor: options.actor,
      trigger: "gc --remote",
      remote,
      worktrees: [],
      branches: out.deleted.map((entry) => entry.name),
      heads: Object.fromEntries(out.deleted.map((entry) => [entry.name, entry.sha])),
    });
    out.recorded = row.ok ? { id: String(row.value.id) } : { error: row.error };
  }
  return success(out);
}
