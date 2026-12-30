// Entries in the trash, and old ones, for the cleanup-trash tests.
import { expect } from "bun:test";
import path from "node:path";
import {
  managedWorktreeRoot,
  trashEntries,
  trashedBranches,
} from "@/packages/workit-core/src/core/cleanup";
import { git, slice, sweep, type World } from "./cleanup-world";

export const DAY = 24 * 60 * 60 * 1000;

export const trashDir = (world: World) =>
  path.join(managedWorktreeRoot(world.env), "proj", ".trash");

/** A merged slice, swept: its worktree is in the trash. */
export const trashed = (world: World, name = "x") => {
  const item = slice(world, name);
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([item.dir]);
  return { ...item, path: path.join(trashDir(world), name) };
};

/** Make a trash entry and its branch's backup ref look `days` old. */
export const age = (world: World, name: string, days: number) => {
  const entry = trashEntries(world.main).find((item) => item.name === name);
  if (!entry) throw new Error(`${name} is not in the trash`);
  const then = new Date(Date.now() - days * DAY).toISOString();
  git(world.main, "worktree", "unlock", entry.path);
  const stamp = ["workit-trash", then, entry.branch ?? "-", entry.head, name].join(" ");
  git(world.main, "worktree", "lock", "--reason", stamp, entry.path);
  for (const { ref, tip, name: branch } of trashedBranches(world.main)) {
    if (branch !== entry.branch) continue;
    git(world.main, "update-ref", "-d", ref);
    const old = then.slice(0, 10).replaceAll("-", "");
    git(world.main, "update-ref", `refs/workit/trash/${old}/${branch}`, tip);
  }
  return then.slice(0, 10);
};
