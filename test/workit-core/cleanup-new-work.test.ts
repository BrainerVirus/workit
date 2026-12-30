// A branch without a commit of its own is new, never merged (#1540): what it
// took from its base says nothing of work that landed.
import "@/test/shared/state-isolation";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  added,
  branches,
  commit,
  forgeClone,
  git,
  reset,
  setup,
  sweep,
  type World,
} from "@/test/workit-core/cleanup-world";

setDefaultTimeout(spawnHeavyTimeout());
afterEach(reset);

/** The remote trunk gets a commit, and `dir` takes it in. */
const takeTrunk = (world: World, dir: string, ...how: string[]) => {
  const clone = forgeClone(world);
  commit(clone, `trunk-${Date.now()}.txt`);
  git(clone, "push", "-q", "origin", "main");
  git(world.main, "fetch", "-q", "origin");
  git(dir, "merge", "-q", ...how, "origin/main");
};

test("Given a fresh branch fast-forwarded to the newest trunk, When the cleanup runs, Then its worktree and branch stay", () => {
  const world = setup();
  const dir = added(world, "new");
  takeTrunk(world, dir, "--ff-only");
  const applied = sweep(world);
  expect(applied.removed).toEqual([]);
  expect(existsSync(dir)).toBe(true);
  expect(branches(world)).toContain("feature/new");
});
