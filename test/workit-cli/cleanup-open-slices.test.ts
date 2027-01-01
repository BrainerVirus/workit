// The command that a kept slice names ends it, whatever became of its worktree,
// branch or plan file, and no cleanup deletes notes unasked (#1540).
import "@/test/shared/state-isolation";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { sweepBranches } from "@/packages/workit-core/src/core/cleanup";
import { runAutoGc } from "@/packages/workit-core/src/core/cleanup-auto";
import { sweepScratch, writeScratchOwner } from "@/packages/workit-core/src/core/cleanup-scratch";
import { stampActivity } from "@/packages/workit-core/src/core/procs-activity";
import { activityFile } from "@/packages/workit-core/src/core/procs-stamp";
import { recordHelperStarted } from "@/packages/workit-core/src/hooks/helper-runs";
import { stackFileName } from "@/packages/workit-core/src/stack";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  actor,
  branches,
  commit,
  forgeClone,
  git,
  gitDir,
  reset,
  setup,
  sweep,
  type World,
} from "@/test/workit-core/cleanup-world";

setDefaultTimeout(spawnHeavyTimeout());

const DAY = 24 * 60 * 60 * 1000;
let world: World;
const saved = { state: process.env.WORKIT_STATE_DIR, session: process.env.WORKIT_SESSION_ID };
beforeEach(() => {
  world = setup();
  process.env.WORKIT_STATE_DIR = world.state;
  process.env.WORKIT_SESSION_ID = "lead-9";
});
afterEach(() => {
  process.env.WORKIT_STATE_DIR = saved.state;
  if (saved.session === undefined) delete process.env.WORKIT_SESSION_ID;
  else process.env.WORKIT_SESSION_ID = saved.session;
  reset();
});

/** `workit <args>` in the main checkout. */
const cli = async (...args: string[]) => {
  let out = "";
  const write = (text: string) => void (out += text);
  const env = { ...process.env, WORKIT_STATE_DIR: world.state };
  const code = await main(args, {
    cwd: world.main,
    env,
    json: false,
    stdout: write,
    stderr: write,
  });
  return { code, out };
};
const scratchOf = (name: string) => path.join(world.state, "scratch", "proj", name);
const treeOf = (name: string) => path.join(world.state, "worktrees", "proj", name);
const planFile = (name: string) =>
  path.join(
    git(world.main, "rev-parse", "--absolute-git-dir"),
    "workit",
    "fanouts",
    stackFileName(name),
  );
/** A slice as `workit fanout worktree create` makes it, with a note of its worker. */
const create = async (name: string) => {
  const made = await cli("fanout", "worktree", "create", name, "--branch", `feature/${name}`);
  expect(made).toMatchObject({ code: 0 });
  writeFileSync(path.join(scratchOf(name), "notes.md"), "what I found\n");
  return treeOf(name);
};
const note = (name: string) => readFileSync(path.join(scratchOf(name), "notes.md"), "utf8");
const old = (dir: string, days: number) => {
  const then = new Date(Date.now() - days * DAY);
  for (const file of ["HEAD", path.join("logs", "HEAD")])
    utimesSync(path.join(gitDir(dir), file), then, then);
};
const branchSweep = (days = 2) =>
  sweepBranches(world.main, { apply: true, actor, forge: null, now: Date.now() + days * DAY });
const releaseOf = (name: string) => `workit fanout worktree release ${name} --name ${name}`;
/** Run the command that `reason` names. */
const obey = (reason: string) => {
  const command = /workit (fanout worktree release \S+ --name \S+) ends it/u.exec(reason)?.[1];
  expect(command).toBeString();
  return cli(...command!.split(" "));
};

test("Given an open slice whose worktree was deleted by hand, When the automatic cleanup runs, Then its notes stay, and the command it names ends the slice", async () => {
  const dir = await create("x");
  rmSync(dir, { recursive: true, force: true });
  runAutoGc(world.main, { actor, env: world.env, force: true });
  expect(note("x")).toBe("what I found\n");
  const kept = branchSweep().kept.find(({ name }) => name === "feature/x");
  expect(kept?.reason).toContain(releaseOf("x"));

  const released = await obey(kept!.reason);
  expect(released.code).toBe(0);
  expect(released.out).toContain("was gone already");
  expect(released.out).toContain(`kept worker scratch ${scratchOf("x")}`);
  expect(released.out).not.toContain("removed scratch");
  expect(note("x")).toBe("what I found\n");
  expect(branchSweep().deleted).toEqual(["feature/x"]);
});

