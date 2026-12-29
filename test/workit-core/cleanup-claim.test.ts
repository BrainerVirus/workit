// A cleanup, a purge and a restore of one worktree exclude each other, and what
// one of them leaves when it is killed the next one takes over. Each case stops
// a real process at one step and there runs the restore, or kills it.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  cleanupAfterMerge,
  managedWorktreeRoot,
  purgeTrash,
  restoreTrash,
  sweepBranches,
  trashEntries,
  underKeeps,
} from "@/packages/workit-core/src/core/cleanup";
import { localLockHost } from "@/packages/workit-core/src/core/store-lock";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  actor,
  added,
  commit,
  git,
  gitDir,
  land,
  merged,
  put,
  reset,
  setup,
  slice,
  sweep,
  type Slice,
  type World,
} from "./cleanup-world";

// A case here starts up to ten processes one after another: 15.6 s on a loaded runner.
setDefaultTimeout(spawnHeavyTimeout() * 3);
afterEach(reset);

const SOURCE = path.resolve(import.meta.dir, "../../packages/workit-core/src/core/cleanup.ts");
const STACK = path.resolve(import.meta.dir, "../../packages/workit-core/src/stack.ts");
const GIT_RUN = path.resolve(import.meta.dir, "../../packages/workit-core/src/git/run.ts");
const trash = (world: World) => path.join(managedWorktreeRoot(world.env), "proj", ".trash", "x");

let hookSeq = 0;

/** A stack whose one branch merged, as `stack restack` prunes it. */
const stackOf = (item: Slice) =>
  JSON.stringify({
    name: "s",
    trunk: "main",
    branches: [{ branch: "feature/x", parent: "main", pr: null, lastHead: item.head, merged: {} }],
  });

/** A script that runs `ops` in a process of its own, a line of output each; `prelude` runs first. */
const job = (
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

const start = (world: World, file: string, env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [file], {
    cwd: world.root,
    env: { ...world.env, PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });

/** Windows reports a kill as a non-zero exit code rather than a POSIX signal. */
const expectKilled = (run: ReturnType<typeof start>) => {
  if (process.platform === "win32") expect(run.status).not.toBe(0);
  else expect(run.signal).toBe("SIGKILL");
};

/**
 * Intercept the first `git` call inside a child script whose args contain
 * `match`, running JS `body` before or after it (cross-platform via `gitSeam`).
 */
const gitHook = (world: World, match: string, when: "before" | "after", body: string) => {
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
const runScript = (script: string, log?: string) =>
  log
    ? `{ const r = spawnSync(process.execPath, [${JSON.stringify(script)}], { encoding: "utf8", timeout: 60_000 }); fs.writeFileSync(${JSON.stringify(log)}, (r.stdout ?? "") + (r.stderr ?? "")); }`
    : `spawnSync(process.execPath, [${JSON.stringify(script)}], { stdio: "ignore", timeout: 60_000 });`;

const KILL_SELF = `process.kill(process.pid, "SIGKILL");`;

/** Whatever happened before: the worktree is back, or a restore brings it back, whole and on its branch. */
const comesBack = (world: World, item: Slice) => {
  if (trashEntries(world.main).length)
    expect(restoreTrash(world.main, "x")).toMatchObject({ path: item.dir, branch: "feature/x" });
  expect(git(world.main, "rev-parse", "feature/x")).toBe(item.head);
  expect(git(item.dir, "status", "--porcelain", "--branch")).toBe("## feature/x");
  expect(readFileSync(path.join(item.dir, "x.txt"), "utf8")).toBe("x.txt\n");
  expect(git(world.main, "worktree", "list", "--porcelain")).not.toContain("locked");
  expect(readdirSync(gitDir(item.dir)).filter((name) => /claim|draft/u.test(name))).toEqual([]);
};

const STEPS = [
  { op: "sweep", match: "worktree move" },
  { op: "sweep", match: "update-ref --no-deref HEAD" },
  { op: "sweep", match: "update-ref refs/workit/trash" },
  { op: "sweep", match: "update-ref --no-deref -d refs/heads" },
  { op: "merge", match: "update-ref refs/workit/trash" },
  { op: "merge", match: "update-ref --no-deref -d refs/heads" },
] as const;

for (const { op, match } of STEPS)
  for (const when of ["before", "after"] as const) {
    test(`Given a ${op} that is ${when} its \`git ${match}\`, When a restore runs right then, Then nothing is lost`, () => {
      const world = setup();
      const item = slice(world, "x");
      git(world.main, "fetch", "-q", "origin");
      const restore = job(world, item, "restore");
      const log = path.join(world.root, "restore.log");
      const { prelude, hit } = gitHook(world, match, when, runScript(restore, log));
      const run = start(world, job(world, item, op, prelude));
      expect(run.status, run.stderr).toBe(0);
      expect(existsSync(hit)).toBe(true);
      expect(readFileSync(log, "utf8")).toMatch(/is working on it \(pid \d+\); try again|"path":/u);
      comesBack(world, item);
    });

    test(`Given a ${op} killed ${when} its \`git ${match}\`, Then a restore brings the worktree back; so it does after one more cleanup`, async () => {
      for (const again of [false, true]) {
        const world = setup();
        const item = slice(world, "x");
        git(world.main, "fetch", "-q", "origin");
        const { prelude, hit } = gitHook(world, match, when, KILL_SELF);
        expectKilled(start(world, job(world, item, op, prelude)));
        expect(existsSync(hit)).toBe(true);
        if (again) {
          sweep(world);
          sweepBranches(world.main, { apply: true, actor, forge: null });
          await merged(world, item, world.main);
        }
        comesBack(world, item);
      }
    });
  }

/** Stops a purge after the first file it deletes, and there runs \`then\`. */
const midway = (then: string) => `
const rm = fs.rmSync;
fs.rmSync = (dir, options) => {
  if (String(dir).endsWith("x") && options?.recursive && fs.existsSync(dir + "/x.txt")) {
    rm(dir + "/x.txt");
    ${then}
  }
  return rm(dir, options);
};`;

const swept = (world: World) => {
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([item.dir]);
  return item;
};

test("Given a purge that has begun to delete, When a restore runs right then, Then it is refused and the purge ends", () => {
  const world = setup();
  const item = swept(world);
  const log = path.join(world.root, "restore.log");
  const restore = job(world, item, "restore");
  const run = start(
    world,
    job(
      world,
      item,
      "purge",
      midway(
        `fs.writeFileSync(${JSON.stringify(log)}, spawnSync(process.execPath, [${JSON.stringify(restore)}], { encoding: "utf8", timeout: 60_000 }).stdout);`,
      ),
    ),
  );
  expect(JSON.parse(run.stdout)).toMatchObject({ purged: [{ name: "x" }], kept: [] });
  expect(JSON.parse(readFileSync(log, "utf8"))).toEqual({
    error: expect.stringMatching(
      /^cannot restore x: another cleanup, purge or restore is working/u,
    ),
  });
  expect(existsSync(item.dir)).toBe(false);
  expect(trashEntries(world.main)).toEqual([]);
});

for (const torn of [["workit-claim"], ["workit-claim", "workit-claim-torn"]])
  test(`Given ${torn.join(" and ")} that nobody can read, left by a crash, When a restore runs, Then it ends, restores, and leaves no claim`, () => {
    const world = setup();
    const item = swept(world);
    const admin = gitDir(trash(world));
    const then = new Date(Date.now() - 60_000);
    for (const name of torn) {
      writeFileSync(path.join(admin, name), "{ torn");
      utimesSync(path.join(admin, name), then, then);
    }
    // In a process of its own: an endless walk is a failure here, not a hung suite.
    const run = spawnSync(process.execPath, [job(world, item, "restore")], {
      cwd: world.root,
      env: { ...world.env, PATH: process.env.PATH ?? "" },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ path: item.dir, branch: "feature/x" });
    const left = readdirSync(admin).filter((name) => name.startsWith("workit-claim"));
    expect(left.filter((name) => name !== "workit-claim-torn")).toEqual([]);
  });

test("Given a purge killed after the first file it deleted, Then a restore says that the tree is not whole and names the commit, and the next purge finishes it, however young", () => {
  const world = setup();
  const item = swept(world);
  const run = start(
    world,
    job(world, item, "purge", midway(`process.kill(process.pid, "SIGKILL");`)),
  );
  // Windows reports a kill as an exit code, not as a signal.
  expect(run.status).not.toBe(0);
  expect(existsSync(path.join(trash(world), "x.txt"))).toBe(false);
  expect(restoreTrash(world.main, "x")).toEqual({
    error: `the purge of x was cut short, so its files are not whole; its commit is ${item.head} (git branch <name> ${item.head})`,
  });
  expect(purgeTrash(world.main, 14, world.env)).toMatchObject({
    purged: [{ name: "x" }],
    kept: [],
  });
  expect(existsSync(trash(world))).toBe(false);
  expect(restoreTrash(world.main, "feature/x")).toMatchObject({ branch: "feature/x" });
});

test("Given a claim that a dead process left, and one more that took over and died, Then six restores at once: one gets the worktree, no claim is left", async () => {
  const world = setup();
  const item = swept(world);
  const admin = path.join(world.main, ".git", "worktrees", "x");
  const dead = (nonce: string) =>
    JSON.stringify({ pid: 2 ** 30, processStart: "1", host: owner.host, nonce });
  // This machine's host string, from a claim that a killed purge leaves.
  start(world, job(world, item, "purge", midway(`process.kill(process.pid, "SIGKILL");`)));
  const owner = JSON.parse(readFileSync(path.join(admin, "workit-claim"), "utf8"));
  put(
    admin,
    "workit-trashed.json",
    readFileSync(path.join(admin, "workit-trashed.json"), "utf8").replace("true", "false"),
  );
  git(trash(world), "checkout", "-q", "HEAD", "--", "x.txt");
  writeFileSync(path.join(admin, "workit-claim"), dead("one"));
  writeFileSync(path.join(admin, "workit-claim-one"), dead("two"));
  const file = job(world, item, "restore");
  const out = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const child = Bun.spawn([process.execPath, file], { cwd: world.root, env: world.env });
      return JSON.parse(await new Response(child.stdout).text()) as { path?: string };
    }),
  );
  expect(out.filter((one) => one.path)).toHaveLength(1);
  comesBack(world, item);
});

