// What keeps a landed worktree or branch: a change only a full read sees, an
// unreadable directory, another worktree inside it, a KEEP file, an operation
// under way, a ledger with damaged rows, a patch that is not the trunk's.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { mergeProof, sweepBranches } from "@/packages/workit-core/src/core/cleanup";
import { ledgerPath, recordDecision } from "@/packages/workit-core/src/ledger";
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
  landed,
  merged,
  processes,
  put,
  reset,
  setup,
  slice,
  sweep,
  type World,
} from "./cleanup-world";

setDefaultTimeout(spawnHeavyTimeout());

const POSIX = process.platform !== "win32";
const locked: string[] = [];
afterEach(() => {
  for (const dir of locked.splice(0)) if (existsSync(dir)) chmodSync(dir, 0o755);
  reset();
});

const HELD: {
  name: string;
  change: (dir: string, world: World) => void;
  reason: string;
  skip?: boolean;
}[] = [
  {
    name: "an edit a stale fsmonitor hook does not report (POSIX: the hook is a shell script)",
    skip: !POSIX,
    change: (dir, world) => {
      const hook = path.join(world.root, "fsmonitor.sh");
      writeFileSync(hook, "#!/bin/sh\nprintf 'token\\0'\n", { mode: 0o755 });
      git(world.main, "config", "core.fsmonitor", hook);
      git(dir, "status");
      git(dir, "status");
      put(dir, "a.txt", "mine\n");
      expect(git(dir, "status", "--porcelain")).toBe("");
    },
    reason: "1 uncommitted change (a.txt)",
  },
  {
    name: "a directory that cannot be read (POSIX, not root)",
    skip: !POSIX || process.getuid?.() === 0,
    change: (dir) => {
      put(dir, "private/notes.md");
      chmodSync(path.join(dir, "private"), 0o000);
      locked.push(path.join(dir, "private"));
    },
    reason: "unreadable state",
  },
  {
    name: "another registered worktree under dist/",
    change: (dir, world) =>
      void git(
        world.main,
        "worktree",
        "add",
        "-q",
        "-b",
        "feature/n",
        path.join(dir, "dist", "n"),
        "main",
      ),
    reason: "another worktree inside it",
  },
  {
    name: "another registered worktree under .workit-scratch/",
    change: (dir, world) =>
      void git(
        world.main,
        "worktree",
        "add",
        "-q",
        "--detach",
        path.join(dir, ".workit-scratch", "n"),
        "main",
      ),
    reason: "another worktree inside it",
  },
  {
    name: "a KEEP file in its in-tree scratch dir",
    change: (dir) => put(dir, ".workit-scratch/handoff/KEEP"),
    reason: "a KEEP file in .workit-scratch",
  },
  {
    name: "a cherry-pick sequence not finished",
    change: (dir) => put(gitDir(dir), "sequencer/todo", "pick abc\n"),
    reason: "a cherry-pick or revert sequence is in progress",
  },
  {
    name: "a git am not finished",
    change: (dir) => put(gitDir(dir), "rebase-apply/applying", ""),
    reason: "a rebase or am is in progress",
  },
];

for (const item of HELD)
  test.skipIf(item.skip === true)(
    `Given a landed worktree with ${item.name}, When another merge and gc sweep, Then it stays and both say why`,
    async () => {
      const world = setup();
      const first = await landed(world);
      item.change(first.dir, world);
      const dry = sweep(world, false);
      expect(dry.removable.map((entry) => entry.path)).not.toContain(first.dir);
      const next = await merged(world, slice(world, "y"), world.main);
      expect(next.landedRemoved).toEqual([]);
      expect(next.notes.join("\n")).toContain(item.reason);
      const swept = sweep(world);
      expect(swept.removed).not.toContain(first.dir);
      expect(swept.kept.find((entry) => entry.path === first.dir)?.reason).toContain(item.reason);
      expect(existsSync(path.join(first.dir, "a.txt"))).toBe(true);
    },
  );

