// Nothing a finished change made stays on disk (#653). After a merge, the
// branch's clean worktree (made by `workit fanout worktree create`, or under
// the managed root) and its local branch go, and the ledger says what went.
// `workit gc --worktrees` sweeps what earlier changes left: merged or
// squash-merged clean worktrees in Workit's places (the managed root
// `<state>/worktrees`, the pre-move root `~/.cache/workit-wt`, legacy
// `<repo>-wt`/`workit-wt` dirs beside a project, the temp dir), stale
// registrations, and local branches whose remote is gone once merged.
// Ignored files under a regenerable dir (the built-in list, plus the repo's
// `cleanup.regenerable` globs in .workit/checks.json) do not keep a worktree.
// Never forced, and what cannot be read is kept: a worktree with work git
// hides or that only it holds (keepReason), a locked or unmerged one, the main checkout and
// the checkout the command runs in are kept and named. A slice worktree the
// merge ran inside is marked landed and goes once no process has its cwd
// there: at the end of that merge, else at the next merge or gc.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCheckConfig } from "../check-config";
import { defaultTrunk, gitRun, nulList, trunkRef } from "../fanout";
import {
  SCRATCH_DIR,
  listWorktrees,
  removeWorkerScratch,
  workerScratchesOf,
  type WorktreeEntry,
} from "../fanout-worktree";
import type { ForgeResult, PrState } from "../forge/types";
import { gitRedirectsIn } from "../git/env-redirect";
import { BACKUP_DIR } from "../git/hide-unstaged";
import { GIT_TIMEOUTS, pushRemoteName } from "../git/rev";
import { FANOUT_TOKEN_FILE } from "../hooks/worktree-confine";
import {
  appendObserved,
  parseKeepTarget,
  readLedger,
  type KeepTarget,
  type LedgerActor,
  type ReadRow,
} from "../ledger";
import { gitFlowOf, isProtectedTarget, resolveBranchPolicyFor } from "./branch";
import { activeSession } from "./live-session";
import { workspaceReleaseTracks, trackBranches } from "./release-tracks";
import { heldWithin, stopProcesses } from "./procs";
import { leaseDir, parseLease, staleReason } from "./resources";
import { isWorkitMarkerPath } from "./task-store";
import { legacyWorktreesDir, stateDir, worktreesDir } from "./workit-paths.mjs";
import { matchWorkspace, workspaceCleanup } from "./workspaces";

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

