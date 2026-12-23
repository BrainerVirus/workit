// A cleanup, a purge and a restore of one worktree exclude each other, and what
// one of them leaves when it is killed the next one takes over. Each case stops
// a real process at one step and there runs the restore, or kills it.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  managedWorktreeRoot,
  purgeTrash,
  restoreTrash,
  sweepBranches,
  trashEntries,
} from "@/packages/workit-core/src/core/cleanup";
import { localLockHost } from "@/packages/workit-core/src/core/store-lock";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  actor,
  git,
  gitDir,
  merged,
  put,
  reset,
  setup,
  slice,
  sweep,
  type Slice,
  type World,
} from "./cleanup-world";

setDefaultTimeout(spawnHeavyTimeout());
afterEach(reset);

const SOURCE = path.resolve(import.meta.dir, "../../packages/workit-core/src/core/cleanup.ts");
const trash = (world: World) => path.join(managedWorktreeRoot(world.env), "proj", ".trash", "x");

/** A script that runs `op` in a process of its own; \`prelude\` runs first. */
const job = (world: World, item: Slice, op: string, prelude = "") => {
  const file = path.join(world.root, `${op}.ts`);
  const main = JSON.stringify(world.main);
  const run = {
    sweep: `core.sweepWorktrees(${main}, { apply: true, actor })`,
    merge: `await core.cleanupAfterMerge(${main}, "feature/x", ${JSON.stringify(item.head)}, { actor, trigger: "pr merge" })`,
    restore: `core.restoreTrash(${main}, "x")`,
    purge: `core.purgeTrash(${main}, -1)`,
    "sweep-branch": `core.sweepBranches(${main}, { apply: true, actor, forge: null })`,
    "restore-branch": `core.restoreTrash(${main}, "feature/x")`,
  }[op];
  writeFileSync(
    file,
    `import fs from "node:fs";
import { spawnSync } from "node:child_process";
import * as core from ${JSON.stringify(SOURCE)};
const actor = ${JSON.stringify(actor)};
${prelude}
console.log(JSON.stringify(${run}));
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

/** A \`git\` that, at the first command that matches, runs \`then\` before or after it. */
const shim = (world: World, match: string, when: "before" | "after", then: string) => {
  const dir = path.join(world.root, "shim");
  mkdirSync(dir);
  const act = `if [ -n "$hit" ]; then : > "${dir}/hit"; PATH="${process.env.PATH}"; ${then}; fi`;
  writeFileSync(
    path.join(dir, "git"),
    `#!/bin/sh
real="${process.env.PATH}"
hit=
case "$*" in *"${match}"*) [ -e "${dir}/hit" ] || hit=1 ;; esac
${when === "before" ? act : ""}
PATH="$real" git "$@"
code=$?
${when === "after" ? act : ""}
exit $code
`,
  );
  chmodSync(path.join(dir, "git"), 0o755);
  return { PATH: `${dir}${path.delimiter}${process.env.PATH}`, hit: path.join(dir, "hit") };
};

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
  { op: "sweep", match: "branch -D" },
  { op: "merge", match: "update-ref refs/workit/trash" },
  { op: "merge", match: "update-ref -d refs/heads" },
] as const;

for (const { op, match } of STEPS)
  for (const when of ["before", "after"] as const) {
    test.skipIf(process.platform === "win32")(
      `Given a ${op} that is ${when} its \`git ${match}\`, When a restore runs right then, Then nothing is lost`,
      () => {
        const world = setup();
        const item = slice(world, "x");
        git(world.main, "fetch", "-q", "origin");
        const restore = job(world, item, "restore");
        const log = path.join(world.root, "restore.log");
        const { PATH, hit } = shim(
          world,
          match,
          when,
          `"${process.execPath}" "${restore}" > "${log}" 2>&1`,
        );
        const run = start(world, job(world, item, op), { PATH });
        expect(run.status, run.stderr).toBe(0);
        expect(existsSync(hit)).toBe(true);
        expect(readFileSync(log, "utf8")).toMatch(
          /is working on it \(pid \d+\); try again|"path":/u,
        );
        comesBack(world, item);
      },
    );

    test.skipIf(process.platform === "win32")(
      `Given a ${op} killed ${when} its \`git ${match}\`, Then a restore brings the worktree back; so it does after one more cleanup`,
      async () => {
        for (const again of [false, true]) {
          const world = setup();
          const item = slice(world, "x");
          git(world.main, "fetch", "-q", "origin");
          const { PATH, hit } = shim(world, match, when, "kill -9 $PPID; exit 1");
          expect(start(world, job(world, item, op), { PATH }).signal).toBe("SIGKILL");
          expect(existsSync(hit)).toBe(true);
          if (again) {
            sweep(world);
            sweepBranches(world.main, { apply: true, actor, forge: null });
            await merged(world, item, world.main);
          }
          comesBack(world, item);
        }
      },
    );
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

