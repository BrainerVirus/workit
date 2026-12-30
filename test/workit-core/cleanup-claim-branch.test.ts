// The claim of a branch without a worktree (see cleanup-claim.test.ts): a sweep,
// a merge, a purge and a restore exclude each other, and a restored branch stays.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  cleanupAfterMerge,
  purgeTrash,
  restoreTrash,
  sweepBranches,
} from "@/packages/workit-core/src/core/cleanup";
import { localLockHost } from "@/packages/workit-core/src/core/store-lock";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  backupRef,
  branchOnly,
  claimsLeft,
  expectKilled,
  gitHook,
  holders,
  job,
  KILL_SELF,
  readyFor,
  runScript,
  start,
  sweepBranch,
} from "./cleanup-claim-world";
import {
  actor,
  commit,
  git,
  land,
  merged,
  reset,
  setup,
  slice,
  sweep,
  type World,
} from "./cleanup-world";

// A case here starts up to ten processes one after another: 15.6 s on a loaded runner.
setDefaultTimeout(spawnHeavyTimeout() * 3);
afterEach(reset);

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