/** A merged branch that never had a worktree, so there is no trash entry to claim. */
const branchOnly = () => {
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

const sweepBranch = (world: World) =>
  sweepBranches(world.main, { apply: true, actor, forge: null });

/** The refs that hold the slice's commit: the branch, a backup, or none. */
const holders = (world: World, item: Slice) =>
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

const claimsLeft = (world: World) =>
  readdirSync(path.join(world.main, ".git")).filter((name) =>
    /^workit-(?:branch|draft)-/u.test(name),
  );

const BRANCH_STEPS = [
  { op: "sweep-branch", match: "update-ref refs/workit/trash", when: "before" },
  { op: "sweep-branch", match: "update-ref --no-deref -d refs/heads", when: "before" },
  { op: "sweep-branch", match: "update-ref --no-deref -d refs/heads", when: "after" },
  { op: "merge", match: "update-ref refs/workit/trash", when: "before" },
  { op: "merge", match: "update-ref --no-deref -d refs/heads", when: "before" },
  { op: "merge", match: "update-ref --no-deref -d refs/heads", when: "after" },
  { op: "purge", match: "update-ref -d refs/workit/trash", when: "before" },
  { op: "purge", match: "update-ref -d refs/workit/trash", when: "after" },
  { op: "restore-branch", match: "update-ref refs/heads", when: "before" },
  { op: "restore-branch", match: "update-ref refs/heads", when: "after" },
  { op: "restore-branch", match: "update-ref -d refs/workit/trash", when: "after" },
] as const;

/** Where a deletion backs feature/x up today. */
const backupRef = () =>
  `refs/workit/trash/${new Date().toISOString().slice(0, 10).replaceAll("-", "")}/feature/x`;

/** The branch as if nothing had run; before a purge or a restore, a sweep has deleted it. */
const readyFor = (world: World, item: Slice, op: string) => {
  for (const ref of holders(world, item)) git(world.main, "update-ref", "-d", ref);
  const deleted = op === "purge" || op === "restore-branch";
  git(world.main, "update-ref", deleted ? backupRef() : "refs/heads/feature/x", item.head);
};

for (const [index, { op, match, when }] of BRANCH_STEPS.entries()) {
  test(`Given a branch without a worktree and a ${op} held ${when} its \`git ${match}\`, When a sweep, a merge, a purge or a restore runs right then, Then a ref holds its commit and a restored branch stays`, () => {
    const { world, item } = branchOnly();
    for (const others of [
      ["sweep-branch", "restore-branch"],
      ["merge", "restore-branch"],
      ["purge"],
    ]) {
      readyFor(world, item, op);
      const log = path.join(world.root, "between.log");
      const otherFile = job(world, item, others, "", `other-${others.join("-")}`);
      const { prelude, hit } = gitHook(world, match, when, runScript(otherFile, log));
      const run = start(world, job(world, item, op, prelude));
      expect(run.status, run.stderr).toBe(0);
      expect(existsSync(hit)).toBe(true);
      const between = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const restored = between.at(-1)?.branch === "feature/x" || op === "restore-branch";
      const order = `${op} held, then ${others.join(" and ")}: ${JSON.stringify(between)}`;
      const held = holders(world, item);
      if (restored) expect(held, order).toContain("refs/heads/feature/x");
      // A purge the user runs on a deleted branch is the one that may let its commit go.
      else if (op !== "purge") expect(held, order).not.toEqual([]);
      expect(claimsLeft(world), order).toEqual([]);
    }
  });

  // The next command is a restore after one kill and a merge after the other.
  const next = index % 2 ? "merge" : "restore";
  test(`Given a branch without a worktree and a ${op} killed ${when} its \`git ${match}\`, Then the next ${next} goes on, the branch can be had again, and no claim is left`, async () => {
    const { world, item } = branchOnly();
    readyFor(world, item, op);
    const { prelude, hit } = gitHook(world, match, when, KILL_SELF);
    expectKilled(start(world, job(world, item, op, prelude)));
    expect(existsSync(hit)).toBe(true);
    expect(claimsLeft(world)).toHaveLength(1);
    expect(git(world.main, "for-each-ref")).not.toContain("workit-branch");
    expect(git(world.main, "worktree", "list").split("\n")).toHaveLength(1);
    const there = holders(world, item).includes("refs/heads/feature/x");
    if (next === "merge")
      expect((await merged(world, item, world.main)).branchDeleted).toBe(
        // No cleanup undoes a restore.
        there && op !== "restore-branch",
      );
    if (op === "purge" && when === "after") expect(holders(world, item)).toEqual([]);
    else {
      if (holders(world, item).some((ref) => ref.startsWith("refs/workit/")))
        expect(restoreTrash(world.main, "feature/x")).toMatchObject({ branch: "feature/x" });
      expect(holders(world, item)).toContain("refs/heads/feature/x");
    }
    // A restore clears the claim of its own branch; the next cleanup every dead one.
    if (next === "restore") sweepBranch(world);
    expect(claimsLeft(world)).toEqual([]);
  });
}

for (const op of ["sweep-branch", "merge", "stack"])
  test(`Given a commit made on the branch after a ${op} backed it up and before it deletes it, Then the branch stays at that commit`, () => {
    const { world, item } = branchOnly();
    const late = git(
      world.main,
      "commit-tree",
      "-p",
      item.head,
      "-m",
      "late",
      `${item.head}^{tree}`,
    );
    const { prelude, hit } = gitHook(
      world,
      "update-ref refs/workit/trash",
      "after",
      `spawnSync("git", ["-C", ${JSON.stringify(world.main)}, "update-ref", "refs/heads/feature/x", ${JSON.stringify(late)}], { timeout: 60_000 });`,
    );
    const run = start(world, job(world, item, op, prelude));
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(hit)).toBe(true);
    expect(git(world.main, "rev-parse", "feature/x")).toBe(late);
  });