test("Given a worktree deleted by hand that is no open slice's, When a cleanup runs, Then its notes stay in place and the output names them", async () => {
  const dir = await create("x");
  commit(dir, "x.txt");
  git(world.main, "merge", "-q", "--ff-only", "feature/x");
  git(world.main, "push", "-q", "origin", "main");
  // Its session ended hours ago.
  const at = (Date.now() - 5 * 60 * 60 * 1000) / 1000;
  writeScratchOwner(scratchOf("x"), { session: "ended", repo: world.main, now: at * 1000 });
  for (const file of [...readdirSync(scratchOf("x")), "."])
    utimesSync(path.join(scratchOf("x"), file), at, at);
  const before = readFileSync(path.join(scratchOf("x"), "notes.md"));
  rmSync(dir, { recursive: true, force: true });
  const swept = sweep(world);
  expect(swept.removed).toEqual([dir]);
  expect(swept.removedScratch).toEqual([]);
  expect(swept.notes).toEqual([
    `kept worker scratch ${scratchOf("x")}: its worktree is gone; workit gc --scratch lists it`,
  ]);
  expect(await cli("gc", "--auto", "--force")).toMatchObject({ code: 0 });
  expect(readFileSync(path.join(scratchOf("x"), "notes.md"))).toEqual(before);
});

test("Given a branch with only a merge of the trunk, When its slice is released, Then no cleanup holds the branch any more", async () => {
  const dir = await create("x");
  const clone = forgeClone(world);
  commit(clone, "trunk.txt");
  git(clone, "push", "-q", "origin", "main");
  git(world.main, "fetch", "-q", "origin");
  git(dir, "merge", "-q", "--no-ff", "origin/main");
  expect((await cli("fanout", "worktree", "release", "x", "--name", "x")).code).toBe(0);
  expect(branchSweep().deleted).toEqual(["feature/x"]);
});

test("Given an open slice whose branch has another name now, Then the cleanup keeps its worktree, and the command it names ends it", async () => {
  const dir = await create("x");
  git(dir, "branch", "-m", "feature/other");
  old(dir, 2);
  const [kept] = sweep(world).kept;
  expect(kept).toMatchObject({ path: dir, branch: "feature/other" });
  expect((await obey(kept.reason)).code).toBe(0);
  expect(existsSync(dir)).toBe(false);
  expect(branches(world)).toContain("feature/other");
});

for (const { name, spoil } of [
  { name: "broken", spoil: (file: string) => writeFileSync(file, "{ no plan") },
  { name: "missing", spoil: (file: string) => rmSync(file) },
])
  test(`Given an open slice whose plan file is ${name}, Then its worktree, branch and notes stay, the reason says why, and the command it names ends it`, async () => {
    const dir = await create("x");
    old(dir, 2);
    spoil(planFile("x"));
    const [kept] = sweep(world).kept;
    expect(kept.reason).toContain("the plan x is gone or cannot be read");
    expect(note("x")).toBe("what I found\n");
    git(dir, "switch", "-q", "--detach");
    expect(branchSweep().deleted).toEqual([]);
    git(dir, "switch", "-q", "feature/x");
    expect((await obey(kept.reason)).code).toBe(0);
    expect(existsSync(dir)).toBe(false);
    expect(branchSweep().deleted).toEqual(["feature/x"]);
  });

