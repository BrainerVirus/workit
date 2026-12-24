// Where a checkout's store is, and what is in it. No bun:test import:
// scripts/test.ts compares the store around a CI tier with it.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

/** `<git common dir>/workit` of the checkout at `root`: a clone or a linked worktree. */
export const storeOf = (root: string): string => {
  let gitDir = path.join(root, ".git");
  if (existsSync(gitDir) && statSync(gitDir).isFile())
    gitDir = path.resolve(
      root,
      readFileSync(gitDir, "utf8")
        .replace(/^gitdir:/u, "")
        .trim(),
    );
  const link = path.join(gitDir, "commondir");
  const common = existsSync(link)
    ? path.resolve(gitDir, readFileSync(link, "utf8").trim())
    : gitDir;
  return path.join(existsSync(common) ? realpathSync.native(common) : common, "workit");
};

/** Every entry of the store with its size and mtime; empty when there is no store. */
export const storeFiles = (store: string): Map<string, string> => {
  if (!existsSync(store)) return new Map();
  const names = ["", ...readdirSync(store, { recursive: true, encoding: "utf8" })];
  return new Map(
    names.map((name) => {
      const file = path.join(store, name);
      const stat = statSync(file, { throwIfNoEntry: false });
      return [file, stat ? `${stat.size}:${stat.mtimeMs}` : "gone"];
    }),
  );
};

/** The entries added, changed or removed between two `storeFiles`. */
export const changedStoreFiles = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): string[] =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((file) => before.get(file) !== after.get(file))
    .toSorted();