const damage = (world: World) => {
  const file = ledgerPath(world.main);
  if (!file.ok) throw new Error(file.error);
  return file.value;
};
const LEDGERS = [
  {
    name: "a ledger that cannot be read",
    // A directory in the ledger's place: reading it fails, on every platform and as root.
    make: (world: World) => void mkdirSync(damage(world), { recursive: true }),
  },
  {
    name: "a ledger with a damaged row",
    make: (world: World) => {
      const row = recordDecision(
        { cwd: world.main, actor, branch: null },
        { what: "note", why: "the user: a note" },
      );
      if (!row.ok) throw new Error(row.error);
      appendFileSync(damage(world), '{"type":"decision","keep":["branch:feat\n');
    },
  },
];
for (const item of LEDGERS)
  test(`Given ${item.name}, Then merge cleanup and every gc sweep remove nothing, since a decision may keep it`, async () => {
    const world = setup();
    const first = slice(world, "x");
    git(world.main, "fetch", "-q", "origin");
    git(world.main, "branch", "feature/old", "main");
    item.make(world);
    const reason = "keep decisions cannot be read";
    for (const cwd of [world.main, first.dir]) {
      const out = await merged(world, first, cwd);
      expect(out).toMatchObject({ worktreeRemoved: null, branchDeleted: false, switched: null });
      expect(out.notes[0]).toContain(reason);
    }
    expect(sweep(world).kept).toEqual([
      expect.objectContaining({ path: first.dir, reason: expect.stringContaining(reason) }),
    ]);
    const swept = sweepBranches(world.main, {
      apply: true,
      actor,
      forge: null,
      now: Date.now() + 3 * 24 * 60 * 60 * 1000,
    });
    expect(swept.deleted).toEqual([]);
    expect(swept.notes.join("\n")).toContain(reason);
    expect(branches(world)).toEqual(["feature/old", "feature/x", "main"]);
  });

test("Given a keep decision for a branch checked out nowhere, Then gc --branches and gc --worktrees both keep it", () => {
  const world = setup();
  git(world.main, "branch", "feature/kept", "main");
  git(world.main, "push", "-q", "-u", "origin", "feature/kept");
  git(world.main, "push", "-q", "origin", "--delete", "feature/kept");
  const row = recordDecision(
    { cwd: world.main, actor, branch: null },
    { what: "keep it", why: "the user: keep it", keep: ["branch:feature/kept"] },
  );
  if (!row.ok) throw new Error(row.error);
  const reason = `decision ${row.value.id} keeps it`;
  const now = Date.now() + 3 * 24 * 60 * 60 * 1000;
  const swept = sweepBranches(world.main, { apply: true, actor, forge: null, now });
  expect(swept.kept).toEqual([{ name: "feature/kept", reason }]);
  expect(sweep(world).kept).toEqual([{ path: "", branch: "feature/kept", reason }]);
  expect(branches(world)).toContain("feature/kept");
});

/** The trunk gets `theirs`, the branch has `mine`, both on the same file. */
const DIFFERENT = [
  {
    name: "whitespace",
    mine: "if x:\n    go()\n    stop()\n",
    theirs: "if x:\n    go()\nstop()\n",
  },
  { name: "line endings", mine: "one\r\ntwo\r\n", theirs: "one\ntwo\n" },
  {
    name: "a byte that is not UTF-8",
    mine: Buffer.from([0x63, 0xe9, 0x0a]),
    theirs: Buffer.from([0x63, 0xe8, 0x0a]),
  },
];
for (const item of DIFFERENT)
  test(`Given a trunk commit that differs from the branch only in ${item.name}, Then the branch did not land: its worktree and branch stay`, () => {
    const world = setup();
    const dir = added(world, "x");
    commit(dir, "f.txt", item.mine);
    commit(world.main, "f.txt", item.theirs);
    git(world.main, "push", "-q", "origin", "main");
    expect(mergeProof(world.main, "feature/x", "main")).toBeNull();
    expect(sweep(world).removed).toEqual([]);
    git(world.main, "worktree", "remove", dir);
    const swept = sweepBranches(world.main, { apply: true, actor, forge: null });
    expect(swept.kept).toEqual([
      { name: "feature/x", reason: "1 commit not on refs/remotes/origin/main by patch id" },
    ]);
  });

test("Given a branch that lands by squash with CRLF, Latin-1, binary, mode and rename changes, Then it is still recognised", async () => {
  const world = setup();
  const dir = added(world, "x");
  put(dir, "crlf.txt", "one\r\ntwo  \r\n");
  put(dir, "latin.txt", Buffer.from([0x63, 0xe9, 0x0a]));
  put(dir, "bin.dat", Buffer.from([0, 1, 2, 255]));
  put(dir, "empty.txt", "");
  git(dir, "mv", "a.txt", "b.txt");
  git(dir, "add", "-A");
  git(dir, "update-index", "--chmod=+x", "b.txt");
  if (POSIX) chmodSync(path.join(dir, "b.txt"), 0o755);
  git(dir, "commit", "-q", "-m", "many kinds");
  commit(dir, "crlf.txt", "one\r\nthree\r\n");
  // The trunk moved on under it, so the squash commit is not the branch's tree.
  commit(forgeClone(world), "theirs.txt");
  const item = land(world, dir, "x");
  git(world.main, "fetch", "-q", "origin");
  expect(mergeProof(world.main, item.head, "refs/remotes/origin/main")).toBe("squash-merged");
  const out = await merged(world, item);
  expect(out).toMatchObject({ worktreeRemoved: dir, branchDeleted: true, notes: [] });
});

