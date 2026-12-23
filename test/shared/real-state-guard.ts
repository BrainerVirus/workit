// Called by the state-isolation preload before it swaps WORKIT_STATE_DIR:
// fails the run when a test left a worktree under the developer's real Workit
// state dir. bun skips the bunfig preload when `bun test` runs from another
// cwd, so a test without its own state dir resolves the real one there, and
// its `fanout worktree create` leaves `<state>/worktrees/<repo>-<hash>/<slice>`
// behind for good, pointing at a temp repo deleted after the run.
//
// guardRealHome does the same for the OS account's grants, seal and host
// settings (#859): a probe that ran `upgrade` in process wrote the real host
// settings, and a seal appeared in the real account dir.
import { afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountHome } from "@/packages/workit-core/src/core/account-home";
import {
  configDir as workitConfigDir,
  workitDir,
} from "@/packages/workit-core/src/core/workit-paths.mjs";
import { REMOVE_HOOK_MS } from "./timeouts";

/** The state dir Workit resolves without WORKIT_STATE_DIR: $XDG_STATE_HOME or ~/.local/state, /workit. */
const realStateDir = (env: NodeJS.ProcessEnv = process.env): string =>
  workitDir("state", { ...env, WORKIT_STATE_DIR: undefined });

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
};

/** Every `worktrees/<repo>/<slug>` dir under `stateDir`. */
const worktreeDirs = (stateDir: string): Set<string> =>
  new Set(list(path.join(stateDir, "worktrees")).flatMap(list));

/** The run's own temp root and the system's (for a child whose env dropped TMPDIR), links resolved too. */
const tempRoots = (): string[] =>
  [os.tmpdir(), process.env.WORKIT_TEST_SYSTEM_TEMP ?? os.tmpdir()].flatMap((root) => {
    try {
      return [root, realpathSync(root)];
    } catch {
      return [root]; // removed already
    }
  });

/** True when the worktree's `.git` file names a gitdir inside the temp dir: a test repo's. */
const fromTempRepo = (worktree: string, roots: string[]): boolean => {
  const file = path.join(worktree, ".git");
  if (!existsSync(file)) return false;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return false; // a directory: a plain clone, not a linked worktree
  }
  const gitdir = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
  return gitdir !== undefined && roots.some((root) => gitdir.startsWith(root + path.sep));
};

/**
 * Worktrees under `stateDir` that were not in `before` and belong to a temp
 * repo. Live sessions add their own worktrees there during a run; only one
 * whose repository sits in the temp dir is a test's.
 */
const leakedWorktrees = (stateDir: string, before: Set<string>): string[] => {
  const roots = tempRoots();
  return [...worktreeDirs(stateDir)]
    .filter((dir) => !before.has(dir) && fromTempRepo(dir, roots))
    .toSorted();
};

const leakMessage = (stateDir: string, leaked: string[]): string =>
  [
    `A test wrote ${leaked.length} worktree(s) into the real Workit state dir ${stateDir}:`,
    ...leaked.map((dir) => `  ${dir}`),
    "Give the spawned process (or main's io.env) the run's WORKIT_STATE_DIR (test/shared/state-isolation.ts), never an env that drops it.",
  ].join("\n");

/**
 * Snapshot the real state dir's worktrees now and fail the run in afterAll if
 * a test left a new one there. Call it before WORKIT_STATE_DIR and the XDG
 * vars change.
 */
export const guardRealState = (env: NodeJS.ProcessEnv = process.env): void => {
  const stateDir = realStateDir(env);
  const before = worktreeDirs(stateDir);
  afterAll(() => {
    const leaked = leakedWorktrees(stateDir, before);
    if (leaked.length > 0) throw new Error(leakMessage(stateDir, leaked));
  }, REMOVE_HOOK_MS);
};

const inside = (root: string, file: string): boolean => {
  const rel = path.relative(root, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/**
 * Throws unless every way a test can reach a state dir lands in this run's
 * temp dirs: the run's env gives `stateDir`, and an empty env (which falls
 * back to os.homedir()) or, off Windows, one that dropped WORKIT_STATE_DIR
 * resolves under the run's `home` (#1132). Windows keeps the runner's
 * %LOCALAPPDATA% (package caches live there), so a dropped variable still
 * reaches it there. The state-isolation preload calls this once its env is
 * set, so a regression fails every file, not a later audit.
 */
export const assertIsolatedState = (
  stateDir: string,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void => {
  const underHome = (dir: string) => inside(home, dir);
  const checks: [string, string, (dir: string) => boolean][] = [
    ["the run's env", workitDir("state", env, platform), (dir) => dir === stateDir],
    ["an empty env", workitDir("state", {}, platform), underHome],
  ];
  if (platform !== "win32")
    checks.push([
      "an env without WORKIT_STATE_DIR",
      workitDir("state", { ...env, WORKIT_STATE_DIR: undefined }, platform),
      underHome,
    ]);
  const failed = checks.filter(([, dir, ok]) => !ok(dir));
  if (failed.length === 0) return;
  throw new Error(
    [
      "Test state isolation is broken: a Workit state dir resolves outside this run's temp dirs:",
      ...failed.map(([label, dir]) => `  ${label}: ${dir}`),
      `Expected ${stateDir}, or a dir under the run's home ${home} (test/shared/state-isolation.ts).`,
    ].join("\n"),
  );
};

/**
 * The files under the account's home a test must never change: its grants
 * and seal, and the host settings setup and upgrade write (#859).
 */
const realHomeFiles = (home: string): string[] => {
  const config = workitConfigDir({ HOME: home });
  return [
    path.join(config, "workspaces.json"),
    path.join(config, "workspaces.json.seal"),
    path.join(home, ".claude", "settings.json"),
    path.join(home, ".cursor", "cli-config.json"),
    path.join(home, ".cursor", "mcp.json"),
    path.join(home, ".codex", "rules", "workit.rules"),
    path.join(home, ".config", "opencode", "opencode.json"),
    path.join(home, ".pi", "agent", "settings.json"),
  ];
};

/** A file's mtime and content hash (kept in memory only), or "missing". */
const fingerprint = (file: string): string => {
  try {
    const { mtimeMs } = statSync(file);
    return `${mtimeMs}:${createHash("sha256").update(readFileSync(file)).digest("hex")}`;
  } catch {
    return "missing";
  }
};

/** The files of `before` whose mtime or content differs now. */
const changedFiles = (before: ReadonlyMap<string, string>): string[] =>
  [...before].filter(([file, print]) => fingerprint(file) !== print).map(([file]) => file);

/**
 * Snapshot the account's grants, seal and host settings now and fail the run
 * in afterAll if a test changed one, naming it. `home` defaults to the OS
 * account record's (never $HOME); tests of the guard pass a fake one and
 * their own `register`.
 */
export const guardRealHome = (
  home: string | null = accountHome(),
  register: (check: () => void) => void = afterAll,
): void => {
  if (home === null) return;
  const before = new Map(realHomeFiles(home).map((file) => [file, fingerprint(file)]));
  register(() => {
    const changed = changedFiles(before);
    if (changed.length === 0) return;
    throw new Error(
      [
        `A test changed ${changed.length} file(s) of the real account home during this run:`,
        ...changed.map((file) => `  ${file}`),
        "Give the verb a temp HOME through io.env (or its deps) and keep the run marker (WORKIT_TEST_RUN) in a child's env; if a live host session wrote the file, rerun.",
      ].join("\n"),
    );
  });
};
