// A branch without a commit of its own is new, never merged (#1540): what it
// took from its base says nothing of work that landed. An open slice and a
// helper at work keep what is theirs, whatever the branch looks like.
import "@/test/shared/state-isolation";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  cwdProbe,
  restoreTrash,
  sweepBranches,
  sweepWorktrees,
} from "@/packages/workit-core/src/core/cleanup";
import { runAutoGc } from "@/packages/workit-core/src/core/cleanup-auto";
import { sweepScratch, writeScratchOwner } from "@/packages/workit-core/src/core/cleanup-scratch";
import { claimLiveSession } from "@/packages/workit-core/src/core/live-session";
import { stampActivity } from "@/packages/workit-core/src/core/procs-activity";
import { activityFile } from "@/packages/workit-core/src/core/procs-stamp";
import { planFanout } from "@/packages/workit-core/src/fanout";
import {
  recordHelperStarted,
  recordHelperStopped,
} from "@/packages/workit-core/src/hooks/helper-runs";
import { appendObserved } from "@/packages/workit-core/src/ledger";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  actor,
  added,
  branches,
  commit,
  forgeClone,
  git,
  gitDir,
  land,
  merged,
  processes,
  reset,
  setup,
  slice,
  sweep,
  type World,
} from "@/test/workit-core/cleanup-world";

setDefaultTimeout(spawnHeavyTimeout());
afterEach(reset);

const DAY = 24 * 60 * 60 * 1000;
const LEAD = "lead-9";
const HELPER = "helper-9";

let trunkCommits = 0;
/** The remote trunk gets a commit, and `dir` takes it in. */
const takeTrunk = (world: World, dir: string, how: string) => {
  const clone = forgeClone(world);
  commit(clone, `trunk-${++trunkCommits}.txt`);
  git(clone, "push", "-q", "origin", "main");
  git(world.main, "fetch", "-q", "origin");
  git(dir, "merge", "-q", how, "origin/main");
};

/** Make the worktree look last used two days ago. */
const unused = (dir: string) => {
  const then = new Date(Date.now() - 2 * DAY);
  for (const file of ["HEAD", path.join("logs", "HEAD")])
    utimesSync(path.join(gitDir(dir), file), then, then);
};

/** Record a fan-out plan with the slice `name`, which works in `dir`. */
const planned = (world: World, name: string, dir: string) => {
  const plan = planFanout(world.main, {
    raw: {
      name: "wave",
      trunk: "main",
      slices: [
        {
          id: name,
          branch: `feature/${name}`,
          worktree: dir,
          tier: "standard",
          reason: "parallel",
          scope: ["src/**"],
          goal: "ship it",
          acceptance: ["it works"],
          verify: ["workit check lint"],
          forbidden: ["no other edits"],
        },
      ],
    },
    name: null,
    trunk: null,
    actor: { host: "cli", session: LEAD, agentId: null },
  });
  expect(plan).toMatchObject({ ok: true });
};
const openReason = (name: string) =>
  `slice ${name} of wave is open and has not landed; workit fanout worktree release ${name} --name wave ends it`;

/** What the host writes when a helper begins on `feature/<name>`: a ledger row and a stamp of its process. */
const helperBegins = (world: World, name: string, pid = process.pid) => {
  const run = { host: "opencode", lead: LEAD, helper: HELPER, branch: `feature/${name}` } as const;
  // A hook makes no store of its own: the worktree's row did.
  const made = {
    type: "fanout.worktree.created",
    actor,
    branch: run.branch,
    path: path.join(world.state, "worktrees", "proj", name),
  };
  expect(appendObserved(world.main, made).ok).toBe(true);
  expect(recordHelperStarted(world.main, run)).toBe(true);
  stampActivity(world.env, { session: LEAD, agent: HELPER, busy: true, pid });
  return {
    idles: () => stampActivity(world.env, { session: LEAD, agent: HELPER, busy: false, pid }),
    stops: () => recordHelperStopped(world.main, run),
  };
};
const HELPER_REASON = `a helper is at work in it (${HELPER})`;

const NEW = [
  { name: "just made", take: null },
  { name: "with only a merge of the trunk", take: "--no-ff" },
  { name: "fast-forwarded to the trunk", take: "--ff-only" },
];

