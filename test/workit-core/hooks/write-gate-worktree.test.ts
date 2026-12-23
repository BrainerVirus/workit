// `git worktree add <path>` writes a whole checkout at <path>: the write gate
// counts <path> as a write (past `-b`/`-B`/`--reason` values, relative to
// `git -C <dir>`), so implementer confinement sees it. No command below is
// ever run.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { shellMutationTargets } from "@/packages/workit-core/src/hooks/write-gate";

const base = realpathSync(mkdtempSync(path.join(tmpdir(), "workit-gate-worktree-")));
const root = path.join(base, "repo");
afterAll(() => rmSync(base, { recursive: true, force: true }));

const sh = (file: string) => file.replaceAll("\\", "/");

test("Given git worktree add, When its path spells out flags, values and -C, Then the gate counts the new checkout's path as a write", () => {
  const targets = (command: string) => shellMutationTargets(root, command, "posix", true);
  const tmp = path.join(base, "tmp-wt");
  for (const command of [
    `git worktree add ${sh(tmp)}`,
    `git worktree add -b feature/x ${sh(tmp)} main`,
    `git worktree add --reason why -B y --detach ${sh(tmp)}`,
    `git -C ${sh(base)} worktree add tmp-wt`,
  ])
    expect(
      targets(command).map((target) => path.resolve(target)),
      command,
    ).toContain(tmp);
  expect(targets(`git worktree list`).some((target) => path.resolve(target) === tmp)).toBeFalse();
});

test("Given git worktree add after --, move, remove or repair, When the gate reads it, Then each named worktree path is a write", () => {
  const targets = (command: string) =>
    shellMutationTargets(root, command, "posix", true).map((target) => path.resolve(root, target));
  expect(targets("git worktree add -- -x")).toContain(path.join(root, "-x"));
  expect(targets(`git -C ${sh(base)} worktree add -b feature/z -- -x`)).toContain(
    path.join(base, "-x"),
  );
  const moved = targets(
    `git worktree move ${sh(path.join(base, "a"))} ${sh(path.join(base, "b"))}`,
  );
  expect(moved).toContain(path.join(base, "a"));
  expect(moved).toContain(path.join(base, "b"));
  expect(targets(`git worktree remove --force ${sh(path.join(base, "c"))}`)).toContain(
    path.join(base, "c"),
  );
  const repaired = targets(
    `git worktree repair ${sh(path.join(base, "d"))} ${sh(path.join(base, "e"))}`,
  );
  expect(repaired).toContain(path.join(base, "d"));
  expect(repaired).toContain(path.join(base, "e"));
});

test("Given git init or clone with --separate-git-dir, When the gate reads it, Then the separate git dir is a write", () => {
  const targets = (command: string) =>
    shellMutationTargets(root, command, "posix", true).map((target) => path.resolve(root, target));
  const sep = path.join(base, "sep");
  expect(targets(`git init --separate-git-dir=${sh(sep)} d`)).toContain(sep);
  expect(targets(`git init --separate-git-dir ${sh(sep)} d`)).toContain(sep);
  expect(targets(`git clone --separate-git-dir ${sh(sep)} https://example.invalid/r d`)).toContain(
    sep,
  );
});