test("Given a plan file that is broken, Then a worktree no ledger row names stays too, with the command that writes the plan again", () => {
  const file = planFile("wave");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{ no plan");
  const dir = treeOf("byhand");
  mkdirSync(path.dirname(dir), { recursive: true });
  git(world.main, "worktree", "add", "-q", "-b", "feature/byhand", dir, "main");
  old(dir, 2);
  expect(sweep(world).kept[0]?.reason).toContain("workit fanout plan <plan.json> --name wave");
  rmSync(file);
  expect(sweep(world).removed).toEqual([dir]);
});

/** A detached worktree in Workit's own place, as a reviewer has one, two days old. */
const review = async (name: string) => {
  // Hooks write only where Workit has a store already.
  await create("other");
  const dir = treeOf(name);
  git(world.main, "worktree", "add", "-q", "--detach", dir, "main");
  mkdirSync(path.join(dir, ".workit-scratch"));
  writeFileSync(path.join(dir, ".workit-scratch", "findings.md"), "one finding\n");
  return dir;
};
const run = (worktree: string) => ({
  host: "opencode" as const,
  lead: "lead-9",
  helper: "helper-9",
  branch: null,
  worktree,
});

test("Given a detached worktree, Then it stays its first day and as long as a helper is at work in it; its own notes go to the trash with it and come back", async () => {
  const dir = await review("review");
  expect(sweep(world).removed).toEqual([]);
  old(dir, 2);
  expect(recordHelperStarted(world.main, run(dir))).toBe(true);
  const says = (busy: boolean) =>
    stampActivity(world.env, { session: "lead-9", agent: "helper-9", busy, pid: process.pid });
  says(true);
  expect(sweep(world).kept).toContainEqual({
    path: dir,
    branch: null,
    reason: "a helper is at work in it (helper-9)",
  });
  says(false);
  expect(sweep(world).removed).toEqual([dir]);
  expect(await cli("gc", "--restore", "review")).toMatchObject({ code: 0 });
  expect(readFileSync(path.join(dir, ".workit-scratch", "findings.md"), "utf8")).toBe(
    "one finding\n",
  );
});

test("Given a helper that last said 13 hours ago that it is busy, Then it holds nothing; 11 hours ago, it does", async () => {
  const dir = await review("review");
  old(dir, 2);
  recordHelperStarted(world.main, run(dir));
  stampActivity(world.env, { session: "lead-9", agent: "helper-9", busy: true, pid: process.pid });
  // The clock moves, not the stamp: this machine may be up for minutes only.
  const { helperHold } = await import("@/packages/workit-core/src/core/cleanup-new-work");
  const hold = (hours: number) =>
    helperHold(dir, {
      env: world.env,
      session: null,
      now: Date.now() + hours * 60 * 60 * 1000,
      repo: world.main,
    });
  expect(existsSync(activityFile(world.env, "lead-9", "helper-9"))).toBe(true);
  expect(hold(11)).toBe("a helper is at work in it (helper-9)");
  expect(hold(13)).toBeNull();
});

test("Given a ledger nobody can read, Then a worktree, a branch and notes that may be a slice's stay", async () => {
  const { helperHold, sliceFacts } =
    await import("@/packages/workit-core/src/core/cleanup-new-work");
  const dir = await create("x");
  const file = path.join(gitDir(world.main), "workit", "ledger", "ledger.jsonl");
  renameSync(file, `${file}.old`);
  // A directory in its place: root reads a file whatever its mode says.
  mkdirSync(file);
  const reason = expect.stringContaining("the ledger cannot be read");
  const use = { env: world.env, session: null, now: Date.now(), repo: world.main };
  expect(helperHold(dir, use)).toEqual(reason);
  const facts = sliceFacts(world.main);
  expect(facts.hold({ branch: "feature/x", worktree: null })).toEqual(reason);
  expect(facts.hold({ branch: null, worktree: dir, isGone: true })).toEqual(reason);
});

test("Given a merge of the trunk an hour ago in a worktree made two days ago, Then it was used today", async () => {
  const dir = await create("x");
  await cli("fanout", "worktree", "release", "x", "--name", "x");
  git(world.main, "worktree", "add", "-q", dir, "feature/x");
  const clone = forgeClone(world);
  commit(clone, "trunk.txt");
  git(clone, "push", "-q", "origin", "main");
  git(world.main, "fetch", "-q", "origin");
  git(dir, "merge", "-q", "--ff-only", "origin/main");
  // Git writes HEAD itself only on a checkout, the log of it on every move.
  const then = new Date(Date.now() - 2 * DAY);
  utimesSync(path.join(gitDir(dir), "HEAD"), then, then);
  expect(sweep(world).kept).toEqual([
    {
      path: dir,
      branch: "feature/x",
      reason: "no commits of its own and used in the last 24 hours",
    },
  ]);
  old(dir, 2);
  expect(sweep(world).removed).toEqual([dir]);
});

/** Ways to make a commit on a branch that git's log names in another way than a plain `commit:`. */
const MADE: Record<string, (dir: string, other: string) => void> = {
  "commit (amend)": (dir) => {
    commit(dir, "x.txt");
    git(dir, "commit", "-q", "--amend", "-m", "better");
  },
  "cherry-pick": (dir, other) => void git(dir, "cherry-pick", other),
  "commit (cherry-pick)": (dir, other) => {
    git(dir, "cherry-pick", "--no-commit", other);
    // As after a conflict that somebody solved.
    writeFileSync(path.join(gitDir(dir), "CHERRY_PICK_HEAD"), `${other}\n`);
    git(dir, "commit", "-q", "-m", "picked");
  },
  revert: (dir) => void git(dir, "revert", "--no-edit", "HEAD"),
  am: (dir, other) => {
    const patch = path.join(world.root, "one.patch");
    writeFileSync(patch, `${git(dir, "format-patch", "--stdout", "-1", other)}\n`);
    git(dir, "am", "-q", patch);
  },
};
for (const [how, make] of Object.entries(MADE))
  test(`Given a branch whose only work git logs as "${how}", When it is on the trunk, Then it is finished work and goes at once`, () => {
    git(world.main, "switch", "-q", "-c", "feature/source");
    const other = commit(world.main, "other.txt");
    git(world.main, "switch", "-q", "main");
    const dir = treeOf("x");
    mkdirSync(path.dirname(dir), { recursive: true });
    git(world.main, "worktree", "add", "-q", "-b", "feature/x", dir, "main");
    make(dir, other);
    expect(git(dir, "log", "-g", "-n", "1", "--format=%gs", "feature/x")).toStartWith(`${how}:`);
    git(world.main, "merge", "-q", "--no-ff", "-m", "merge x", "feature/x");
    git(world.main, "push", "-q", "origin", "main");
    expect(sweep(world).removed).toEqual([dir]);
  });

test("Given a new branch x cut from origin/feature/x, which is gone since, Then it is new: only its full name makes a remote branch its own", () => {
  git(world.main, "push", "-q", "origin", "main:feature/x");
  git(world.main, "fetch", "-q", "origin");
  git(world.main, "branch", "-q", "--track", "x", "origin/feature/x");
  git(world.main, "push", "-q", "origin", "--delete", "feature/x");
  git(world.main, "fetch", "-q", "--prune", "origin");
  expect(sweep(world).deletedBranches).toEqual([]);
  expect(branches(world)).toContain("x");
});

/** A scratch dir of a session that ended five hours ago. */
const ended = (name: string, file: string | null) => {
  const dir = path.join(world.state, "scratch", "proj", name);
  mkdirSync(dir, { recursive: true });
  if (file) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), "text\n");
  }
  const at = Date.now() - 5 * 60 * 60 * 1000;
  writeScratchOwner(dir, { session: "ended", now: at });
  for (const entry of [...readdirSync(dir, { recursive: true }).map(String), "."])
    utimesSync(path.join(dir, entry), at / 1000, at / 1000);
  return dir;
};