test("Given a stack's merged branch, When it is pruned, Then a restore brings it back", () => {
  const { world, item } = branchOnly();
  const run = start(world, job(world, item, "stack"));
  expect(JSON.parse(run.stdout), run.stderr).toEqual({
    deleted: [{ branch: "feature/x", sha: item.head }],
    kept: [],
  });
  expect(restoreTrash(world.main, "feature/x")).toMatchObject({ branch: "feature/x" });
  expect(holders(world, item)).toEqual(["refs/heads/feature/x"]);
});

const DAY = 24 * 60 * 60 * 1000;
const marks = (world: World) =>
  readdirSync(path.join(world.main, ".git")).filter((name) => name.startsWith("workit-restored-"));

/** What a user does while a cleanup that already judged the branch still runs. */
const meanwhile = {
  "another sweep deletes it and a restore brings it back": (world: World) => {
    for (const name of marks(world)) rmSync(path.join(world.main, ".git", name));
    expect(sweepBranch(world).deleted).toEqual(["feature/x"]);
    expect(restoreTrash(world.main, "feature/x")).toMatchObject({ branch: "feature/x" });
  },
  "a restore finds it still there": (world: World) => {
    git(world.main, "update-ref", backupRef(), "feature/x");
    expect(restoreTrash(world.main, "feature/x")).toMatchObject({ branch: "feature/x" });
  },
};

for (const [what, act] of Object.entries(meanwhile))
  for (const reflogs of ["true", "false"])
    test(`Given a sweep and a merge that judged a branch, When ${what} (reflogs: ${reflogs}), Then both keep it`, async () => {
      const { world, item } = branchOnly();
      git(world.main, "config", "core.logAllRefUpdates", reflogs);
      const kept = "restored ";
      const out = sweepBranches(world.main, {
        apply: true,
        actor,
        forge: {
          listPrs: () => {
            act(world);
            return { ok: true, data: new Map([["feature/x", []]]) };
          },
        },
      });
      expect(out).toMatchObject({
        deleted: [],
        notes: [
          expect.stringMatching(
            /^could not delete local feature\/x: restored \d{4}-\d\d-\d\d, kept until \d{4}-\d\d-\d\d$/u,
          ),
        ],
      });
      const merge = await cleanupAfterMerge(world.main, "feature/x", item.head, {
        actor,
        trigger: "pr merge",
        env: world.env,
        openPr: () => {
          act(world);
          return null;
        },
      });
      expect(merge.branchDeleted).toBe(false);
      expect(merge.notes.join("\n")).toContain(kept);
      expect(git(world.main, "rev-parse", "feature/x")).toBe(item.head);
    });

/** feature/x swept and restored `days` ago. */
const restoredBranch = (days: number) => {
  const { world, item } = branchOnly();
  expect(sweepBranch(world).deleted).toEqual(["feature/x"]);
  expect(restoreTrash(world.main, "feature/x")).toMatchObject({ branch: "feature/x" });
  const [name] = marks(world);
  const file = path.join(world.main, ".git", name);
  const since = Date.now() - days * DAY;
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace(/\d{13}/u, String(since)));
  utimesSync(file, new Date(since), new Date(since));
  return { world, item, since };
};

// Windows does not replace a file that somebody holds open.
test.skipIf(process.platform === "win32")(
  "Given somebody who reads a restore's mark, When a later restore writes it again, Then the reader never sees half of one",
  () => {
    const { world } = restoredBranch(1);
    const file = path.join(world.main, ".git", marks(world)[0]);
    const before = readFileSync(file, "utf8");
    const reader = openSync(file, "r");
    try {
      expect(sweepBranch(world).deleted).toEqual([]);
      git(world.main, "update-ref", backupRef(), "feature/x");
      expect(restoreTrash(world.main, "feature/x")).toMatchObject({ branch: "feature/x" });
      // The old file is whole behind the new one: nothing was cut and written in place.
      expect(readFileSync(reader, "utf8")).toBe(before);
      expect(readFileSync(file, "utf8")).not.toBe(before);
    } finally {
      closeSync(reader);
    }
  },
);

test("Given a restore's mark that nobody can read, When a purge runs, Then it leaves the file: a restore may be writing it", () => {
  const { world } = restoredBranch(1);
  const file = path.join(world.main, ".git", marks(world)[0]);
  writeFileSync(file, "");
  purgeTrash(world.main, 14, world.env);
  expect(existsSync(file)).toBe(true);
});

test("Given a merged branch restored six days ago, Then a branch sweep, a worktree sweep, a stack and a merge all keep it and say until when", async () => {
  const { world, item, since } = restoredBranch(6);
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const reason = `restored ${day(since)}, kept until ${day(since + 7 * DAY)}`;
  for (const apply of [false, true])
    expect(sweepBranches(world.main, { apply, actor, forge: null })).toMatchObject({
      deletable: [],
      kept: [{ name: "feature/x", reason }],
    });
  const stack = start(world, job(world, item, "stack"));
  expect(JSON.parse(stack.stdout).kept[0].reason).toContain(reason);
  expect((await merged(world, item, world.main)).notes.join("\n")).toContain(reason);
  git(world.main, "push", "-q", "origin", "feature/x");
  git(world.main, "branch", "-q", "--set-upstream-to=origin/feature/x", "feature/x");
  git(world.main, "push", "-q", "origin", ":feature/x");
  expect(sweep(world).kept).toContainEqual({ path: "", branch: "feature/x", reason });
  expect(git(world.main, "rev-parse", "feature/x")).toBe(item.head);
});

test("Given a branch restored eight days ago, or one with a new commit since, Then a sweep takes it once merged, and its mark goes with it", () => {
  const old = restoredBranch(8);
  expect(sweepBranch(old.world).deleted).toEqual(["feature/x"]);
  expect(marks(old.world)).toEqual([]);

  const { world } = restoredBranch(1);
  const dir = path.join(world.root, "again");
  git(world.main, "worktree", "add", "-q", dir, "feature/x");
  commit(dir, "more.txt");
  land(world, dir, "x");
  git(world.main, "worktree", "remove", dir);
  git(world.main, "fetch", "-q", "origin");
  git(world.main, "reset", "-q", "--hard", "origin/main");
  expect(sweepBranch(world).deleted).toEqual(["feature/x"]);
  expect(marks(world)).toEqual([]);
});

test("Given a restored branch that the user deleted, Then the next cleanup drops its mark", () => {
  const { world } = restoredBranch(1);
  sweepBranch(world);
  expect(marks(world)).toHaveLength(1);
  git(world.main, "branch", "-q", "-D", "feature/x");
  sweepBranch(world);
  expect(marks(world)).toEqual([]);
});

for (const what of ["rebase", "bisect"])
  test(`Given a merged branch in the middle of a ${what}, and one with an upstream, When a sweep runs, Then the first stays and the other goes with its config`, () => {
    const world = setup();
    const item = slice(world, "x");
    git(world.main, "fetch", "-q", "origin");
    git(world.main, "branch", "feature/y", item.head);
    git(world.main, "config", "branch.feature/x.remote", "origin");
    git(world.main, "config", "branch.feature/y.remote", "origin");
    if (what === "rebase")
      spawnSync("git", ["rebase", "--exec", "false", "HEAD~1"], {
        cwd: item.dir,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      });
    else {
      git(item.dir, "bisect", "start");
      git(item.dir, "switch", "-q", "--detach");
    }
    const out = sweepBranch(world);
    expect(out.deleted).toEqual(["feature/y"]);
    expect(out.notes.join("\n")).toContain(`a ${what} is in progress`);
    expect(git(world.main, "rev-parse", "feature/x")).toBe(item.head);
    expect(git(world.main, "config", "--get-regexp", "^branch\\.")).toBe(
      "branch.feature/x.remote origin",
    );
  });