test("Given a merge commit that carries an edit of its own, Then gc --branches keeps the branch; a plain merge of the trunk does not", () => {
  const world = setup();
  const now = Date.now() + 3 * 24 * 60 * 60 * 1000;
  for (const name of ["plain", "evil"]) {
    git(world.main, "switch", "-q", "-c", `feature/${name}`, "main");
    const own = commit(world.main, `${name}.txt`);
    git(world.main, "switch", "-q", "main");
    commit(world.main, `trunk-${name}.txt`);
    git(world.main, "switch", "-q", `feature/${name}`);
    git(world.main, "merge", "-q", "--no-commit", "--no-ff", "main");
    if (name === "evil") put(world.main, "evil-only.txt", "typed during the merge\n");
    git(world.main, "add", "-A");
    git(world.main, "commit", "-q", "-m", "merge main");
    git(world.main, "switch", "-q", "main");
    git(world.main, "cherry-pick", own);
  }
  git(world.main, "push", "-q", "origin", "main");
  const swept = sweepBranches(world.main, { apply: true, actor, forge: null, now });
  expect(swept.deleted).toEqual(["feature/plain"]);
  expect(swept.kept).toEqual([
    { name: "feature/evil", reason: "1 commit not on refs/remotes/origin/main by patch id" },
  ]);
});

test("Given a process whose cwd is spelled through another path, Then it still holds the worktree", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  const alias = path.join(world.root, "alias");
  symlinkSync(path.dirname(item.dir), alias, "junction");
  processes.table = [{ pid: 4242, name: "zsh", cwd: path.join(alias, "x") }];
  const swept = sweep(world);
  expect(swept.removed).toEqual([]);
  expect(swept.kept).toEqual([
    expect.objectContaining({ reason: "a process runs in it (zsh, pid 4242)" }),
  ]);
});

test("Given a process in the worker's scratch dir, Then the worktree goes and the scratch stays and is reported", async () => {
  const world = setup();
  const item = slice(world, "x");
  const scratch = path.join(world.state, "scratch", "proj", "x");
  mkdirSync(path.join(scratch, "run"), { recursive: true, mode: 0o700 });
  processes.table = [{ pid: 4242, name: "node", cwd: path.join(scratch, "run") }];
  const out = await merged(world, item);
  expect(out).toMatchObject({ worktreeRemoved: item.dir, scratchRemoved: [] });
  expect(out.notes).toEqual([
    `kept worker scratch ${scratch}: a process runs in it (node, pid 4242)`,
  ]);
  expect(existsSync(scratch)).toBe(true);
});

test("Given a landed worktree someone committed in, Then the note does not promise that the next merge removes it", async () => {
  const world = setup();
  const first = await landed(world);
  commit(first.dir, "later.txt");
  const out = await merged(world, slice(world, "y"), world.main);
  expect(out.notes).toEqual([
    `worktree ${first.dir} has landed: it moved since its merge; it is yours again and no merge removes it`,
  ]);
});

/** The main checkout on a merged feature/x while the trunk also changed `file`. */
const mainOnMerged = (world: World, file: string, text: string) => {
  git(world.main, "switch", "-q", "-c", "feature/x");
  const head = commit(world.main, "x.txt");
  const clone = forgeClone(world);
  put(clone, file, text);
  git(clone, "add", "-f", file);
  git(clone, "commit", "-q", "-m", `trunk ${file}`);
  const item = land(world, world.main, "x");
  expect(item.head).toBe(head);
  return item;
};

test("Given an ignored .env the trunk now tracks, Then moving the checkout to the trunk does not overwrite it", async () => {
  const world = setup();
  const item = mainOnMerged(world, ".env", "THEIRS=1\n");
  put(world.main, ".env", "MINE=1\n");
  const out = await merged(world, item);
  expect(readFileSync(path.join(world.main, ".env"), "utf8")).toBe("MINE=1\n");
  expect(out.notes).toEqual([expect.stringContaining("did not fast-forward")]);
});

test("Given GIT_INDEX_FILE in the environment (a git hook), Then nothing is judged or removed", async () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  const saved = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = path.join(world.main, ".git", "index");
  try {
    expect(sweep(world).notes).toEqual([expect.stringContaining("GIT_INDEX_FILE")]);
    const out = await merged(world, item, world.main);
    expect(out.notes).toEqual([expect.stringContaining("GIT_INDEX_FILE")]);
  } finally {
    if (saved === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = saved;
  }
  expect(existsSync(item.dir)).toBe(true);
  expect(branches(world)).toContain("feature/x");
});
