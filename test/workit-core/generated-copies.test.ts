import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

// Host skill copies are git-ignored and built at pack time.
// `bun run build` regenerates the copies in place, so comparing working-tree
// files after a build would pass by construction. Compare committed git trees
// instead: a canonical edit committed without its regenerated copies fails.
const repoRoot = path.resolve(import.meta.dir, "../..");

const GENERATED_COPIES: Record<string, string[]> = {
  "packages/workit-core/templates": ["packages/workit-cli/assets/templates"],
};

const git = (...args: string[]) => spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" });

const committedTree = (relative: string): string => {
  const result = git("rev-parse", `HEAD:${relative}`);
  if (result.status !== 0) throw new Error(`git rev-parse HEAD:${relative}: ${result.stderr}`);
  return result.stdout.trim();
};

test("committed template copies match the canonical source they are built from", () => {
  for (const [canonical, copies] of Object.entries(GENERATED_COPIES)) {
    const expected = committedTree(canonical);
    for (const copy of copies)
      expect(
        committedTree(copy),
        `${copy} differs from ${canonical}; run bun packages/workit-cli/scripts/build.ts`,
      ).toBe(expected);
  }
});

test("no host commits a skill copy, and a local build stays ignored", () => {
  const copies = [
    "packages/workit-codex/skills",
    "packages/workit-opencode/assets/skills",
    "packages/workit-claude-code/skills",
    "packages/workit-antigravity/skills",
  ];
  expect(git("ls-files", ...copies).stdout.trim()).toBe("");
  for (const copy of copies)
    expect(git("check-ignore", "-q", `${copy}/workit-shape/SKILL.md`).status, copy).toBe(0);
});