for (const { name, take } of NEW) {
  const made = () => {
    const world = setup();
    const dir = added(world, "new");
    if (take) takeTrunk(world, dir, take);
    return { world, dir };
  };
  const stays = (world: World, dir: string) => {
    const applied = sweep(world);
    expect(applied.removed).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    expect(branches(world)).toContain("feature/new");
    return applied.kept.map(({ reason }) => reason);
  };

  test(`Given a branch ${name} and nobody at work, When the cleanup runs, Then its worktree stays the first day`, () => {
    const { world, dir } = made();
    stays(world, dir);
  });

  test(`Given a branch ${name} of an open slice, unused for two days, Then its worktree, branch and scratch stay`, () => {
    const { world, dir } = made();
    planned(world, "new", dir);
    unused(dir);
    const scratch = path.join(world.state, "scratch", "proj", "new");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(path.join(scratch, "notes.md"), "what I found\n");
    const reasons = stays(world, dir);
    // Git calls a merge commit unmerged by itself.
    if (take !== "--no-ff") expect(reasons).toEqual([openReason("new")]);
    expect(readFileSync(path.join(scratch, "notes.md"), "utf8")).toBe("what I found\n");
  });

  test(`Given a branch ${name}, unused for two days, that a live helper reads in, Then its worktree stays`, () => {
    const { world, dir } = made();
    unused(dir);
    helperBegins(world, "new");
    const reasons = stays(world, dir);
    if (take !== "--no-ff") expect(reasons).toEqual([HELPER_REASON]);
  });
}

test("Given a landed branch with a live helper in its worktree, Then it stays until the helper's run is over", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  const helper = helperBegins(world, "x");
  expect(sweep(world).kept).toEqual([
    { path: item.dir, branch: item.branch, reason: HELPER_REASON },
  ]);
  helper.idles();
  expect(sweep(world).removed).toEqual([item.dir]);
});

test("Given a landed branch whose helper was stopped, or whose host died in the middle of the run, Then it goes", () => {
  const world = setup();
  const stopped = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  helperBegins(world, "x").stops();
  // The stamp of a second before: the stop is the newer word.
  const file = activityFile(world.env, LEAD, HELPER);
  writeFileSync(file, readFileSync(file, "utf8").replace(/\d+\n$/u, `${Date.now() - 1000}\n`));
  expect(sweep(world).removed).toEqual([stopped.dir]);

  const crashed = slice(world, "y");
  git(world.main, "fetch", "-q", "origin");
  // No system has a process with this id.
  helperBegins(world, "y", 2 ** 31 - 2);
  expect(sweep(world).removed).toEqual([crashed.dir]);
});

test("Given a helper that begins after the cleanup judged its worktree, Then the last look keeps it", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  let began = false;
  // The process table is read right after the first look at who is there.
  cwdProbe.list = () => {
    if (!began) helperBegins(world, "x");
    began = true;
    return [];
  };
  const applied = sweep(world);
  expect(began).toBe(true);
  expect(applied.removable.map((entry) => entry.path)).toEqual([item.dir]);
  expect(applied.removed).toEqual([]);
  expect(applied.kept).toEqual([{ path: item.dir, branch: item.branch, reason: HELPER_REASON }]);
});

test("Given a merge while another helper is at work in the slice, Then the slice stays; a helper that merges its own work holds nothing", async () => {
  const world = setup();
  const item = slice(world, "x");
  helperBegins(world, "x");
  const out = await merged(world, item, world.main);
  expect(out).toMatchObject({ worktreeRemoved: null, branchDeleted: false });
  expect(out.notes.join("\n")).toContain(HELPER_REASON);
  git(world.main, "fetch", "-q", "origin");
  const own = { ...actor, session: `${LEAD}:${HELPER}` };
  expect(sweepWorktrees(world.main, { apply: true, actor: own, env: world.env }).removed).toEqual([
    item.dir,
  ]);
});

test("Given a slice of a plan whose work landed, Then it goes as before", () => {
  const world = setup();
  const item = slice(world, "x");
  planned(world, "x", item.dir);
  git(world.main, "fetch", "-q", "origin");
  const applied = sweep(world);
  expect(applied.removed).toEqual([item.dir]);
  expect(applied.deletedBranches).toEqual(["feature/x"]);
});

test("Given a slice a person released and then made again, Then the new worktree is an open slice's", () => {
  const world = setup();
  const dir = added(world, "x");
  planned(world, "x", dir);
  unused(dir);
  const row = { actor, fanout: "wave", slice: "x", branch: "feature/x", path: dir };
  const write = (type: string, more = {}) =>
    expect(appendObserved(world.main, { type, ...row, ...more }).ok).toBe(true);
  write("fanout.worktree.released", { outcome: "removed" });
  write("fanout.worktree.created");
  expect(sweep(world).kept.map(({ reason }) => reason)).toEqual([openReason("x")]);
  write("fanout.worktree.released", { outcome: "removed" });
  expect(sweep(world).removed).toEqual([dir]);
});

