// The command that a kept slice names ends it, whatever became of its worktree,
// branch or plan file, and no cleanup deletes notes for good on its own (#1540).
import "@/test/shared/state-isolation";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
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
import { openSlicesCheck } from "@/packages/workit-cli/src/admin/doctor";
import { main } from "@/packages/workit-cli/src/main";
import { sweepBranches } from "@/packages/workit-core/src/core/cleanup";
import { runAutoGc } from "@/packages/workit-core/src/core/cleanup-auto";
import { sweepScratch, writeScratchOwner } from "@/packages/workit-core/src/core/cleanup-scratch";
import {
  purgeScratches,
  restoreScratch,
  trashedScratches,
  trashScratch,
} from "@/packages/workit-core/src/core/scratch-trash";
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
  expect(released.out).toContain("workit gc --restore scratch:x");
  expect(existsSync(scratchOf("x"))).toBe(false);
  expect(branchSweep().deleted).toEqual(["feature/x"]);
  expect(await cli("gc", "--restore", "scratch:x")).toMatchObject({ code: 0 });
  expect(note("x")).toBe("what I found\n");
});

test("Given a worktree deleted by hand that is no open slice's, When the cleanup runs, Then its notes go to the trash and the notice names what brings them back", async () => {
  const dir = await create("x");
  commit(dir, "x.txt");
  git(world.main, "merge", "-q", "--ff-only", "feature/x");
  git(world.main, "push", "-q", "origin", "main");
  rmSync(dir, { recursive: true, force: true });
  const { summary } = runAutoGc(world.main, { actor, env: world.env, force: true });
  expect(existsSync(scratchOf("x"))).toBe(false);
  expect(summary).toContain("trashed 1 scratch dir");
  expect(summary).toContain("workit gc --restore scratch:x");
  expect((await cli("gc", "--trash")).out).toContain("scratch:x: trashed");
  expect(await cli("gc", "--restore", "scratch:x")).toMatchObject({ code: 0 });
  expect(note("x")).toBe("what I found\n");
  // It is not taken right back.
  expect(sweepScratch(world.main, { apply: true, env: world.env }).removed).toEqual([]);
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
  // The clock moves, not the stamp: whether this machine was up then is no part of it.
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

test("Given open slices nobody used for 14 days, When doctor runs, Then one line counts them and names what ends each; a younger one is not told", async () => {
  const dirs = [];
  for (const name of ["a", "b", "c", "d"]) dirs.push(await create(name));
  expect(openSlicesCheck(world.main)).toBeNull();
  for (const dir of dirs) old(dir, 15);
  old(dirs[3], 13);
  const said = openSlicesCheck(world.main);
  expect(said).toMatchObject({ id: "open_slices", status: "warn" });
  expect(said?.detail).toContain("3 open fan-out slices have worktrees");
  expect(said?.fix).toContain(releaseOf("a"));
  expect(said?.fix).not.toContain(releaseOf("d"));
  for (const name of ["a", "b", "c"])
    expect((await cli(...releaseOf(name).split(" ").slice(1))).code).toBe(0);
  expect(openSlicesCheck(world.main)).toBeNull();
});

test("Given scratch dirs whose session ended, When the cleanup runs, Then those with something in them go to the trash, each under a name of its own, and an empty one for good", () => {
  const at = Date.now() - 5 * 60 * 60 * 1000;
  const make = (place: string, file: string | null) => {
    const dir = path.join(world.state, "scratch", place);
    mkdirSync(dir, { recursive: true });
    if (file) writeFileSync(path.join(dir, file), "text\n");
    writeScratchOwner(dir, { session: "ended", now: at });
    for (const name of readdirSync(dir)) utimesSync(path.join(dir, name), at / 1000, at / 1000);
    utimesSync(dir, at / 1000, at / 1000);
    return dir;
  };
  const [one, two] = [make("proj/same", "1.md"), make("else/same", "2.md")];
  const empty = make("proj/empty", null);
  const swept = sweepScratch(world.main, { apply: true, env: world.env });
  expect(swept.removed.toSorted()).toEqual([one, two, empty].toSorted());
  const trash = trashedScratches(world.env);
  expect(trash.map(({ from }) => from).toSorted()).toEqual([one, two].toSorted());
  for (const { name } of trash) restoreScratch(name, world.env);
  expect(readdirSync(one)).toContain("1.md");
  expect(readdirSync(two)).toContain("2.md");
  expect(trashedScratches(world.env)).toEqual([]);
});

test("Given trashed notes, Then they go for good after 14 days, sooner over the size limit but never on their first day; a taken place is not written over", () => {
  const dir = scratchOf("x");
  const fill = () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "notes.md"), "what I found\n");
  };
  const purge = (days: number, limit?: number) =>
    purgeScratches(world.env, undefined, limit, Date.now() + days * DAY);
  fill();
  const entry = trashScratch(dir, world.env)!;
  fill();
  expect(restoreScratch(entry.name, world.env)).toEqual({
    error: `${dir} is taken; move that away, then restore ${entry.name} again`,
  });
  expect(purge(13)).toEqual([]);
  expect(purge(0.5, 1)).toEqual([]);
  expect(purge(2, 1)).toEqual([entry.name]);
  const again = trashScratch(dir, world.env)!;
  expect(purge(15)).toEqual([again.name]);
  expect(restoreScratch(again.name, world.env)).toBeNull();
});