test("Given a branch name that points at another one, When a sweep deletes it, Then the other one stays", () => {
  const { world, item } = branchOnly();
  git(world.main, "symbolic-ref", "refs/heads/feature/y", "refs/heads/feature/x");
  git(world.main, "worktree", "add", "-q", path.join(world.root, "wt"), "feature/x");
  sweepBranch(world);
  expect(git(world.main, "rev-parse", "feature/x")).toBe(item.head);
});

// OS barrier: Windows NTFS ignores POSIX chmod(0o555) directory write bits, and root bypasses them.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given a git dir that cannot be written and the draft of a dead claim, When a sweep, a purge or a merge runs, Then none of them throws and the branch stays",
  async () => {
    const { world, item } = branchOnly();
    const dir = path.join(world.main, ".git");
    writeFileSync(path.join(dir, "workit-draft-1"), "{");
    const then = new Date(Date.now() - 120_000);
    utimesSync(path.join(dir, "workit-draft-1"), then, then);
    chmodSync(dir, 0o555);
    try {
      expect(sweepBranch(world).deleted).toEqual([]);
      expect(purgeTrash(world.main, 14, world.env)).toMatchObject({ purged: [] });
      expect((await merged(world, item, world.main)).branchDeleted).toBe(false);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(git(world.main, "rev-parse", "feature/x")).toBe(item.head);
  },
);

test("Given claims of branches nobody asks for again, When a cleanup runs, Then the dead ones go with their chain and drafts, and a live one stays", () => {
  const { world } = branchOnly();
  const dir = path.join(world.main, ".git");
  const claim = (pid: number, nonce: string) =>
    JSON.stringify({ pid, processStart: null, host: localLockHost(), nonce });
  const [dead, cut, live] = ["a", "b", "c"].map((one) => `workit-branch-${one.repeat(32)}`);
  writeFileSync(path.join(dir, dead), claim(2 ** 30, "one"));
  writeFileSync(path.join(dir, `${dead}-one`), claim(2 ** 30, "two"));
  writeFileSync(path.join(dir, `${cut}-one`), claim(2 ** 30, "two"));
  writeFileSync(path.join(dir, live), claim(process.pid, "one"));
  writeFileSync(path.join(dir, "workit-draft-1"), "{");
  const then = new Date(Date.now() - 120_000);
  utimesSync(path.join(dir, "workit-draft-1"), then, then);
  purgeTrash(world.main, 14, world.env);
  expect(claimsLeft(world)).toEqual([live]);
});

const LEDGER = path.resolve(import.meta.dir, "../../packages/workit-core/src/ledger.ts");

/** The script that records a keep of `value` in a process of its own, as another session does. */
const keepNow = (world: World, value: string) => {
  const file = path.join(world.root, "keep.ts");
  writeFileSync(
    file,
    `import { recordDecision } from ${JSON.stringify(LEDGER)};
const row = recordDecision(
  { cwd: ${JSON.stringify(world.main)}, actor: ${JSON.stringify(actor)}, branch: null },
  { what: "keep it", why: "the user: keep it", keep: [${JSON.stringify(value)}] },
);
if (!row.ok) throw new Error(row.error);
`,
  );
  return file;
};

/** x and y are in the trash, x the older one. */
const twoSwept = () => {
  const world = setup();
  const [x, y] = ["x", "y"].map((name) => {
    const item = slice(world, name);
    git(world.main, "fetch", "-q", "origin");
    expect(sweep(world).removed).toEqual([item.dir]);
    return item;
  });
  return { world, x, y };
};

for (const kind of ["worktree", "branch"] as const)
  test(`Given a purge of two entries held in the first one, When a ${kind} keep of the second is recorded meanwhile, Then the second stays, with its backup, and names the decision`, () => {
    const { world, x, y } = twoSwept();
    const value = kind === "branch" ? `branch:${y.branch}` : `worktree:${y.dir}`;
    const { prelude, hit } = gitHook(
      world,
      "worktree remove",
      "before",
      runScript(keepNow(world, value)),
    );
    const run = start(world, job(world, x, "purge", prelude));
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(hit)).toBe(true);
    expect(JSON.parse(run.stdout)).toMatchObject({
      purged: [{ name: "x" }],
      branches: [{ name: "feature/x" }],
      kept: [
        { name: "y", reason: expect.stringMatching(/^decision \S+ keeps it$/u) },
        { name: "feature/y" },
      ],
    });
    expect(restoreTrash(world.main, "y")).toMatchObject({ path: y.dir, branch: y.branch });
    expect(readFileSync(path.join(y.dir, "y.txt"), "utf8")).toBe("y.txt\n");
  });

test("Given a purge of two branch backups held in the first one, When the second branch is kept meanwhile, Then its backup stays", () => {
  const { world, x } = twoSwept();
  // The worktrees go first, so only the backups are left to purge.
  for (const name of ["x", "y"])
    git(world.main, "worktree", "remove", "--force", "--force", trash(world).replace(/x$/u, name));
  const { prelude, hit } = gitHook(
    world,
    "update-ref -d refs/workit/trash",
    "before",
    runScript(keepNow(world, "branch:feature/y")),
  );
  const run = start(world, job(world, x, "purge", prelude));
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(run.stdout)).toMatchObject({
    branches: [{ name: "feature/x" }],
    kept: [{ name: "feature/y", reason: expect.stringMatching(/^decision \S+ keeps it$/u) }],
  });
  expect(restoreTrash(world.main, "feature/y")).toMatchObject({ branch: "feature/y" });
});

for (const value of ["worktree", "branch"] as const)
  test(`Given a sweep of two worktrees held in the first one, When a ${value} keep of the second is recorded meanwhile, Then it stays in its place on its branch`, () => {
    const world = setup();
    const [x, y] = ["x", "y"].map((name) => slice(world, name));
    git(world.main, "fetch", "-q", "origin");
    const { prelude, hit } = gitHook(
      world,
      "worktree move",
      "before",
      runScript(keepNow(world, value === "branch" ? `branch:${y.branch}` : `worktree:${y.dir}`)),
    );
    const run = start(world, job(world, x, "sweep", prelude));
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(hit)).toBe(true);
    const out = JSON.parse(run.stdout);
    expect(out.removed).toEqual([x.dir]);
    expect(out.notes).toEqual([expect.stringMatching(/^kept y: decision \S+ keeps it$/u)]);
    expect(git(y.dir, "status", "--porcelain", "--branch")).toBe("## feature/y");
  });

test("Given a branch sweep held in its first branch, When the second is kept meanwhile, Then the second stays", () => {
  const world = setup();
  const [x, y] = ["x", "y"].map((name) => slice(world, name));
  git(world.main, "fetch", "-q", "origin");
  for (const { dir } of [x, y]) git(world.main, "worktree", "remove", dir);
  const { prelude, hit } = gitHook(
    world,
    "-d refs/heads/",
    "before",
    runScript(keepNow(world, "branch:feature/y")),
  );
  const run = start(world, job(world, x, "sweep-branch", prelude));
  expect(run.status, run.stderr).toBe(0);
  expect(existsSync(hit)).toBe(true);
  const out = JSON.parse(run.stdout);
  expect(out.deleted).toEqual(["feature/x"]);
  expect(out.notes).toEqual([
    expect.stringMatching(/^could not delete local feature\/y: decision \S+ keeps it$/u),
  ]);
  expect(git(world.main, "rev-parse", "feature/y")).toBe(y.head);
});

