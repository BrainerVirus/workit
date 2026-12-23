// Work git hides from `git status`, or that only the worktree holds, does not
// keep a landed worktree: it goes to the trash with it and comes back intact,
// also after `git gc --prune=now`.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { restoreTrash } from "@/packages/workit-core/src/core/cleanup";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  added,
  branches,
  commit,
  git,
  gitDir,
  land,
  merged,
  put,
  reset,
  setup,
  type World,
} from "./cleanup-world";

setDefaultTimeout(spawnHeavyTimeout());
afterEach(reset);

const POSIX = process.platform !== "win32";

/** Every file under `dir` with its mode and bytes, a nested repository's objects included. */
const files = (dir: string, under = ""): string[] =>
  readdirSync(path.join(dir, under), { withFileTypes: true }).flatMap((entry) => {
    const file = path.posix.join(under, entry.name);
    // The worktree's own .git file is git's to rewrite.
    if (file === ".git") return [];
    if (entry.isDirectory()) return files(dir, file);
    const at = path.join(dir, file);
    return [`${file} ${lstatSync(at).mode} ${readFileSync(at).toString("base64")}`];
  });

const reflog = (dir: string) => git(dir, "reflog", "show", "--format=%H %gs", "HEAD").split("\n");

/** All a user could miss: files, index with its flags, HEAD, the worktree's own refs, settings and set-aside changes. */
const snapshot = (dir: string) => ({
  files: files(dir).toSorted(),
  index: git(dir, "ls-files", "-s", "-v"),
  head: git(dir, "rev-parse", "HEAD"),
  branch: git(dir, "symbolic-ref", "HEAD"),
  refs: git(dir, "for-each-ref", "refs/worktree", "refs/bisect"),
  settings: git(dir, "config", "--list"),
  aside: existsSync(path.join(gitDir(dir), "workit"))
    ? files(path.join(gitDir(dir), "workit"))
    : [],
});

/** A commit nothing points at. */
const looseCommit = (dir: string) =>
  git(dir, "commit-tree", "-p", "HEAD", "-m", "loose", git(dir, "rev-parse", "HEAD~1^{tree}"));

const HIDDEN: { name: string; change: (dir: string, world: World) => void; skip?: boolean }[] = [
  ...["--assume-unchanged", "--skip-worktree"].map((flag) => ({
    name: `an edit under ${flag}`,
    change: (dir: string) => {
      git(dir, "update-index", flag, "a.txt");
      put(dir, "a.txt", "mine\n");
    },
  })),
  {
    name: "a mode-only change under core.fileMode=false (POSIX: Windows has no modes)",
    skip: !POSIX,
    change: (dir, world) => {
      git(world.main, "config", "core.fileMode", "false");
      chmodSync(path.join(dir, "a.txt"), 0o755);
    },
  },
  {
    name: "a commit reset away, in the HEAD reflog alone",
    change: (dir) => {
      commit(dir, "idea.txt");
      git(dir, "reset", "-q", "--hard", "HEAD~1");
    },
  },
  {
    name: "a blob under refs/worktree/",
    change: (dir) => {
      const blob = path.join(gitDir(dir), "note.txt");
      put(gitDir(dir), "note.txt", "only here\n");
      git(dir, "update-ref", "refs/worktree/note", git(dir, "hash-object", "-w", blob));
    },
  },
  {
    name: "a commit under refs/bisect/",
    change: (dir) => void git(dir, "update-ref", "refs/bisect/wip", looseCommit(dir)),
  },
  {
    name: "a repository inside a tracked directory",
    change: (dir) => {
      git(path.join(dir, "sub"), "init", "-q", "-b", "main");
      git(path.join(dir, "sub"), "config", "user.email", "t@t");
      git(path.join(dir, "sub"), "config", "user.name", "t");
      commit(path.join(dir, "sub"), "tracked.txt", "sub/tracked.txt\n");
      expect(git(dir, "status", "--porcelain")).toBe("");
    },
  },
  {
    name: "git settings of its own",
    change: (dir, world) => {
      git(world.main, "config", "extensions.worktreeConfig", "true");
      git(dir, "config", "--worktree", "alias.wip", "commit -m wip");
    },
  },
  {
    name: "changes a killed commit set aside",
    change: (dir) => put(gitDir(dir), "workit/unstaged-1-1/files.json", "{}"),
  },
];

for (const item of HIDDEN)
  test.skipIf(item.skip === true)(
    `Given a merged worktree with ${item.name}, When it is trashed, git gc prunes all it can and it is restored, Then nothing is missing`,
    async () => {
      const world = setup();
      const dir = added(world, "x");
      commit(dir, "x.txt");
      commit(dir, "sub/tracked.txt");
      const slice = land(world, dir, "x");
      item.change(dir, world);
      const before = snapshot(dir);
      const log = reflog(dir);
      const out = await merged(world, slice, world.main);
      expect(out).toMatchObject({ worktreeRemoved: dir, branchDeleted: true, notes: [] });
      expect(existsSync(dir)).toBe(false);
      git(world.main, "gc", "-q", "--prune=now");
      expect(restoreTrash(world.main, "x")).toEqual({ path: dir, branch: "feature/x", notes: [] });
      expect(snapshot(dir)).toEqual(before);
      expect(reflog(dir)).toEqual(expect.arrayContaining(log));
      for (const line of log) git(dir, "cat-file", "-e", `${line.split(" ")[0]}^{tree}`);
      for (const ref of before.refs.split("\n").filter(Boolean))
        git(dir, "cat-file", "-p", ref.split(" ")[0]);
      expect(git(world.main, "worktree", "list", "--porcelain")).not.toContain("locked");
      expect(branches(world)).toEqual(["feature/x", "main"]);
      expect(git(world.main, "for-each-ref", "refs/workit")).toBe("");
    },
  );
