// Stops or kills a real process at one step of a cleanup, a purge or a restore,
// for the cleanup-claim tests: the scripts, the git hook and what must hold after.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  managedWorktreeRoot,
  restoreTrash,
  sweepBranches,
  trashEntries,
} from "@/packages/workit-core/src/core/cleanup";
import {
  actor,
  git,
  gitDir,
  put,
  setup,
  slice,
  sweep,
  type Slice,
  type World,
} from "./cleanup-world";

export const SOURCE = path.resolve(
  import.meta.dir,
  "../../packages/workit-core/src/core/cleanup.ts",
);
const STACK = path.resolve(import.meta.dir, "../../packages/workit-core/src/stack.ts");
export const GIT_RUN = path.resolve(import.meta.dir, "../../packages/workit-core/src/git/run.ts");
export const trash = (world: World) =>
  path.join(managedWorktreeRoot(world.env), "proj", ".trash", "x");

let hookSeq = 0;

/** A stack whose one branch merged, as `stack restack` prunes it. */
const stackOf = (item: Slice) =>
  JSON.stringify({
    name: "s",
    trunk: "main",
    branches: [{ branch: "feature/x", parent: "main", pr: null, lastHead: item.head, merged: {} }],
  });

/** A script that runs `ops` in a process of its own, a line of output each; `prelude` runs first. */
export const job = (
  world: World,
  item: Slice,
  ops: string | string[],
  prelude = "",
  name = [ops].flat().join("-"),
) => {
  const list = [ops].flat();
  const file = path.join(world.root, `${name}.ts`);
  const main = JSON.stringify(world.main);
  const runs: Record<string, string> = {
    sweep: `core.sweepWorktrees(${main}, { apply: true, actor })`,
    merge: `await core.cleanupAfterMerge(${main}, "feature/x", ${JSON.stringify(item.head)}, { actor, trigger: "pr merge" })`,
    restore: `core.restoreTrash(${main}, "x")`,
    purge: `core.purgeTrash(${main}, -1)`,
    "sweep-branch": `core.sweepBranches(${main}, { apply: true, actor, forge: null })`,
    "restore-branch": `core.restoreTrash(${main}, "feature/x")`,
    stack: `stack.pruneMergedBranches(${main}, null, ${stackOf(item)}, { dryRun: false, actor })`,
  };
  writeFileSync(
    file,
    `import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import * as core from ${JSON.stringify(SOURCE)};
import { gitSeam } from ${JSON.stringify(GIT_RUN)};
${list.includes("stack") ? `import * as stack from ${JSON.stringify(STACK)};` : ""}
const actor = ${JSON.stringify(actor)};
${prelude}
${list.map((op) => `console.log(JSON.stringify(${runs[op]}));`).join("\n")}
`,
  );
  return file;
};