for (const when of ["before the sweep", "while it moves another"] as const)
  test(`Given a worktree whose directory is away and that is kept ${when}, Then the sweep does not prune its registration`, () => {
    const world = setup();
    const [x, y] = ["x", "y"].map((name) => slice(world, name));
    git(world.main, "fetch", "-q", "origin");
    renameSync(y.dir, `${y.dir}.away`);
    const keepFile = keepNow(world, `worktree:${y.dir}`);
    const early = when === "before the sweep";
    if (early) expect(start(world, keepFile).status).toBe(0);
    const prelude = early
      ? ""
      : gitHook(world, "worktree move", "before", runScript(keepFile)).prelude;
    const run = start(world, job(world, x, "sweep", prelude));
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).removed).toEqual([x.dir]);
    renameSync(`${y.dir}.away`, y.dir);
    expect(git(y.dir, "status", "--porcelain", "--branch")).toBe("## feature/y");
  });

test("Given a trash over its limit by one entry and a purge that is deleting that one, When a second purge runs right then, Then it does not take the next one for it", () => {
  const { world, x } = twoSwept();
  const old = (name: string, days: number) => {
    const entry = trashEntries(world.main).find((one) => one.name === name);
    const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const file = path.join(gitDir(entry?.path ?? ""), "locked");
    writeFileSync(file, readFileSync(file, "utf8").replace(entry?.at ?? "", at));
    return JSON.parse(readFileSync(path.join(path.dirname(file), "workit-trashed.json"), "utf8"))
      .bytes as number;
  };
  old("x", 3);
  const bytes = old("y", 2);
  const secondFile = job(world, x, "purge", "", "purge-second");
  writeFileSync(
    secondFile,
    readFileSync(secondFile, "utf8").replace(", -1)", `, 14, process.env, { bytes: ${bytes} })`),
  );
  const log = path.join(world.root, "second.log");
  const { prelude, hit } = gitHook(
    world,
    "status --porcelain",
    "before",
    runScript(secondFile, log),
  );
  const firstFile = job(world, x, "purge", prelude, "purge-first");
  writeFileSync(
    firstFile,
    readFileSync(firstFile, "utf8").replace(", -1)", `, 14, process.env, { bytes: ${bytes} })`),
  );
  const run = start(world, firstFile);
  expect(run.status, run.stderr).toBe(0);
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(readFileSync(log, "utf8")).purged).toEqual([]);
  expect(trashEntries(world.main).map((entry) => entry.name)).toEqual(["y"]);
});

for (const kind of ["worktree", "branch"] as const)
  for (const end of ["runs", "was killed"] as const)
    test(`Given a purge that has begun to delete an entry and ${end}, When a ${kind} keep of it is recorded, Then it says that it came too late, names the commit and records nothing`, () => {
      const world = setup();
      const item = swept(world);
      const value = kind === "branch" ? `branch:${item.branch}` : `worktree:${item.dir}`;
      const log = path.join(world.root, "keep.log");
      const file = path.join(world.root, "late.ts");
      writeFileSync(
        file,
        `import { writeFileSync } from "node:fs";
import { underKeeps } from ${JSON.stringify(SOURCE)};
const out = underKeeps(${JSON.stringify(world.main)}, [${JSON.stringify(value)}], () => "recorded", (why) => why);
writeFileSync(${JSON.stringify(log)}, out);
`,
      );
      const late = `spawnSync(process.execPath, [${JSON.stringify(file)}], { timeout: 60_000 });`;
      const kill = `process.kill(process.pid, "SIGKILL");`;
      start(world, job(world, item, "purge", midway(end === "runs" ? late : kill)));
      if (end === "was killed") spawnSync(process.execPath, [file], { timeout: 60_000 });
      expect(readFileSync(log, "utf8")).toBe(
        `${trash(world)}: its deletion has begun; its commit is ${item.head} (git branch <name> ${item.head})`,
      );
    });

test("Given a keep that is being recorded, When a purge runs right then, Then it leaves the entry and its backup, and no claim stays", () => {
  const world = setup();
  const item = swept(world);
  const value = [`worktree:${item.dir}`, `branch:${item.branch}`];
  const during = underKeeps(
    world.main,
    value,
    () => purgeTrash(world.main, -1, world.env),
    (why) => {
      throw new Error(why);
    },
  );
  expect(during).toMatchObject({ purged: [], branches: [] });
  expect(claimsLeft(world)).toEqual([]);
  expect(restoreTrash(world.main, "x")).toMatchObject({ path: item.dir, branch: item.branch });
  comesBack(world, item);
});

test("Given a purge killed while it deleted an entry, and its branch and place in use again, Then a keep of those is recorded, one of the old entry is refused, and the next purge ends that", () => {
  const world = setup();
  const item = swept(world);
  start(world, job(world, item, "purge", midway(`process.kill(process.pid, "SIGKILL");`)));
  const keep = (...values: string[]) =>
    underKeeps(
      world.main,
      values,
      () => "recorded",
      (why) => why,
    );
  const begun = expect.stringContaining("its deletion has begun");
  expect(keep(`worktree:${item.dir}`)).toEqual(begun);
  expect(keep(`branch:${item.branch}`)).toEqual(begun);
  git(world.main, "worktree", "add", "-q", "-b", item.branch, item.dir, item.head);
  expect(keep(`worktree:${item.dir}`)).toBe("recorded");
  expect(keep(`branch:${item.branch}`)).toBe("recorded");
  expect(keep(`worktree:${trash(world)}`)).toEqual(begun);
  expect(purgeTrash(world.main, 14, world.env)).toMatchObject({ purged: [{ name: "x" }] });
  expect(keep(`worktree:${item.dir}`, `branch:${item.branch}`)).toBe("recorded");
  expect(git(item.dir, "status", "--porcelain", "--branch")).toBe("## feature/x");
});

test("Given a stack that prunes its merged branch, When the user keeps the branch while the stack still looks at it, Then it stays, the reason names the decision, and no backup is made", () => {
  const { world, item } = branchOnly();
  readyFor(world, item, "stack");
  const { prelude, hit } = gitHook(
    world,
    "worktree list",
    "before",
    runScript(keepNow(world, "branch:feature/x")),
  );
  const run = start(world, job(world, item, "stack", prelude));
  expect(run.status, run.stderr).toBe(0);
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(run.stdout)).toEqual({
    deleted: [],
    kept: [
      {
        branch: "feature/x",
        reason: expect.stringMatching(/^could not delete it: decision \S+ keeps it$/u),
      },
    ],
  });
  expect(holders(world, item)).toEqual(["refs/heads/feature/x"]);
});

/** A process that runs `underKeeps` for `values`, holds it `hold` ms, and writes what came out to a log; `<log>.waits` says that it waits. */
const keeper = (world: World, name: string, values: string[], hold = 0, prelude = "") => {
  const file = path.join(world.root, `${name}.ts`);
  const log = path.join(world.root, `${name}.log`);
  writeFileSync(
    file,
    `import fs, { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { underKeeps } from ${JSON.stringify(SOURCE)};
import { gitSeam } from ${JSON.stringify(GIT_RUN)};
${prelude}
const pause = Atomics.wait;
Atomics.wait = (...args) => {
  writeFileSync(${JSON.stringify(`${log}.waits`)}, "");
  return pause(...args);
};
const out = underKeeps(
  ${JSON.stringify(world.main)},
  ${JSON.stringify(values)},
  () => {
    writeFileSync(${JSON.stringify(`${log}.held`)}, "");
    Bun.sleepSync(${hold});
    return "recorded";
  },
  (why, busy) => (busy ? "busy: " : "late: ") + why,
);
writeFileSync(${JSON.stringify(log)}, out);
`,
  );
  return { file, log };
};