test("Given scratch dirs whose session ended, When a cleanup runs, Then an empty one goes, and one with content stays until nobody used it for 7 days, also by hand", () => {
  const [full, empty] = [ended("full", "deep/1.md"), ended("empty", null)];
  const auto = sweepScratch(world.main, { apply: true, automatic: true, env: world.env });
  expect(auto.removed).toEqual([empty]);
  expect(auto.toPack).toEqual([]);
  expect(auto.entries.find((entry) => entry.path === full)).toMatchObject({
    action: "keep",
    reason: expect.stringContaining("used in the last 7 days"),
  });

  const again = ended("empty", null);
  const byHand = sweepScratch(world.main, { apply: true, env: world.env });
  expect(byHand.removed).toEqual([again]);
  const now = Date.now() + 8 * 24 * 60 * 60 * 1000;
  expect(sweepScratch(world.main, { apply: true, env: world.env, now }).toPack).toEqual([full]);
  expect(readFileSync(path.join(full, "deep", "1.md"), "utf8")).toBe("text\n");
});

// Windows has no such mode, and root may delete there.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given an empty scratch dir that can go only in part, Then it is named, keeps its owner file, and the next one still goes",
  () => {
    const [stuck, next] = [ended("a-stuck", null), ended("b-next", null)];
    mkdirSync(path.join(stuck, "locked", "inner"), { recursive: true });
    chmodSync(path.join(stuck, "locked"), 0o500);
    try {
      const now = Date.now() + 60 * 60 * 1000;
      const swept = sweepScratch(world.main, { apply: true, env: world.env, now });
      expect(swept.removed).toEqual([next]);
      expect(existsSync(path.join(stuck, ".workit-owner.json"))).toBe(true);
      expect(swept.entries.find((entry) => entry.path === stuck)).toMatchObject({
        action: "keep",
        reason: expect.stringContaining("could not remove"),
      });
    } finally {
      chmodSync(path.join(stuck, "locked"), 0o700);
    }
  },
);