/** What `git <args>` prints, byte for byte (one char per byte), or null when it fails. */
const gitBytes = (cwd: string, args: string[], input = ""): string | null => {
  const run = spawnSync("git", args, {
    cwd,
    input: Buffer.from(input, "latin1"),
    maxBuffer: 256 * 1024 * 1024,
    timeout: SLOW,
    killSignal: "SIGKILL",
    windowsHide: true,
    env: {
      ...process.env,
      PATH: process.env.PATH ?? "",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      LANGUAGE: "C",
    },
  });
  return run.status === 0 ? run.stdout.toString("latin1") : null;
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

/**
 * A host's own isolated worktree (Claude Code's `.claude/worktrees/agent-*`):
 * the host owns the directory, so Workit never removes it; its branch goes
 * once merged and checked out nowhere (`gc --branches`).
 */
const hostOwned = (worktree: string): boolean =>
  /\/\.claude\/worktrees\/[^/]+$/u.test(canonical(worktree));

const HOST_OWNED = "a host-owned worktree (.claude/worktrees); the host removes it";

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

/**
 * An operation under way anywhere in the repository, read from the admin
 * dirs (the common git dir and each `<common>/worktrees/<id>/`), never
 * through a worktree's path: a locked worktree whose directory is away, or a
 * prunable one, still has its rebase state there. `unreadable` when an admin
 * dir cannot be listed (the caller keeps the branch: fail closed).
 */
export function operationsUnderway(
  cwd: string,
): { where: string; busy: string } | { unreadable: string } | null {
  const common = gitRun(cwd, ["rev-parse", "--git-common-dir"]);
  if (!common.ok) return { unreadable: `git rev-parse --git-common-dir failed in ${cwd}` };
  const root = path.resolve(cwd, common.stdout.trim());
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
    if (!found) continue;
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
  try {
    const dir = gitDirOf(worktree);
    return !!dir && fs.readFileSync(path.join(dir, FANOUT_TOKEN_FILE), "utf8").trim() !== "";
  } catch {
    return false;
  }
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

type IndexEntry = { flagged: boolean; mode: string; sha: string; file: string };

/** Every index entry, with whether assume-unchanged or skip-worktree hides it from `git status`. */
function indexEntries(worktree: string): IndexEntry[] | null {
  const files = gitRun(worktree, [...FULL_READ, "ls-files", "-s", "-v", "-z"]);
  if (!files.ok) return null;
  return nulList(files.stdout).map((line) => {
    const tab = line.indexOf("\t");
    const [tag, mode, sha] = line.slice(0, tab).split(" ");
    return { flagged: /^[a-zS]/u.test(tag), mode, sha, file: line.slice(tab + 1) };
  });
}

/**
 * Files flagged assume-unchanged or skip-worktree whose content on disk is
 * not the index's: `git status` never names them. One that is not on disk
 * (sparse checkout) holds nothing; one that cannot be compared counts.
 */
function hiddenEdits(worktree: string, index: readonly IndexEntry[]): string[] {
  const edited: string[] = [];
  const compare: IndexEntry[] = [];
  for (const entry of index.filter((item) => item.flagged)) {
    try {
      const stat = fs.lstatSync(path.join(worktree, entry.file));
      // `--stdin-paths` takes one path per line and unquotes one that starts with a quote.
      const plain = stat.isFile() && entry.mode.startsWith("100") && !/^"|[\r\n]/u.test(entry.file);
      if (plain) compare.push(entry);
      else edited.push(entry.file);
    } catch (error) {
      if (!missing(error)) edited.push(entry.file);
    }
  }
  if (!compare.length) return edited;
  const paths = Buffer.from(compare.map((entry) => `${entry.file}\n`).join("")).toString("latin1");
  const hashes = gitBytes(worktree, ["hash-object", "--stdin-paths"], paths)?.split("\n") ?? [];
  return [
    ...edited,
    ...compare.filter((entry, at) => hashes[at] !== entry.sha).map((entry) => entry.file),
  ];
}

/**
 * Ignored paths under these directories are rebuilt by a tool; removing them
 * loses nothing. Only ignored paths are matched, so a tracked `bin/` of
 * scripts never is.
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
  ".cache",
]);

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
 * segments is in the built-in list, or it or a parent dir matches a repo glob.
 * Anything nested under such a dir counts, a `.env` included.
 */
const regenerablePath = (file: string, globs: readonly string[]): boolean => {
  const segments = file.replace(/\/+$/u, "").split("/");
  if (segments.some((segment) => REGENERABLE.has(segment))) return true;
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

const IGNORED_REASON = "ignored files that are not regenerable";

const listed = (paths: readonly string[]): string =>
  `${paths.slice(0, DIRTY_SHOWN).join(", ")}${paths.length > DIRTY_SHOWN ? `, … (${paths.length} in all)` : ""}`;

const count = (total: number, noun: string): string => `${total} ${noun}${total === 1 ? "" : "s"}`;

type Held = { paths: string[]; reason: string };

const UNREADABLE: Held = { paths: ["unreadable"], reason: "unreadable state" };

/**
 * The first repository under `start` (relative to `worktree`): a `.git` file
 * or directory, or a bare repository. Dependencies under `node_modules` are
 * not searched and symlinks not followed. Null: none; `unreadable`: a
 * directory cannot be listed.
 */
function repositoryIn(worktree: string, start: string): { found: string } | "unreadable" | null {
  const pending = [start.replace(/\/+$/u, "")];
  while (pending.length) {
    const dir = pending.pop() as string;
    if (dir.split("/").includes("node_modules")) continue;
    let entries: fs.Dirent[];
    try {
      if (!fs.lstatSync(path.join(worktree, dir)).isDirectory()) continue;
      entries = fs.readdirSync(path.join(worktree, dir), { withFileTypes: true });
    } catch (error) {
      if (missing(error)) continue;
      return "unreadable";
    }
    const names = new Set(entries.map((entry) => entry.name));
    if (names.has(".git") || ["HEAD", "objects", "refs"].every((name) => names.has(name)))
      return { found: dir };
    for (const entry of entries) if (entry.isDirectory()) pending.push(`${dir}/${entry.name}`);
  }
  return null;
}

/** Another registered worktree or a repository inside `worktree`, which would go with it. */
function nestedHold(worktree: string, suspects: readonly string[]): Held | null {
  const registered = nativeWorktrees(worktree);
  const own = canonical(worktree);
  if (!registered.some((entry) => canonical(entry.path) === own)) return UNREADABLE;
  const inner = registered
    .map((entry) => entry.path)
    .filter((dir) => canonical(dir) !== own && inside(dir, worktree) && fs.existsSync(dir));
  if (inner.length)
    return { paths: inner, reason: `another worktree inside it (${listed(inner)})` };
  for (const suspect of suspects) {
    const repository = repositoryIn(worktree, suspect);
    if (repository === "unreadable") return UNREADABLE;
    if (repository)
      return {
        paths: [repository.found],
        reason: `a repository of its own inside it (${repository.found})`,
      };
  }
  return null;
}

/** Settings git writes by itself for a sparse checkout; they choose what is on disk, nothing more. */
const VIEW_SETTINGS = new Set(["core.sparsecheckout", "core.sparsecheckoutcone", "index.sparse"]);

/** `key\nvalue` of each setting in a `config.worktree`; none when it does not exist, null when unreadable. */
const settingsIn = (cwd: string, gitDir: string): string[] | null => {
  const file = path.join(gitDir, "config.worktree");
  const names = namesIn(gitDir);
  if (!names) return null;
  if (!names.includes("config.worktree")) return [];
  const config = gitRun(cwd, ["config", "--file", file, "--list", "-z"]);
  return config.ok ? nulList(config.stdout) : null;
};

/** What the worktree's own git dir holds that goes with it, commits aside (`strayCommits`). */
function gitDirHold(worktree: string): Held | null {
  const dir = gitDirOf(worktree);
  const names = dir === null ? null : namesIn(dir);
  const backups = dir === null ? null : namesIn(path.join(dir, "workit"));
  const common = gitRun(worktree, ["rev-parse", "--git-common-dir"]);
  if (dir === null || !names || !backups || !common.ok) return UNREADABLE;
  const lock = ["index.lock", "HEAD.lock"].find((name) => names.includes(name));
  if (lock) return { paths: [lock], reason: `a git command runs in it or was cut short (${lock})` };
  if (backups.some((name) => BACKUP_DIR.test(name)))
    return {
      paths: backups,
      reason:
        "changes a killed `workit git commit` set aside (`workit gc --unstaged` lists them, `--apply` puts them back)",
    };
  const own = settingsIn(worktree, dir);
  // `git worktree add` copies the main checkout's settings into a new worktree.
  const shared = settingsIn(worktree, path.resolve(worktree, common.stdout.trim()));
  if (!own || !shared) return UNREADABLE;
  const settings = own
    .filter((entry) => !shared.includes(entry))
    .map((entry) => entry.split("\n")[0])
    .filter((key) => !VIEW_SETTINGS.has(key));
  return settings.length
    ? { paths: settings, reason: `git settings of its own (${listed(settings)})` }
    : null;
}

/** Every commit the reflogs under `<gitDir>/logs` name; null when one cannot be read. */
function reflogCommits(worktree: string, gitDir: string): Set<string> | null {
  const out = new Set<string>();
  const pending = [path.join(gitDir, "logs")];
  const names = namesIn(gitDir);
  if (!names) return null;
  if (!names.includes("logs")) {
    // Another ref storage, or no reflog at all: git says which.
    const log = gitRun(worktree, ["reflog", "show", "--format=%H", "HEAD"]);
    return log.ok ? new Set(log.stdout.split("\n").filter(Boolean)) : null;
  }
  try {
    while (pending.length) {
      const current = pending.pop() as string;
      if (fs.lstatSync(current).isDirectory()) {
        pending.push(...fs.readdirSync(current).map((name) => path.join(current, name)));
        continue;
      }
      for (const line of fs.readFileSync(current, "utf8").split("\n").filter(Boolean)) {
        const move = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) /u.exec(line);
        if (!move) return null;
        for (const sha of [move[1], move[2]]) if (/[^0]/u.test(sha)) out.add(sha);
      }
    }
  } catch {
    return null;
  }
  return out;
}

/** Refs each worktree has for itself: they go with it. */
const OWN_REFS = ["refs/worktree", "refs/bisect", "refs/rewritten"];
/** Merge proofs asked per worktree before its commits count as stray. */
const PROOFS = 40;

/** What proves that commits landed: the trunk, its patch ids, and a commit the merge itself took. */
type Proof = { trunk: string | null; patches: TrunkPatches; merged: string | null };

/**
 * Commits that only this worktree reaches (its HEAD, its reflogs, its own
 * refs), so removing it would leave them to git's garbage collection. Left
 * out: what a shared ref (branch, remote, tag, stash) reaches, what landed
 * (`proof`), and a rebased copy of a commit that landed. Null when git cannot say.
 */
function strayCommits(worktree: string, proof: Proof): string[] | null {
  const dir = gitDirOf(worktree);
  const tips = dir === null ? null : reflogCommits(worktree, dir);
  const refs = gitRun(worktree, ["for-each-ref", "--format=%(objectname)", ...OWN_REFS]);
  if (!tips || !refs.ok) return null;
  for (const name of ["HEAD", "ORIG_HEAD"]) {
    const at = gitRun(worktree, ["rev-parse", "--verify", "--quiet", name]);
    if (at.ok) tips.add(at.stdout.trim());
  }
  for (const sha of refs.stdout.split("\n").filter(Boolean)) tips.add(sha);
  const landed = proof.merged ? [proof.merged] : [];
  const left = (): string[] | null =>
    gitBytes(
      worktree,
      [
        "rev-list",
        "--topo-order",
        "--ignore-missing",
        "--stdin",
        "--not",
        ...OWN_REFS.map((ref) => `--exclude=${ref}/*`),
        "--glob=refs/*",
      ],
      [...tips, ...landed.map((sha) => `^${sha}`), ""].join("\n"),
    )
      ?.split("\n")
      .filter(Boolean) ?? null;
  let stray = left();
  const tried = new Set<string>();
  while (stray?.length && proof.trunk && tried.size < PROOFS) {
    const next = stray.find((sha) => tips.has(sha) && !tried.has(sha));
    if (!next) break;
    tried.add(next);
    if (!mergeProof(worktree, next, proof.trunk, proof.patches)) continue;
    landed.push(next);
    stray = left();
  }
  if (!stray?.length || !proof.trunk) return stray;
  // A rebase leaves the old commits in the reflog: the same patches landed under other names.
  const known = new Set([...proof.patches.values()].flatMap((ids) => [...ids]));
  if (landed.length)
    for (const id of (
      commitPatches(worktree, ["--stdin"], [...landed, `^${proof.trunk}`, ""].join("\n")) ??
      new Map<string, string | null>()
    ).values())
      if (id) known.add(id);
  const own = commitPatches(worktree, ["--no-walk", "--stdin"], [...stray, ""].join("\n"));
  return stray.filter((sha) => !settled(own?.get(sha), known));
}

/**
 * Why the worktree must stay: uncommitted or hidden edits, valuable ignored
 * files, a repository inside it, or git state and commits that only it holds.
 * Else the untracked leftovers (isLeftover) to delete before it goes (`git
 * worktree remove` refuses untracked files; ignored ones go with it).
 */
function keepReason(
  worktree: string,
  regenerable: readonly string[],
  proof: Proof,
): { held: Held } | { held: null; leftovers: string[] } {
  const all = statusOf(worktree, ["--ignore-submodules=none", "--ignored=matching"]);
  const index = indexEntries(worktree);
  if (all === null || index === null) return { held: UNREADABLE };
  const entries = all.filter(
    (entry) => entry.code !== "!!" && !entry.file.startsWith(`${SCRATCH_DIR}/`),
  );
  const leftovers = entries
    .filter((entry) => entry.code === "??" && isLeftover(worktree, entry.file))
    .map((entry) => entry.file);
  const dirty = entries.map((entry) => entry.file).filter((file) => !leftovers.includes(file));
  if (dirty.length > 0)
    return {
      held: {
        paths: dirty,
        reason: `${count(dirty.length, "uncommitted change")} (${listed(dirty)})`,
      },
    };
  const hidden = hiddenEdits(worktree, index);
  if (hidden.length > 0)
    return {
      held: {
        paths: hidden,
        reason: `${count(hidden.length, "edit")} git status does not show (${listed(hidden)}): flagged assume-unchanged or skip-worktree`,
      },
    };
  const ignored = all.filter((entry) => entry.code === "!!").map((entry) => entry.file);
  // `matching` names the path a rule matched, never an unignored parent that holds nothing else.
  const valuable = ignored.filter(
    (file) => !regenerablePath(file, regenerable) && !isWorkitMarkerPath(worktree, file),
  );
  if (valuable.length > 0)
    return { held: { paths: valuable, reason: `${IGNORED_REASON} (${listed(valuable)})` } };
  if (holdsKeep(path.join(worktree, SCRATCH_DIR)))
    return {
      held: { paths: [SCRATCH_DIR], reason: `a ${KEEP_FILE} file in ${SCRATCH_DIR}` },
    };
  const submodules = index.filter((entry) => entry.mode === "160000").map((entry) => entry.file);
  const nested = nestedHold(worktree, [...ignored, SCRATCH_DIR, ...submodules]);
  if (nested) return { held: nested };
  const kept = gitDirHold(worktree);
  if (kept) return { held: kept };
  const stray = strayCommits(worktree, proof);
  if (stray === null) return { held: UNREADABLE };
  if (stray.length > 0)
    return {
      held: {
        paths: stray,
        reason: `${count(stray.length, "commit")} no branch, remote, tag or stash holds (${listed(stray.map((sha) => sha.slice(0, 12)))})`,
      },
    };
  return { held: null, leftovers };
}

/**
 * Delete the untracked leftovers keepReason found, each checked again. Null
 * when one changed; else a function that puts them back, for when git then
 * does not remove the worktree.
 */
const dropLeftovers = (worktree: string, files: readonly string[]): (() => void) | null => {
  const undo: (() => void)[] = [];
  const restore = () => {
    for (const step of undo.splice(0))
      try {
        step();
      } catch {
        // Still there, or its directory is gone.
      }
  };
  for (const file of files) {
    const target = path.join(worktree, file);
    try {
      if (!isLeftover(worktree, file)) throw new Error(`${file} changed`);
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) {
        const link = fs.readlinkSync(target);
        undo.push(() => fs.symlinkSync(link, target, "junction"));
      } else {
        const body = fs.readFileSync(target);
        undo.push(() => fs.writeFileSync(target, body, { mode: stat.mode, flag: "wx" }));
      }
      fs.rmSync(target);
    } catch {
      restore();
      return null;
    }
  }
  return restore;
};

/** `git worktree remove` (never forced) after its leftovers; why it stayed, or null once it is gone. */
const removeWorktree = (
  cwd: string,
  worktree: string,
  leftovers: readonly string[],
): string | null => {
  const restore = dropLeftovers(worktree, leftovers);
  if (!restore) return "it changed meanwhile";
  const removed = gitRun(cwd, [...FULL_READ, "worktree", "remove", worktree], SLOW);
  if (removed.ok) return null;
  restore();
  return firstLine(removed.stderr) || "git worktree remove failed";
};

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
 * Why `worktree` is in use right now, or null: a live heavy-lease holder's
 * cwd is inside it, or a session outside `options.session`'s family was
 * active there within the TTL (activeSession; a running host pid alone does
 * not count).
 */
export function liveHold(
  worktree: string,
  options: { env?: NodeJS.ProcessEnv; session?: string | null; now?: number } = {},
): string | null {
  const env = options.env ?? process.env;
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
    options.session ?? null,
    stateDir(env),
    options.now === undefined ? {} : { now: new Date(options.now) },
  );
  return active
    ? `another live session works in it (${active.session}${active.pid ? `, pid ${active.pid}` : ""})`
    : null;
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
  const file = landedFile(worktree);
  try {
    const value = file ? (JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Landed>) : null;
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

/**
 * What only the moment of removal can tell, read last: the worktree is still
 * on `branch` (null: detached) at `head`, nothing is under way in it, it
 * holds no work (keepReason), and no process or session is in it. The reason
 * it stays, or the leftovers to delete first.
 */
function removalCheck(
  worktree: string,
  at: Omit<Landed, "merged">,
  regenerable: readonly string[],
  proof: Proof,
  use: { env: NodeJS.ProcessEnv; session: string | null },
): { reason: string } | { reason: null; leftovers: string[] } {
  const head = gitRun(worktree, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const branch = gitRun(worktree, ["symbolic-ref", "--quiet", "HEAD"]);
  if (!head.ok) return { reason: "unreadable state" };
  if (head.stdout.trim() !== at.head || (branch.ok ? branch.stdout.trim() : null) !== at.branch)
    return { reason: "it moved during cleanup" };
  const state = keepReason(worktree, regenerable, proof);
  if (state.held) return { reason: state.held.reason };
  const reason =
    operationInProgress(worktree) ??
    processHold(worktree) ??
    liveHold(worktree, { env: use.env, session: use.session });
  return reason ? { reason } : { reason: null, leftovers: state.leftovers };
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

/** Remove a gone worktree's worker scratch dirs; one that holds a KEEP file or a process stays, with a note. */
const dropScratches = (
  dirs: readonly string[],
  env: NodeJS.ProcessEnv,
  notes: string[],
): string[] =>
  dirs.filter((dir) => {
    // A symlink in its place is never followed (removeWorkerScratch refuses it).
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && holdsKeep(dir)) {
      notes.push(`kept worker scratch ${dir}: it holds a ${KEEP_FILE} file`);
      return false;
    }
    const busy = fs.existsSync(dir) ? processHold(dir) : null;
    if (busy) {
      notes.push(`kept worker scratch ${dir}: ${busy}`);
      return false;
    }
    return removeWorkerScratch(dir, env);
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
 * textconv or colour, and submodule changes included.
 */
const PATCH = [
  "-p",
  "--binary",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--submodule=short",
  "--ignore-submodules=none",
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
function commitPatches(cwd: string, args: string[], input = ""): Map<string, string | null> | null {
  const log = gitBytes(
    cwd,
    [
      "-c",
      "log.showRoot=true",
      "log",
      ...PATCH,
      "--diff-merges=remerge",
      "--no-show-signature",
      "--format=commit %H",
      ...args,
    ],
    input,
  );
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

export type MergeCleanup = {
  /** The local branch was deleted. */
  branchDeleted: boolean;
  /** The clean Workit worktree that was on the branch, removed. */
  worktreeRemoved: string | null;
  /** Its out-of-tree worker scratch dirs, removed with it. */
  scratchRemoved: string[];
  /** A worktree or checkout kept for uncommitted changes, with the paths. */
  dirty: { path: string; paths: string[] } | null;
  /** The registered processes stopped before their worktree went or their checkout switched. */
  procsStopped: Array<{ id: string; cmd: string }>;
  /** The checkout this ran in, moved off the merged branch: onto the trunk, or detached at the remote trunk. */
  switched: { path: string; to: string; head: string } | null;
  /** Worktrees earlier merges marked landed, removed now that nothing uses them. */
  landedRemoved: string[];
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
  const ledger = readLedger(cwd);
  return ledger.ok
    ? ledger.value.rows.flatMap((row) => keepsIn(row, cwd)).filter((keep) => keep !== null)
    : [];
}

/** keepDecisions for a removal: a ledger, row or keep that cannot be read may keep anything, so it is an error. */
const readKeeps = (cwd: string): { keeps: KeepDecision[]; error: string | null } => {
  const ledger = readLedger(cwd);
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
  if (!mergeProof(cwd, tip, remoteRef))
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
  out.scratchRemoved.push(...sweep.removedScratch);
  for (const entry of sweep.kept)
    out.notes.push(
      `worktree ${entry.path} has landed: ${entry.reason}; ${entry.reason === MOVED ? "it is yours again and no merge removes it" : NEXT_SWEEP}`,
    );
  out.notes.push(...sweep.notes);
  if (sweep.recorded && (!out.recorded || "error" in sweep.recorded)) out.recorded = sweep.recorded;
}

/**
 * cleanMergedBranch for the branch that just merged, then sweepLanded.
 * Workspace `cleanup: keep` turns both off.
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
  if (main && !keep) sweepLanded(main, out.switched?.path ?? null, held, options, env, out);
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
        branches: out.branchDeleted ? [branch] : [],
        procs: out.procsStopped.map((proc) => proc.id),
        ...(out.switched ? { switched: out.switched } : {}),
      });
      out.recorded = row.ok ? { id: String(row.value.id) } : { error: row.error };
    }
    return out;
  };
  const regenerable = repoRegenerable(cwd);
  const trunk = trunkRef(cwd, defaultTrunk(cwd));
  const proof: Proof = { trunk, patches: new Map(), merged: head };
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
    if (hostOwned(entry.path)) {
      out.notes.push(`local ${branch} is checked out in ${entry.path}, ${HOST_OWNED}; kept both`);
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
    const state = keepReason(entry.path, regenerable, proof);
    if (state.held) {
      out.dirty = { path: entry.path, paths: state.held.paths.slice(0, DIRTY_SHOWN) };
      out.notes.push(
        `worktree ${entry.path} has ${state.held.reason}; kept it and local ${branch}. Commit, move or discard them, then \`${RELEASE_COMMAND}\``,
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
    const late = removalCheck(entry.path, { branch: ref, head }, regenerable, proof, {
      env,
      session: options.actor.session,
    });
    if (late.reason !== null) {
      out.notes.push(`worktree ${entry.path}: ${late.reason}; kept it and local ${branch}`);
      return done();
    }
    const scratches = workerScratchesOf(cwd, entry.path, env);
    const failed = removeWorktree(cwd, entry.path, late.leftovers);
    if (failed) {
      out.notes.push(`could not remove worktree ${entry.path} (${failed}); kept local ${branch}`);
      return done();
    }
    out.worktreeRemoved = entry.path;
    out.scratchRemoved = dropScratches(scratches, env, out.notes);
    tidyParent(entry.path, place, env);
  }
  const left = nativeWorktrees(cwd);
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
  else if (!left.some((entry) => entry.branch === ref)) {
    // Compare-and-delete: a commit that lands after the last check keeps the branch.
    const deleted = gitRun(cwd, ["update-ref", "-d", ref, head]);
    if (deleted.ok) {
      out.branchDeleted = true;
      gitRun(cwd, ["config", "--remove-section", `branch.${branch}`]);
    } else
      out.notes.push(
        `could not delete local ${branch} at ${head.slice(0, 12)}: ${firstLine(deleted.stderr)}; kept it`,
      );
  }
  return done();
}

/** What a merge cleanup did and kept, one line each, for `pr merge` and `verify-delivery merge`. */
export function cleanupLines(cleanup: MergeCleanup, branch: string | null): string[] {
  return [
    ...cleanup.procsStopped.map((proc) => `stopped process ${proc.id} (${proc.cmd})`),
    ...(cleanup.worktreeRemoved ? [`removed worktree ${cleanup.worktreeRemoved}`] : []),
    ...(cleanup.switched
      ? [
          `switched ${cleanup.switched.path} to ${cleanup.switched.to} at ${cleanup.switched.head.slice(0, 12)}`,
        ]
      : []),
    ...(cleanup.branchDeleted ? [`deleted local ${branch}`] : []),
    ...cleanup.landedRemoved.map((dir) => `removed worktree ${dir} (landed earlier)`),
    ...cleanup.notes,
    ...(cleanup.recorded && "error" in cleanup.recorded
      ? [`ledger: cleanup not recorded (${cleanup.recorded.error})`]
      : []),
  ];
}

/** A worktree with no commits of its own is left alone this long after its last use. */
const FRESH_MS = 24 * 60 * 60 * 1000;

/** A commit was made on `branch` (its reflog has more than the creation entry). */
const committedOn = (cwd: string, branch: string): boolean => {
  const log = gitRun(cwd, ["reflog", "show", "--format=%gs", `refs/heads/${branch}`, "--"]);
  return (
    log.ok &&
    log.stdout.split("\n").some((line) => /^(commit|merge|cherry-pick|rebase)/u.test(line))
  );
};

/**
 * When the worktree last moved: its admin dir's HEAD (written on checkout and
 * commit; `git status` may rewrite the index, so that is not used). 0 when unknown.
 */
const lastUsedMs = (worktree: string): number => {
  const dir = gitRun(worktree, ["rev-parse", "--absolute-git-dir"]);
  if (!dir.ok) return 0;
  try {
    return fs.statSync(path.join(dir.stdout.trim(), "HEAD")).mtimeMs;
  } catch {
    return 0;
  }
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
  /** --apply only: what went. */
  removed: string[];
  deletedBranches: string[];
  removedDirs: string[];
  /** Empty legacy `<repo>-wt` dirs beside the project: removed with --apply, listed without. */
  emptyLegacyDirs: string[];
  /** --apply only: the removed worktrees' out-of-tree worker scratch dirs that went with them. */
  removedScratch: string[];
  notes: string[];
  recorded: { id: string } | { error: string } | null;
};

const shortBranch = (ref: string | null): string | null =>
  ref?.startsWith("refs/heads/") ? ref.slice(11) : ref;

/** Local branches whose upstream is configured but gone: name → tip. */
function goneUpstreams(cwd: string): Map<string, string> {
  const out = new Map<string, string>();
  const refs = gitRun(cwd, [
    "for-each-ref",
    "--format=%(refname:short)%09%(objectname)%09%(upstream:track)",
    "refs/heads",
  ]);
  if (!refs.ok) return out;
  for (const line of refs.stdout.split("\n")) {
    const [name, sha, track] = line.split("\t");
    if (name && sha && track === "[gone]") out.set(name, sha);
  }
  return out;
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
    landed?: { only: ReadonlySet<string>; trigger: string };
  },
): WorktreeSweep {
  const env = options.env ?? process.env;
  const { landed } = options;
  const trunkName = defaultTrunk(cwd);
  const trunk = trunkRef(cwd, trunkName);
  const out: WorktreeSweep = {
    apply: options.apply,
    trunk,
    removable: [],
    goneBranches: [],
    kept: [],
    removed: [],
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
  const patches: TrunkPatches = new Map();
  /** The branch tip each marked worktree merged. */
  const merged = new Map<string, string>();
  const proven = (tip: string | null): MergeProof | null =>
    tip && trunk ? mergeProof(cwd, tip, trunk, patches) : null;
  const trees = nativeWorktrees(cwd);
  const gone = goneUpstreams(cwd);
  const regenerable = repoRegenerable(cwd);
  const { keeps, error: unreadable } = readKeeps(cwd);
  for (const [index, entry] of trees.entries()) {
    if (index === 0) continue;
    const branch = shortBranch(entry.branch);
    const keep = (reason: string) => out.kept.push({ path: entry.path, branch, reason });
    if (landed && !landed.only.has(entry.path)) continue;
    if (entry.prunable) {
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
      keep("locked");
      continue;
    }
    if (hostOwned(entry.path)) {
      keep(HOST_OWNED);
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
    const mark = landedState(entry.path);
    if (landed) {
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
    const landing = proven(entry.head);
    if (!landing) {
      keep(
        `not merged into ${trunk ?? trunkName}${branch && gone.has(branch) ? " (its remote branch is gone)" : ""}`,
      );
      continue;
    }
    const live =
      liveHold(entry.path, { env, session: options.actor.session }) ?? processHold(entry.path);
    if (live) {
      keep(live);
      continue;
    }
    const procs = registeredHold(entry.path, env, options.actor.session);
    if (procs) {
      keep(procs);
      continue;
    }
    const state = keepReason(entry.path, regenerable, {
      trunk,
      patches,
      merged: mark?.merged ?? null,
    });
    if (state.held) {
      keep(state.held.reason);
      continue;
    }
    // A worktree with no landed work of its own (a branch never committed to)
    // may be a live worker's fresh slice. A detached Workit worktree on a
    // trunk commit is a finished checkout (detached once its branch merged):
    // the live guard above protects one in use.
    const detachedOnTrunk =
      !branch && landing === "merged" && (place === "managed" || isFanoutWorktree(entry.path));
    const finished =
      landed ||
      detachedOnTrunk ||
      (branch && (gone.has(branch) || committedOn(cwd, branch))) ||
      false;
    if (!finished && Date.now() - lastUsedMs(entry.path) < FRESH_MS) {
      keep("no commits of its own and used in the last 24 hours");
      continue;
    }
    if (mark?.merged) merged.set(entry.path, mark.merged);
    out.removable.push({
      ...pick(entry, branch),
      place,
      reason: landing,
      bytes: landed ? 0 : directoryBytes(entry.path),
    });
  }
  const sweptBranches = new Set(out.removable.map((entry) => entry.branch).filter(Boolean));
  const checkedOut = new Set(trees.map((entry) => shortBranch(entry.branch)));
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
    if (unreadable || kept) {
      out.kept.push({
        path: "",
        branch: name,
        reason: unreadable ?? `decision ${kept?.decision} keeps it`,
      });
      continue;
    }
    const proof = proven(tip);
    if (proof) out.goneBranches.push({ name, reason: proof });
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

  let stale = false;
  const scratches = new Map(
    out.removable.map((candidate) => [candidate.path, workerScratchesOf(cwd, candidate.path, env)]),
  );
  const dropScratch = (worktree: string) =>
    out.removedScratch.push(...dropScratches(scratches.get(worktree) ?? [], env, out.notes));
  for (const candidate of out.removable) {
    if (candidate.reason === "stale") {
      stale = true;
      continue;
    }
    const at = {
      branch: candidate.branch ? `refs/heads/${candidate.branch}` : null,
      head: candidate.head ?? "",
    };
    const late = removalCheck(
      candidate.path,
      at,
      regenerable,
      { trunk, patches, merged: merged.get(candidate.path) ?? null },
      { env, session: options.actor.session },
    );
    if (late.reason !== null) {
      out.kept.push({ path: candidate.path, branch: candidate.branch, reason: late.reason });
      continue;
    }
    const failed = removeWorktree(cwd, candidate.path, late.leftovers);
    if (failed) {
      out.notes.push(`could not remove ${candidate.path}: ${failed}`);
      continue;
    }
    out.removed.push(candidate.path);
    dropScratch(candidate.path);
    const parent = tidyParent(candidate.path, candidate.place, env);
    if (parent) out.removedDirs.push(parent);
    if (
      candidate.branch &&
      !isLongLived(candidate.branch) &&
      !listWorktrees(cwd).some((entry) => entry.branch === `refs/heads/${candidate.branch}`)
    )
      deleteBranch(cwd, candidate.branch, at.head, out);
  }
  if (stale) {
    const pruned = gitRun(cwd, ["worktree", "prune"], SLOW);
    if (pruned.ok)
      for (const candidate of out.removable.filter((c) => c.reason === "stale")) {
        out.removed.push(candidate.path);
        dropScratch(candidate.path);
      }
    else out.notes.push(`git worktree prune failed: ${firstLine(pruned.stderr)}`);
  }
  for (const entry of out.goneBranches)
    deleteBranch(cwd, entry.name, gone.get(entry.name) ?? "", out);
  for (const dir of out.emptyLegacyDirs) if (removeIfEmpty(dir)) out.removedDirs.push(dir);
  if (out.removed.length || out.deletedBranches.length || out.removedDirs.length) {
    const row = appendObserved(cwd, {
      type: "cleanup.removed",
      actor: options.actor,
      trigger: landed?.trigger ?? "gc --worktrees",
      worktrees: out.removed,
      branches: out.deletedBranches,
      dirs: out.removedDirs,
      ...(out.removedScratch.length ? { scratch: out.removedScratch } : {}),
    });
    out.recorded = row.ok ? { id: String(row.value.id) } : { error: row.error };
  }
  return out;
}

const pick = (entry: WorktreeEntry, branch: string | null) => ({
  path: entry.path,
  branch,
  head: entry.head,
});

const deleteBranch = (cwd: string, branch: string, tip: string, out: WorktreeSweep): void => {
  if (branch.startsWith("-")) return;
  const now = gitRun(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (now.stdout.trim() !== tip) {
    out.notes.push(`${branch} moved meanwhile; kept it`);
    return;
  }
  const deleted = gitRun(cwd, ["branch", "-D", "--", branch]);
  if (deleted.ok) out.deletedBranches.push(branch);
  else out.notes.push(`could not delete local ${branch}: ${firstLine(deleted.stderr)}`);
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
  } catch {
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

/** When `branch` last moved (its newest reflog entry, else its tip's commit time), in ms. */
const branchMovedMs = (cwd: string, branch: string): number => {
  const reflog = gitRun(cwd, [
    "log",
    "-g",
    "-n",
    "1",
    "--date=unix",
    "--format=%gd",
    `refs/heads/${branch}`,
    "--",
  ]);
  const stamp = reflog.ok ? /@\{(\d+)\}/u.exec(reflog.stdout)?.[1] : undefined;
  if (stamp) return Number(stamp) * 1000;
  const commit = gitRun(cwd, ["log", "-n", "1", "--format=%ct", `refs/heads/${branch}`, "--"]);
  return commit.ok ? Number(commit.stdout.trim()) * 1000 || 0 : 0;
};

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
 * that moved in the last 24 hours. Deletions are recorded in one ledger row.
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
  const checkedOut = new Map<string, string>();
  for (const entry of listWorktrees(cwd)) {
    const name = shortBranch(entry.branch);
    if (name) checkedOut.set(name, entry.path);
  }
  const isLongLived = longLived(cwd, trunkName);
  const now = options.now ?? Date.now();
  const patches: TrunkPatches = new Map();
  const candidates: { name: string; tip: string; unlanded: number | null; noneOwn: boolean }[] = [];
  for (const line of refs.stdout.split("\n")) {
    const [name, tip] = line.split("\t");
    if (!name || !tip || name === trunkName || name.startsWith("-")) continue;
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
    if (kept) {
      keep(`decision ${kept.decision} keeps it`);
      continue;
    }
    const unlanded = unlandedCommits(cwd, trunk, tip, patches);
    const own = gitRun(cwd, ["rev-list", "--count", `${trunk}..${tip}`]);
    const noOwn = own.ok && own.stdout.trim() === "0" && !committedOn(cwd, name);
    if (noOwn && now - branchMovedMs(cwd, name) < FRESH_MS) {
      keep("no commits of its own and created or moved in the last 24 hours (fresh)");
      continue;
    }
    candidates.push({ name, tip, unlanded, noneOwn: own.ok && own.stdout.trim() === "0" });
  }
  const answer =
    options.forge && candidates.length
      ? options.forge.listPrs(candidates.map((entry) => entry.name))
      : null;
  for (const { name, tip, unlanded, noneOwn } of candidates) {
    const keep = (reason: string) => out.kept.push({ name, reason });
    const pr = answer ? prProof(answer, name, tip, trunkName, isLongLived) : null;
    if (pr && "keep" in pr) {
      keep(pr.keep);
      continue;
    }
    let reason: string | null = pr?.proof ?? null;
    if (!reason && unlanded === 0)
      reason = noneOwn ? `no commits off ${trunk}` : `every commit is on ${trunk} by patch id`;
    if (!reason) reason = mergeProof(cwd, tip, trunk, patches);
    if (!reason) {
      keep(
        unlanded === null
          ? `cannot tell whether its commits are on ${trunk}`
          : `${unlanded} commit${unlanded === 1 ? "" : "s"} not on ${trunk} by patch id`,
      );
      continue;
    }
    out.deletable.push({ name, tip, reason });
  }
  if (!options.apply) return out;
  for (const entry of out.deletable) {
    const current = gitRun(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${entry.name}`]);
    if (!current.ok || current.stdout.trim() !== entry.tip) {
      out.notes.push(`${entry.name} moved meanwhile; kept it`);
      continue;
    }
    const deleted = gitRun(cwd, ["branch", "-D", "--", entry.name]);
    if (deleted.ok) out.deleted.push(entry.name);
    else out.notes.push(`could not delete local ${entry.name}: ${firstLine(deleted.stderr)}`);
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
  return out;
}