test("Given an open slice whose worktree is detached on the trunk, Then it stays; without a plan it goes", () => {
  const world = setup();
  const [open, loose] = [added(world, "open"), added(world, "loose")];
  planned(world, "open", open);
  for (const dir of [open, loose]) {
    git(dir, "switch", "-q", "--detach");
    unused(dir);
  }
  expect(sweep(world).removed).toEqual([loose]);
});

test("Given a new branch cut from another remote branch that is gone since, Then it is still new", () => {
  const world = setup();
  git(world.main, "push", "-q", "origin", "main:feature/parent");
  git(world.main, "fetch", "-q", "origin");
  const dir = added(world, "child");
  git(dir, "branch", "-q", "--set-upstream-to=origin/feature/parent");
  git(world.main, "branch", "-q", "--track", "feature/loose", "origin/feature/parent");
  git(world.main, "push", "-q", "origin", "--delete", "feature/parent");
  git(world.main, "fetch", "-q", "--prune", "origin");
  const applied = sweep(world);
  expect(applied.removed).toEqual([]);
  expect(applied.deletedBranches).toEqual([]);
});

test("Given a branch with only a merge of the trunk, When gc --branches runs, Then it stays the first day, and longer while its slice is open", () => {
  const world = setup();
  for (const name of ["alone", "sliced"]) {
    const dir = added(world, name);
    takeTrunk(world, dir, "--no-ff");
    if (name === "sliced") planned(world, name, dir);
    git(dir, "switch", "-q", "--detach");
  }
  const run = (now: number) =>
    sweepBranches(world.main, { apply: true, actor, forge: null, now }).deleted;
  expect(run(Date.now())).toEqual([]);
  expect(run(Date.now() + 2 * DAY)).toEqual(["feature/alone"]);
});

test("Given an open slice whose worktree is gone and whose lead ended, When the scratch sweep runs in another repository, Then its notes stay; without the slice they may be packed", () => {
  const world = setup();
  const other = setup();
  const hours = Date.now() - 5 * 60 * 60 * 1000;
  const scratches = ["open", "loose"].map((name) => {
    const dir = added(world, name);
    if (name === "open") planned(world, name, dir);
    git(world.main, "worktree", "remove", dir);
    const scratch = path.join(world.state, "scratch", "proj", name);
    mkdirSync(scratch, { recursive: true });
    writeFileSync(path.join(scratch, "notes.md"), "what I found\n");
    writeScratchOwner(scratch, { session: "ended", repo: world.main, now: hours });
    for (const file of ["notes.md", ".workit-owner.json", "."])
      utimesSync(path.join(scratch, file), new Date(hours), new Date(hours));
    return scratch;
  });
  const now = Date.now() + 8 * DAY;
  const swept = sweepScratch(other.main, { apply: true, env: world.env, now });
  expect(swept.removed).toEqual([]);
  expect(swept.toPack).toEqual([scratches[1]]);
  expect(swept.entries.find((entry) => entry.path === scratches[0])?.reason).toBe(
    openReason("open"),
  );
});

test("Given the automatic cleanup in the lead's session, Then its own helper's fresh marker keeps the worktree", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  const saved = process.env.WORKIT_STATE_DIR;
  process.env.WORKIT_STATE_DIR = world.state;
  try {
    claimLiveSession(item.dir, {
      host: "opencode",
      session: HELPER,
      leads: [LEAD],
      pid: () => process.pid,
    });
  } finally {
    process.env.WORKIT_STATE_DIR = saved;
  }
  const lead = { host: "opencode", session: LEAD, agentId: null };
  runAutoGc(world.main, { actor: lead, env: world.env, force: true });
  expect(existsSync(item.dir)).toBe(true);
});

test("Given a worktree the automatic cleanup took, Then its line names one command, and that brings back files and scratch", () => {
  const world = setup();
  const dir = added(world, "x");
  commit(dir, "x.txt");
  land(world, dir, "x");
  git(world.main, "fetch", "-q", "origin");
  const scratch = path.join(world.state, "scratch", "proj", "x");
  mkdirSync(scratch, { recursive: true });
  writeFileSync(path.join(scratch, "notes.md"), "what I found\n");
  processes.table = [];
  const { summary } = runAutoGc(world.main, { actor, env: world.env, force: true });
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(scratch)).toBe(false);
  expect(summary).toContain("trashed 1 merged worktree (undo: ");
  // On Windows PowerShell's form of the two steps ends in a brace.
  expect(summary).toMatch(/workit gc --restore x(?: \})?\)/u);
  expect(summary).toContain(path.basename(world.main));

  expect(restoreTrash(world.main, "x")).toMatchObject({ path: dir, branch: "feature/x" });
  expect(readFileSync(path.join(dir, "x.txt"), "utf8")).toBe("x.txt\n");
  expect(readFileSync(path.join(scratch, "notes.md"), "utf8")).toBe("what I found\n");
});