for (const [hold, outcome] of [
  [700, /^recorded$/u],
  [30_000, /^busy: .*is working on it \(pid \d+\); try again$/u],
] as const)
  for (const kind of ["worktree", "branch"] as const)
    test(`Given another process that holds the same ${kind} for ${hold} ms and deletes nothing, When a keep comes, Then it is ${hold < 1000 ? "recorded after a short wait" : "refused as busy, not as too late"}`, async () => {
      const world = setup();
      const item = swept(world);
      const value = kind === "branch" ? `branch:${item.branch}` : `worktree:${item.dir}`;
      const first = keeper(world, "first", [value], hold);
      const child = Bun.spawn([process.execPath, first.file], { cwd: world.root, env: world.env });
      try {
        while (!existsSync(`${first.log}.held`)) await Bun.sleep(10);
        const second = keeper(world, "second", [value]);
        spawnSync(process.execPath, [second.file], { env: world.env, timeout: 60_000 });
        expect(readFileSync(second.log, "utf8")).toMatch(outcome);
      } finally {
        child.kill();
        await child.exited;
      }
    });

test("Given two names of one keep that share a claim, Then it is recorded", () => {
  const world = setup();
  const late = (why: string) => why;
  const keep = (...values: string[]) => underKeeps(world.main, values, () => "recorded", late);
  expect(keep("branch:Foo", "branch:foo", "branch:foo")).toBe("recorded");
  expect(claimsLeft(world)).toEqual([]);
});

test("Given somebody who writes in an entry's git dir while git deletes it, When a purge runs, Then the entry is gone with that directory", () => {
  const world = setup();
  const item = swept(world);
  const admin = path.join(world.main, ".git", "worktrees", "x");
  // What git leaves then: the tree and its files gone, the directory not empty, exit 255.
  const { prelude, hit } = gitHook(
    world,
    "worktree remove",
    "after",
    `fs.mkdirSync(${JSON.stringify(admin)}, { recursive: true }); fs.writeFileSync(${JSON.stringify(path.join(admin, "workit-draft-1"))}, ""); return { ...res, status: 255 };`,
  );
  const run = start(world, job(world, item, "purge", prelude));
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(run.stdout)).toMatchObject({ purged: [{ name: "x" }], kept: [] });
  expect(existsSync(admin)).toBe(false);
  expect(git(world.main, "worktree", "list")).not.toContain("trash");
});

test("Given an entry that somebody removed and whose name a new worktree took, When its purge goes on, Then the new worktree and its staged work stay", () => {
  const world = setup();
  const item = swept(world);
  const fresh = path.join(world.root, "fresh", "x");
  const { prelude, hit } = gitHook(
    world,
    "worktree remove",
    "before",
    `spawnSync("git", ["-C", ${JSON.stringify(world.main)}, "worktree", "remove", "--force", "--force", ${JSON.stringify(trash(world))}], { timeout: 60_000 });
      spawnSync("git", ["-C", ${JSON.stringify(world.main)}, "worktree", "add", "-q", "--detach", ${JSON.stringify(fresh)}], { timeout: 60_000 });
      fs.writeFileSync(${JSON.stringify(path.join(fresh, "new.txt"))}, "new\\n");
      spawnSync("git", ["-C", ${JSON.stringify(fresh)}, "add", "new.txt"], { timeout: 60_000 });`,
  );
  const run = start(world, job(world, item, "purge", prelude));
  expect(existsSync(hit)).toBe(true);
  expect(run.status, run.stderr).toBe(0);
  expect(git(fresh, "status", "--porcelain")).toBe("A  new.txt");
  expect(path.resolve(gitDir(fresh))).toBe(path.resolve(world.main, ".git", "worktrees", "x"));
});

test("Given a purge whose git has deleted the claim and the record and not yet the rest, When a keep comes, Then it is too late", () => {
  const world = setup();
  const item = swept(world);
  const admin = path.join(world.main, ".git", "worktrees", "x");
  const { file, log } = keeper(world, "comes", [`worktree:${item.dir}`]);
  const { prelude, hit } = gitHook(
    world,
    "worktree remove",
    "before",
    `fs.rmSync(${JSON.stringify(path.join(admin, "workit-claim"))}, { force: true });
      fs.rmSync(${JSON.stringify(path.join(admin, "workit-trashed.json"))}, { force: true });
      const bg = spawn(process.execPath, [${JSON.stringify(file)}], { cwd: os.tmpdir(), env: { ...process.env, PATH: process.env.PATH ?? "" }, detached: true, stdio: "ignore" });
      bg.unref();
      for (let n = 0; n < 1500 && !fs.existsSync(${JSON.stringify(`${log}.waits`)}) && !fs.existsSync(${JSON.stringify(log)}); n++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`,
  );
  start(world, job(world, item, "purge", prelude));
  expect(existsSync(hit)).toBe(true);
  for (let nth = 0; nth < 500 && !existsSync(log); nth++) Bun.sleepSync(20);
  expect(readFileSync(log, "utf8")).toMatch(/^late: .*its deletion has begun/u);
});

test("Given a keep that waits, When the tree goes and git has begun to delete its git dir, Then it is too late", async () => {
  const world = setup();
  const item = swept(world);
  const admin = path.join(world.main, ".git", "worktrees", "x");
  const value = `worktree:${item.dir}`;
  const first = keeper(world, "first", [value], 60_000);
  const holds = Bun.spawn([process.execPath, first.file], { cwd: world.root, env: world.env });
  const second = keeper(world, "second", [value]);
  try {
    while (!existsSync(`${first.log}.held`)) await Bun.sleep(10);
    const waits = Bun.spawn([process.execPath, second.file], { cwd: world.root, env: world.env });
    while (!existsSync(`${second.log}.waits`)) await Bun.sleep(5);
    rmSync(trash(world), { recursive: true, force: true });
    rmSync(path.join(admin, "gitdir"));
    rmSync(path.join(admin, "workit-claim"));
    await waits.exited;
    expect(readFileSync(second.log, "utf8")).toMatch(/^late: .*its deletion has begun/u);
  } finally {
    holds.kill();
    await holds.exited;
  }
});

// OS barrier: Windows NTFS ignores POSIX chmod(0o555) directory write bits, and root bypasses them.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given a claim that somebody holds, When a keep looks at it, Then it writes nothing beside it",
  async () => {
    const world = setup();
    const item = swept(world);
    const admin = path.join(world.main, ".git", "worktrees", "x");
    const value = `worktree:${item.dir}`;
    const first = keeper(world, "first", [value], 30_000);
    const child = Bun.spawn([process.execPath, first.file], { cwd: world.root, env: world.env });
    try {
      while (!existsSync(`${first.log}.held`)) await Bun.sleep(10);
      // A draft would fail here, with another text than that of a claim that is taken.
      chmodSync(admin, 0o555);
      const second = keeper(world, "second", [value]);
      spawnSync(process.execPath, [second.file], { env: world.env, timeout: 60_000 });
      expect(readFileSync(second.log, "utf8")).toMatch(/^busy: .*is working on it/u);
    } finally {
      chmodSync(admin, 0o755);
      child.kill();
      await child.exited;
    }
  },
);

test("Given a purge that still checks an entry, When a keep waits for it and the purge deletes the entry meanwhile, Then the keep came too late", async () => {
  const world = setup();
  const item = swept(world);
  const { file, log } = keeper(world, "waits", [`worktree:${item.dir}`]);
  const { prelude, hit } = gitHook(
    world,
    "status --porcelain",
    "before",
    `const bg = spawn(process.execPath, [${JSON.stringify(file)}], { cwd: os.tmpdir(), env: { ...process.env, PATH: process.env.PATH ?? "" }, detached: true, stdio: "ignore" });
      bg.unref();
      for (let n = 0; n < 1500 && !fs.existsSync(${JSON.stringify(`${log}.waits`)}); n++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`,
  );
  const run = start(world, job(world, item, "purge", prelude));
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(run.stdout)).toMatchObject({ purged: [{ name: "x" }] });
  for (let nth = 0; nth < 500 && !existsSync(log); nth++) await Bun.sleep(20);
  expect(readFileSync(log, "utf8")).toBe(
    `late: ${trash(world)}: its deletion has begun; its commit is ${item.head} (git branch <name> ${item.head})`,
  );
});