/** The merged branch alone: its worktree is purged and the branch made again, so there is no trash entry to claim. */
const branchOnly = () => {
  const world = setup();
  const item = swept(world);
  expect(purgeTrash(world.main, -1, world.env)).toMatchObject({ purged: [{ name: "x" }] });
  expect(trashEntries(world.main)).toEqual([]);
  git(world.main, "branch", "feature/x", item.head);
  return { world, item };
};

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
  readdirSync(path.join(world.main, ".git")).filter((name) => name.startsWith("workit-"));

const BRANCH_STEPS = [
  { op: "sweep-branch", match: "update-ref refs/workit/trash", when: "before" },
  { op: "sweep-branch", match: "branch -D", when: "before" },
  { op: "sweep-branch", match: "branch -D", when: "after" },
  { op: "merge", match: "update-ref refs/workit/trash", when: "before" },
  { op: "merge", match: "update-ref -d refs/heads", when: "before" },
  { op: "merge", match: "update-ref -d refs/heads", when: "after" },
  { op: "purge", match: "update-ref -d refs/workit/trash", when: "before" },
  { op: "purge", match: "update-ref -d refs/workit/trash", when: "after" },
  { op: "restore-branch", match: "update-ref refs/heads", when: "before" },
  { op: "restore-branch", match: "update-ref refs/heads", when: "after" },
  { op: "restore-branch", match: "update-ref -d refs/workit/trash", when: "after" },
] as const;

/** Before a purge or a restore of the branch, a sweep has deleted it. */
const readyFor = (op: string) => {
  const { world, item } = branchOnly();
  if (op === "purge" || op === "restore-branch")
    expect(sweepBranches(world.main, { apply: true, actor, forge: null }).deleted).toEqual([
      "feature/x",
    ]);
  return { world, item };
};

for (const { op, match, when } of BRANCH_STEPS) {
  test.skipIf(process.platform === "win32")(
    `Given a branch without a worktree and a ${op} held ${when} its \`git ${match}\`, When a sweep, a merge, a purge or a restore runs right then, Then a ref holds its commit and a restored branch stays`,
    () => {
      for (const others of [
        ["sweep-branch", "restore-branch"],
        ["merge", "restore-branch"],
        ["purge"],
      ]) {
        const { world, item } = readyFor(op);
        const logs = others.map((other) => path.join(world.root, `${other}.log`));
        const { PATH, hit } = shim(
          world,
          match,
          when,
          others
            .map(
              (other, at) =>
                `"${process.execPath}" "${job(world, item, other)}" > "${logs[at]}" 2>&1`,
            )
            .join("; "),
        );
        const run = start(world, job(world, item, op), { PATH });
        expect(run.status, run.stderr).toBe(0);
        expect(existsSync(hit)).toBe(true);
        const between = logs.map((log) => JSON.parse(readFileSync(log, "utf8")));
        const restored = between.at(-1)?.branch === "feature/x" || op === "restore-branch";
        const order = `${op} held, then ${others.join(" and ")}: ${JSON.stringify(between)}`;
        const held = holders(world, item);
        if (restored) expect(held, order).toContain("refs/heads/feature/x");
        // A purge the user runs on a deleted branch is the one that may let its commit go.
        else if (op !== "purge") expect(held, order).not.toEqual([]);
        expect(claimsLeft(world), order).toEqual([]);
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    `Given a branch without a worktree and a ${op} killed ${when} its \`git ${match}\`, Then the next cleanup goes on, a restore works, and no claim is left`,
    async () => {
      for (const next of ["restore", "merge"] as const) {
        const { world, item } = readyFor(op);
        const { PATH, hit } = shim(world, match, when, "kill -9 $PPID; exit 1");
        expect(start(world, job(world, item, op), { PATH }).signal).toBe("SIGKILL");
        expect(existsSync(hit)).toBe(true);
        expect(claimsLeft(world)).toHaveLength(1);
        expect(git(world.main, "for-each-ref")).not.toContain("workit-branch");
        expect(git(world.main, "worktree", "list").split("\n")).toHaveLength(1);
        const there = holders(world, item).includes("refs/heads/feature/x");
        if (next === "merge")
          expect((await merged(world, item, world.main)).branchDeleted).toBe(there);
        if (op === "purge" && when === "after") expect(holders(world, item)).toEqual([]);
        else {
          if (holders(world, item).some((ref) => ref.startsWith("refs/workit/")))
            expect(restoreTrash(world.main, "feature/x")).toMatchObject({ branch: "feature/x" });
          expect(holders(world, item)).toContain("refs/heads/feature/x");
        }
        // A restore clears the claim of its own branch; the next cleanup every dead one.
        if (next === "restore") sweepBranches(world.main, { apply: true, actor, forge: null });
        expect(claimsLeft(world)).toEqual([]);
      }
    },
  );
}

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