export const start = (world: World, file: string, env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [file], {
    cwd: world.root,
    env: { ...world.env, PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });

/** Windows reports a kill as a non-zero exit code rather than a POSIX signal. */
export const expectKilled = (run: ReturnType<typeof start>) => {
  if (process.platform === "win32") expect(run.status).not.toBe(0);
  else expect(run.signal).toBe("SIGKILL");
};

/**
 * Intercept the first `git` call inside a child script whose args contain
 * `match`, running JS `body` before or after it (cross-platform via `gitSeam`).
 */
export const gitHook = (world: World, match: string, when: "before" | "after", body: string) => {
  const hit = path.join(world.root, `hit-${++hookSeq}`);
  const prelude = `{
  const realSpawn = gitSeam.spawn;
  let fired = false;
  gitSeam.spawn = (command, args, options) => {
    const matched = !fired && command === "git" && args.join(" ").includes(${JSON.stringify(match)});
    if (!matched) return realSpawn(command, args, options);
    fired = true;
    try {
      fs.writeFileSync(${JSON.stringify(hit)}, "");
      ${when === "before" ? body : ""}
      const res = realSpawn(command, args, options);
      ${when === "after" ? body : ""}
      return res;
    } finally {
      gitSeam.spawn = realSpawn;
    }
  };
}`;
  return { prelude, hit };
};

/** JS snippet for `gitHook`: run another Bun script synchronously, optionally capturing stdout+stderr to `log`. */
export const runScript = (script: string, log?: string) =>
  log
    ? `{ const r = spawnSync(process.execPath, [${JSON.stringify(script)}], { encoding: "utf8", timeout: 60_000 }); fs.writeFileSync(${JSON.stringify(log)}, (r.stdout ?? "") + (r.stderr ?? "")); }`
    : `spawnSync(process.execPath, [${JSON.stringify(script)}], { stdio: "ignore", timeout: 60_000 });`;

export const KILL_SELF = `process.kill(process.pid, "SIGKILL");`;

/** Whatever happened before: the worktree is back, or a restore brings it back, whole and on its branch. */
export const comesBack = (world: World, item: Slice) => {
  if (trashEntries(world.main).length)
    expect(restoreTrash(world.main, "x")).toMatchObject({ path: item.dir, branch: "feature/x" });
  expect(git(world.main, "rev-parse", "feature/x")).toBe(item.head);
  expect(git(item.dir, "status", "--porcelain", "--branch")).toBe("## feature/x");
  expect(readFileSync(path.join(item.dir, "x.txt"), "utf8")).toBe("x.txt\n");
  expect(git(world.main, "worktree", "list", "--porcelain")).not.toContain("locked");
  expect(readdirSync(gitDir(item.dir)).filter((name) => /claim|draft/u.test(name))).toEqual([]);
};

/** Stops a purge after the first file it deletes, and there runs \`then\`. */
export const midway = (then: string) => `
const rm = fs.rmSync;
fs.rmSync = (dir, options) => {
  if (String(dir).endsWith("x") && options?.recursive && fs.existsSync(dir + "/x.txt")) {
    rm(dir + "/x.txt");
    ${then}
  }
  return rm(dir, options);
};`;

export const swept = (world: World) => {
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([item.dir]);
  return item;
};

/** A merged branch that never had a worktree, so there is no trash entry to claim. */
export const branchOnly = () => {
  const world = setup();
  const { main } = world;
  const made = (parent: string, subject: string) =>
    git(main, "commit-tree", "-p", parent, "-m", subject, tree);
  put(main, "x.txt", "x.txt\n");
  git(main, "add", "x.txt");
  const tree = git(main, "write-tree");
  git(main, "rm", "-q", "-f", "x.txt");
  const head = made("main", "change x.txt");
  git(main, "branch", "feature/x", head);
  git(main, "push", "-q", "origin", `${made("main", "feat: x")}:refs/heads/main`, "feature/x");
  return { world, item: { dir: "", head, branch: "feature/x" } satisfies Slice };
};

export const sweepBranch = (world: World) =>
  sweepBranches(world.main, { apply: true, actor, forge: null });

/** The refs that hold the slice's commit: the branch, a backup, or none. */
export const holders = (world: World, item: Slice) =>
  git(
    world.main,
    "for-each-ref",
    `--points-at=${item.head}`,
    "--format=%(refname)",
    "refs/heads",
    "refs/workit",
  )
    .split("\n")
    .filter(Boolean);

export const claimsLeft = (world: World) =>
  readdirSync(path.join(world.main, ".git")).filter((name) =>
    /^workit-(?:branch|draft)-/u.test(name),
  );

/** Where a deletion backs feature/x up today. */
export const backupRef = () =>
  `refs/workit/trash/${new Date().toISOString().slice(0, 10).replaceAll("-", "")}/feature/x`;

/** The branch as if nothing had run; before a purge or a restore, a sweep has deleted it. */
export const readyFor = (world: World, item: Slice, op: string) => {
  for (const ref of holders(world, item)) git(world.main, "update-ref", "-d", ref);
  const deleted = op === "purge" || op === "restore-branch";
  git(world.main, "update-ref", deleted ? backupRef() : "refs/heads/feature/x", item.head);
};