test("Given a sweep that moves a worktree to the trash while a keep looks it up, Then the keep is recorded and the worktree restores", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  // The keep has listed the worktrees and not read their git dirs yet.
  const { prelude, hit } = gitHook(
    world,
    "rev-parse --git-common-dir",
    "before",
    runScript(job(world, item, "sweep")),
  );
  const { file, log } = keeper(world, "keep", [`worktree:${item.dir}`], 0, prelude);
  start(world, file);
  expect(existsSync(hit)).toBe(true);
  expect(existsSync(trash(world))).toBe(true);
  expect(readFileSync(log, "utf8")).toBe("recorded");
  comesBack(world, item);
});

test.skipIf(process.platform !== "linux")(
  "Given two restored branches whose names differ only in case, Then the next cleanup keeps both, and one that goes leaves the hold of the other",
  () => {
    const { world, item } = branchOnly();
    git(world.main, "branch", "feature/X", item.head);
    expect(sweepBranch(world).deleted.toSorted()).toEqual(["feature/X", "feature/x"]);
    for (const name of ["feature/x", "feature/X"])
      expect(restoreTrash(world.main, name)).toMatchObject({ branch: name });
    expect(sweepBranch(world)).toMatchObject({ deleted: [], notes: [] });
    git(world.main, "branch", "-q", "-D", "feature/X");
    expect(sweepBranch(world).deleted).toEqual([]);
    expect(marks(world)).toHaveLength(1);
    expect(git(world.main, "rev-parse", "feature/x")).toBe(item.head);
  },
);

test("Given a restore mark with a date years ahead, Then a cleanup counts its 7 days from now and writes that down", () => {
  const { world, item } = restoredBranch(-3000);
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const before = Date.now();
  const [kept] = sweepBranch(world).kept;
  const now = Date.now();
  expect(
    [before, now].map((at) => `restored ${day(at)}, kept until ${day(at + 7 * DAY)}`),
  ).toContain(kept.reason);
  const text = readFileSync(path.join(world.main, ".git", marks(world)[0]), "utf8");
  const { at } = JSON.parse(text) as { at: number };
  expect(at).toBeGreaterThanOrEqual(before);
  expect(at).toBeLessThanOrEqual(now);
  expect(git(world.main, "rev-parse", "feature/x")).toBe(item.head);
});

for (const at of ["1e300", "1e999", "9000000000000000"])
  test(`Given a restore mark dated ${at}, Then neither a dry run nor a sweep throws, and the mark holds nothing and goes`, () => {
    const { world } = restoredBranch(0);
    const file = path.join(world.main, ".git", marks(world)[0]);
    writeFileSync(file, readFileSync(file, "utf8").replace(/\d{13}/u, at));
    const dry = sweepBranches(world.main, { apply: false, actor, forge: null });
    expect(dry.deletable).toMatchObject([{ name: "feature/x" }]);
    expect(sweepBranch(world).deleted).toEqual(["feature/x"]);
    expect(marks(world)).toEqual([]);
  });

/** Merges and trashes a second worktree at the place of `x`, after the first one is in the trash. */
const twice = (world: World) => {
  const { dir } = swept(world);
  git(world.main, "worktree", "add", "-q", "-b", "feature/again", dir, "main");
  const head = commit(dir, "again.txt");
  return { dir, head, branch: "feature/again" } satisfies Slice;
};

/** The command that trashes one worktree in a process of its own; what came out is in `log`. */
const taker = (world: World, item: Slice, prelude = "") => {
  const file = path.join(world.root, `take-${path.basename(item.dir)}.ts`);
  const log = `${file}.log`;
  const args = [world.main, item.dir, item.branch, item.head].map((arg) => JSON.stringify(arg));
  writeFileSync(
    file,
    `import fs, { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { trashWorktree } from ${JSON.stringify(SOURCE)};
import { gitSeam } from ${JSON.stringify(GIT_RUN)};
${prelude}
writeFileSync(${JSON.stringify(log)}, JSON.stringify(trashWorktree(${args.join(", ")})));
`,
  );
  return { file, log, out: () => JSON.parse(readFileSync(log, "utf8")) };
};

for (const match of ["worktree move", "update-ref --no-deref HEAD"])
  for (const when of ["before", "after"] as const)
    for (const held of ["x", "x-2"])
      test(`Given an x in the trash, and a cleanup of ${held} held ${when} its \`git ${match}\`, When another x and a worktree called x-2 are trashed at once, Then both are whole in the trash and both restore`, () => {
        const world = setup();
        const again = twice(world);
        const real = slice(world, "x-2");
        const [first, second] = held === "x" ? [again, real] : [real, again];
        const two = taker(world, second);
        const { prelude, hit } = gitHook(world, match, when, runScript(two.file));
        const one = taker(world, first, prelude);
        expect(start(world, one.file).status).toBe(0);
        expect(existsSync(hit)).toBe(true);
        for (const [item, taken] of [
          [first, one.out()],
          [second, two.out()],
        ]) {
          expect(taken).toMatchObject({ trashed: { from: item.dir } });
          const { name, path: at } = taken.trashed;
          expect(path.dirname(at)).toBe(path.dirname(trash(world)));
          if (item === real) expect(name).toBe("x-2");
          expect(git(at, "status", "--porcelain")).toBe("");
          expect(restoreTrash(world.main, name)).toMatchObject({
            path: item.dir,
            branch: item.branch,
          });
          expect(git(item.dir, "rev-parse", "HEAD")).toBe(item.head);
          expect(git(item.dir, "status", "--porcelain")).toBe("");
        }
      });

test("Given a directory that comes to be at the name a cleanup chose, right before its move, Then the worktree is back in its place, unlocked, and the directory is untouched", () => {
  const world = setup();
  const item = slice(world, "x");
  const { prelude, hit } = gitHook(
    world,
    "worktree move",
    "before",
    `fs.mkdirSync(${JSON.stringify(trash(world))}, { recursive: true }); fs.writeFileSync(${JSON.stringify(path.join(trash(world), "theirs"))}, "");`,
  );
  const { file, out } = taker(world, item, prelude);
  start(world, file);
  expect(existsSync(hit)).toBe(true);
  expect(out()).toEqual({ kept: `${trash(world)} was taken meanwhile` });
  expect(readdirSync(trash(world))).toEqual(["theirs"]);
  expect(trashEntries(world.main)).toEqual([]);
  comesBack(world, item);
});

test("Given two trash entries of one place, When the second is restored while the restore of the first is about to move it, Then the first stays whole in the trash and the second is untouched", () => {
  const world = setup();
  const again = twice(world);
  const { file, out } = taker(world, again);
  start(world, file);
  const baseRestore = job(world, again, "restore", "", "restore-other");
  const other = path.join(world.root, "other.ts");
  writeFileSync(
    other,
    readFileSync(baseRestore, "utf8").replace('"x")', `${JSON.stringify(out().trashed.name)})`),
  );
  const { prelude, hit } = gitHook(world, "worktree move", "before", runScript(other));
  const held = job(world, again, "restore", prelude, "restore-held");
  const run = start(world, held);
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(run.stdout)).toEqual({
    error: `cannot restore x: ${again.dir} was taken meanwhile`,
  });
  expect(git(again.dir, "status", "--porcelain", "--branch")).toBe("## feature/again");
  expect(git(again.dir, "rev-parse", "HEAD")).toBe(again.head);
  expect(trashEntries(world.main)).toMatchObject([{ name: "x", path: trash(world) }]);
  expect(git(trash(world), "status", "--porcelain")).toBe("");
});

