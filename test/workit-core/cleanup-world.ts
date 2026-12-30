// A repository with a bare origin and managed slices, for the cleanup tests:
// a slice is a worktree on feature/<name> whose change the remote squash-merged.
import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cleanupAfterMerge,
  cwdProbe,
  managedWorktreeRoot,
  sweepWorktrees,
  type ProcessCwd,
} from "@/packages/workit-core/src/core/cleanup";
import { removeDir } from "@/test/shared/helpers/remove-dir";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

const roots: string[] = [];
const probe = { ...cwdProbe };
/** The processes the fake table shows. */
export const processes: { table: ProcessCwd[] } = { table: [] };
/** Run it in afterEach. */
export const reset = () => {
  Object.assign(cwdProbe, probe);
  processes.table = [];
  for (const root of roots.splice(0)) removeDir(root);
};

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: spawnHeavyTimeout(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export const actor = { host: "cli", session: "lead-1:worker", agentId: null };

export const put = (dir: string, file: string, text: string | Buffer = "x\n") => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};

export const commit = (cwd: string, file: string, text: string | Buffer = `${file}\n`) => {
  put(cwd, file, text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `change ${file}`);
  return git(cwd, "rev-parse", "HEAD");
};

const identity = (repo: string) => {
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "core.autocrlf", "false");
};

/** <root>/proj on main with a bare origin; managed slices under <root>/state. `root` is used as spelled. */
export const setup = (
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-hidden-"))),
) => {
  roots.push(root);
  cwdProbe.list = () => processes.table;
  const main = path.join(root, "proj");
  const bare = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "init", "-q", "-b", "main", main);
  identity(main);
  writeFileSync(
    path.join(main, ".gitignore"),
    "node_modules/\ndist/\ncoverage/\n.env\n.workit-scratch/\n",
  );
  commit(main, "a.txt");
  git(main, "remote", "add", "origin", bare);
  git(main, "push", "-q", "origin", "main");
  const state = path.join(root, "state");
  return { root, main, bare, state, env: { ...process.env, WORKIT_STATE_DIR: state } };
};
export type World = ReturnType<typeof setup>;

/** A clone of the remote, where the forge and other people commit. */
export const forgeClone = (world: World) => {
  const clone = path.join(world.root, "forge");
  if (!existsSync(clone)) {
    git(world.root, "clone", "-q", "-c", "core.autocrlf=false", world.bare, clone);
    identity(clone);
  }
  git(clone, "pull", "-q", "--ff-only");
  return clone;
};

export const added = (world: World, name: string) => {
  const dir = path.join(managedWorktreeRoot(world.env), "proj", name);
  mkdirSync(path.dirname(dir), { recursive: true });
  git(world.main, "worktree", "add", "-q", "-b", `feature/${name}`, dir, "main");
  return dir;
};

/** The forge's squash merge of the slice's branch as it is now. */
export const land = (world: World, dir: string, name: string) => {
  const clone = forgeClone(world);
  git(clone, "fetch", "-q", world.main, `feature/${name}`);
  git(clone, "merge", "-q", "--squash", "FETCH_HEAD");
  git(clone, "commit", "-q", "-m", `feat: ${name}`);
  git(clone, "push", "-q", "origin", "main");
  return { dir, head: git(dir, "rev-parse", "HEAD"), branch: `feature/${name}` };
};
export type Slice = ReturnType<typeof land>;

export const slice = (world: World, name: string) => {
  const dir = added(world, name);
  commit(dir, `${name}.txt`);
  return land(world, dir, name);
};

export const merged = (world: World, item: Slice, cwd = item.dir) =>
  cleanupAfterMerge(cwd, item.branch, item.head, { actor, trigger: "pr merge", env: world.env });

export const sweep = (world: World, apply = true) =>
  sweepWorktrees(world.main, { apply, actor, env: world.env });

export const branches = (world: World) =>
  git(world.main, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");

/** A slice merged from inside while a shell was in it, so it is marked and waits for a sweep. */
export const landed = async (world: World, name = "x") => {
  const item = slice(world, name);
  processes.table = [{ pid: 4242, name: "zsh", cwd: item.dir }];
  await merged(world, item);
  processes.table = [];
  expect(existsSync(item.dir)).toBe(true);
  return item;
};

export const gitDir = (dir: string) => git(dir, "rev-parse", "--absolute-git-dir");