test("Given a purge killed while it deleted, and a second one killed while it writes its record, Then a restore says that the tree is not whole and names the commit, and the next purge finishes it", () => {
  const world = setup();
  const item = swept(world);
  const kill = `process.kill(process.pid, "SIGKILL");`;
  start(world, job(world, item, "purge", midway(kill)));
  const cut = `
const write = fs.writeFileSync;
fs.writeFileSync = (file, text, options) => {
  if (!String(text).includes('"purging"')) return write(file, text, options);
  write(file, String(text).slice(0, 9), options);
  ${kill}
};`;
  expect(start(world, job(world, item, "purge", cut)).status).not.toBe(0);
  expect(restoreTrash(world.main, "x")).toEqual({
    error: `the purge of x was cut short, so its files are not whole; its commit is ${item.head} (git branch <name> ${item.head})`,
  });
  expect(purgeTrash(world.main, 14, world.env)).toMatchObject({ purged: [{ name: "x" }] });
});

/** The note of a restore that finds `names` missing, `total` in all. */
const missingNote = (item: Slice, total: string, names: string) =>
  `${total} missing (${names}); git -C ${process.platform === "win32" ? `'${item.dir}'` : item.dir} checkout-index --all --index --quiet brings back what is missing and changes no other file (it exits 1 when it left an edited file alone). Files that git does not track may be gone too.`;

const RECORD = "workit-trashed.json";
const RECORDS: Record<string, (file: string) => void> = {
  "no record, as 3.2.1 leaves it": (file) => rmSync(file),
  "a record that names no purge": (file) =>
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ purging: false }),
  "a cut record": (file) => writeFileSync(file, '{"dir":12'),
};

for (const [what, record] of Object.entries(RECORDS))
  test(`Given a half-deleted trash entry with ${what}, Then a restore gives it back, first names what is missing, and its command brings back only that`, () => {
    const world = setup();
    const dir = added(world, "x");
    for (const name of ["a", "b", "c", "d", "edited", "hidden"]) put(dir, `${name}.txt`);
    commit(dir, "x.txt");
    const item = land(world, dir, "x");
    git(world.main, "fetch", "-q", "origin");
    expect(sweep(world).removed).toEqual([dir]);
    record(path.join(gitDir(trash(world)), RECORD));
    for (const name of ["a", "b", "c", "d"]) rmSync(path.join(trash(world), `${name}.txt`));
    expect(restoreTrash(world.main, "x")).toEqual({
      path: dir,
      branch: "feature/x",
      missing: 4,
      notes: [missingNote(item, "4 tracked files", "a.txt, b.txt, c.txt, ...")],
    });
    expect(existsSync(path.join(dir, "a.txt"))).toBe(false);
    put(dir, "edited.txt", "mine\n");
    git(dir, "update-index", "--assume-unchanged", "hidden.txt");
    put(dir, "hidden.txt", "mine too\n");
    const back = spawnSync("git", ["-C", dir, "checkout-index", "--all", "--index", "--quiet"], {
      timeout: 30_000,
    });
    expect(back.status).toBe(1);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("x\n");
    expect(git(dir, "status", "--porcelain")).toBe("M edited.txt");
    for (const [name, text] of [
      ["edited", "mine\n"],
      ["hidden", "mine too\n"],
    ])
      expect(readFileSync(path.join(dir, `${name}.txt`), "utf8")).toBe(text);
  });

// OS barrier: tests POSIX `sh -c` quoting of `$(...)` and apostrophes; Windows emits PowerShell quoting and has no `/bin/sh`.
test.skipIf(process.platform === "win32")(
  "Given a half-deleted trash entry whose directory name has a space, an apostrophe and a command, When the printed command runs in a shell, Then the files are back and nothing else ran",
  () => {
    const world = setup();
    const name = "a b'c $(touch PWNED)";
    const dir = path.join(managedWorktreeRoot(world.env), "proj", name);
    mkdirSync(path.dirname(dir), { recursive: true });
    git(world.main, "worktree", "add", "-q", "-b", "feature/x", dir, "main");
    commit(dir, "x.txt");
    land(world, dir, "x");
    git(world.main, "fetch", "-q", "origin");
    expect(sweep(world).removed).toEqual([dir]);
    rmSync(path.join(path.dirname(trash(world)), name, "x.txt"));
    const back = restoreTrash(world.main, name);
    if ("error" in back) throw new Error(back.error);
    const command = /; (git -C .+ --quiet) brings back/u.exec(back.notes[0])?.[1] ?? "";
    const cwd = path.join(world.root, "empty");
    mkdirSync(cwd);
    const run = spawnSync("sh", ["-c", command], { cwd, encoding: "utf8", timeout: 30_000 });
    expect(run.status, `${command}: ${run.stderr}`).toBe(0);
    expect(readFileSync(path.join(dir, "x.txt"), "utf8")).toBe("x.txt\n");
    expect(readdirSync(cwd)).toEqual([]);
    expect(git(dir, "status", "--porcelain")).toBe("");
    const all = readdirSync(world.root, { recursive: true, encoding: "utf8" });
    expect(all.filter((file) => path.basename(file) === "PWNED")).toEqual([]);
  },
);

test("Given a cut record and a sparse checkout with a skip-worktree file that the user deleted, Then a restore brings it back without a word", () => {
  const world = setup();
  const dir = added(world, "x");
  for (const file of ["in/a.txt", "out/b.txt", "in/flagged.txt"]) put(dir, file);
  commit(dir, "x.txt");
  land(world, dir, "x");
  git(dir, "sparse-checkout", "set", "in");
  git(dir, "update-index", "--skip-worktree", "in/flagged.txt");
  rmSync(path.join(dir, "in/flagged.txt"));
  expect(existsSync(path.join(dir, "out/b.txt"))).toBe(false);
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([dir]);
  writeFileSync(path.join(gitDir(trash(world)), RECORD), '{"dir":12');
  expect(restoreTrash(world.main, "x")).toEqual({ path: dir, branch: "feature/x", notes: [] });
});

test.skipIf(process.platform !== "linux")(
  "Given a cut record and a file name that is not UTF-8, Then a restore is silent while the file is there and counts it when it is not",
  () => {
    for (const gone of [false, true]) {
      const world = setup();
      const dir = added(world, "x");
      const name = (at: string) =>
        Buffer.concat([Buffer.from(`${at}/caf`), Buffer.from([0xe9]), Buffer.from(".txt")]);
      writeFileSync(name(dir), "x\n");
      commit(dir, "x.txt");
      const item = land(world, dir, "x");
      git(world.main, "fetch", "-q", "origin");
      expect(sweep(world).removed).toEqual([dir]);
      writeFileSync(path.join(gitDir(trash(world)), RECORD), '{"dir":12');
      if (gone) rmSync(name(trash(world)));
      expect(restoreTrash(world.main, "x")).toEqual({
        path: dir,
        branch: "feature/x",
        ...(gone ? { missing: 1 } : {}),
        notes: gone ? [missingNote(item, "1 tracked file", "caf\uFFFD.txt")] : [],
      });
    }
  },
);

test("Given a tracked file that the user deleted, hidden from git, before the cleanup, Then a restore names it and does not bring it back", () => {
  const world = setup();
  const item = slice(world, "x");
  git(item.dir, "update-index", "--assume-unchanged", "x.txt");
  rmSync(path.join(item.dir, "x.txt"));
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([item.dir]);
  expect(restoreTrash(world.main, "x")).toMatchObject({
    path: item.dir,
    missing: 1,
    notes: [missingNote(item, "1 tracked file", "x.txt")],
  });
  expect(existsSync(path.join(item.dir, "x.txt"))).toBe(false);
});

test("Given a trash entry whose .git file is gone, Then a restore is refused with its commit and moves nothing", () => {
  const world = setup();
  const item = swept(world);
  rmSync(path.join(trash(world), ".git"));
  expect(restoreTrash(world.main, "x")).toEqual({
    error: `${trash(world)} has no .git file, so git cannot restore it; its commit is ${item.head} (git branch <name> ${item.head})`,
  });
  expect(existsSync(item.dir)).toBe(false);
  expect(existsSync(path.join(trash(world), "x.txt"))).toBe(true);
});
