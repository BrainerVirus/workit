// Work that git hides, or that only the worktree's directory holds, keeps a
// landed worktree: flagged and fsmonitor-hidden edits, nested worktrees and
// repositories, commits only its reflog or own refs reach, its own git
// settings, an unreadable directory, a ledger with damaged rows. A clean one
// with build output still goes after one sweep.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cleanupAfterMerge,
  cwdProbe,
  managedWorktreeRoot,
  mergeProof,
  sweepBranches,
  sweepWorktrees,
  type ProcessCwd,
} from "@/packages/workit-core/src/core/cleanup";
import { ledgerPath, recordDecision } from "@/packages/workit-core/src/ledger";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { removeDir } from "@/test/shared/helpers/remove-dir";

setDefaultTimeout(spawnHeavyTimeout());

const POSIX = process.platform !== "win32";
const roots: string[] = [];
const locked: string[] = [];
const probe = { ...cwdProbe };
/** The processes the fake table shows. */
let table: ProcessCwd[] = [];
afterEach(() => {
  Object.assign(cwdProbe, probe);
  table = [];
  for (const dir of locked.splice(0)) if (existsSync(dir)) chmodSync(dir, 0o755);
  for (const root of roots.splice(0)) removeDir(root);
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const actor = { host: "cli", session: "lead-1:worker", agentId: null };

const put = (dir: string, file: string, text: string | Buffer = "x\n") => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};

const commit = (cwd: string, file: string, text: string | Buffer = `${file}\n`) => {
  put(cwd, file, text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `change ${file}`);
  return git(cwd, "rev-parse", "HEAD");
};

const identity = (repo: string) => {
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "core.autocrlf", "false");
};

/** <root>/proj on main with a bare origin; managed slices under <root>/state. */
const setup = () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-hidden-")));
  roots.push(root);
  cwdProbe.list = () => table;
  const main = path.join(root, "proj");
  const bare = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "init", "-q", "-b", "main", main);
  identity(main);
  writeFileSync(
    path.join(main, ".gitignore"),
    "node_modules/\ndist/\ncoverage/\n.env\n.workit-scratch/\n",
  );
  commit(main, "a.txt");
  git(main, "remote", "add", "origin", bare);
  git(main, "push", "-q", "origin", "main");
  const state = path.join(root, "state");
  return { root, main, bare, state, env: { ...process.env, WORKIT_STATE_DIR: state } };
};
type World = ReturnType<typeof setup>;

/** A clone of the remote, where the forge and other people commit. */
const forgeClone = (world: World) => {
  const clone = path.join(world.root, "forge");
  if (!existsSync(clone)) {
    git(world.root, "clone", "-q", "-c", "core.autocrlf=false", world.bare, clone);
    identity(clone);
  }
  git(clone, "pull", "-q", "--ff-only");
  return clone;
};

const added = (world: World, name: string) => {
  const dir = path.join(managedWorktreeRoot(world.env), "proj", name);
  mkdirSync(path.dirname(dir), { recursive: true });
  git(world.main, "worktree", "add", "-q", "-b", `feature/${name}`, dir, "main");
  return dir;
};

/** The forge's squash merge of the slice's branch as it is now. */
const land = (world: World, dir: string, name: string) => {
  const clone = forgeClone(world);
  git(clone, "fetch", "-q", world.main, `feature/${name}`);
  git(clone, "merge", "-q", "--squash", "FETCH_HEAD");
  git(clone, "commit", "-q", "-m", `feat: ${name}`);
  git(clone, "push", "-q", "origin", "main");
  return { dir, head: git(dir, "rev-parse", "HEAD"), branch: `feature/${name}` };
};
type Slice = ReturnType<typeof land>;

const slice = (world: World, name: string) => {
  const dir = added(world, name);
  commit(dir, `${name}.txt`);
  return land(world, dir, name);
};

const merged = (world: World, item: Slice, cwd = item.dir) =>
  cleanupAfterMerge(cwd, item.branch, item.head, { actor, trigger: "pr merge", env: world.env });

const sweep = (world: World, apply = true) =>
  sweepWorktrees(world.main, { apply, actor, env: world.env });

const branches = (world: World) =>
  git(world.main, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");

/** A slice merged from inside while a shell was in it, so it is marked and waits for a sweep. */
const landed = async (world: World, name = "x") => {
  const item = slice(world, name);
  table = [{ pid: 4242, name: "zsh", cwd: item.dir }];
  await merged(world, item);
  table = [];
  expect(existsSync(item.dir)).toBe(true);
  return item;
};

/** A commit on `dir`'s HEAD that nothing points at. */
const looseCommit = (dir: string) =>
  git(dir, "commit-tree", "-p", "HEAD", "-m", "loose", git(dir, "rev-parse", "HEAD~1^{tree}"));

const gitDir = (dir: string) => git(dir, "rev-parse", "--absolute-git-dir");

const HIDDEN: {
  name: string;
  change: (dir: string, world: World) => void;
  reason: string;
  skip?: boolean;
}[] = [
  {
    name: "an edit under assume-unchanged",
    change: (dir) => {
      git(dir, "update-index", "--assume-unchanged", "a.txt");
      put(dir, "a.txt", "mine\n");
    },
    reason: "1 edit git status does not show (a.txt)",
  },
  {
    name: "an edit under skip-worktree",
    change: (dir) => {
      git(dir, "update-index", "--skip-worktree", "a.txt");
      put(dir, "a.txt", "mine\n");
    },
    reason: "1 edit git status does not show (a.txt)",
  },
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
    name: "a clone under dist/",
    change: (dir, world) =>
      void git(world.root, "clone", "-q", world.bare, path.join(dir, "dist", "deep", "clone")),
    reason: "a repository of its own inside it (dist/deep/clone)",
  },
  {
    name: "a bare repository under .workit-scratch/",
    change: (dir, world) =>
      void git(world.root, "init", "-q", "--bare", path.join(dir, ".workit-scratch", "o.git")),
    reason: "a repository of its own inside it (.workit-scratch/o.git)",
  },
  {
    name: "a submodule cloned in place (its .git is not the superproject's)",
    change: (dir, world) => {
      git(world.root, "clone", "-q", world.bare, path.join(dir, "sub"));
      const sha = git(path.join(dir, "sub"), "rev-parse", "HEAD");
      git(dir, "update-index", "--add", "--cacheinfo", `160000,${sha},sub`);
      git(dir, "commit", "-q", "-m", "a submodule");
      git(dir, "push", "-q", "origin", "HEAD:main");
      git(world.main, "fetch", "-q", "origin");
      writeFileSync(
        path.join(gitDir(dir), "workit-landed.json"),
        JSON.stringify({ branch: null, head: git(dir, "rev-parse", "HEAD") }),
      );
    },
    reason: "a repository of its own inside it (sub)",
  },
  {
    name: "a KEEP file in its in-tree scratch dir",
    change: (dir) => put(dir, ".workit-scratch/handoff/KEEP"),
    reason: "a KEEP file in .workit-scratch",
  },
  {
    name: "a commit reset away, in the HEAD reflog alone",
    change: (dir) => {
      commit(dir, "later.txt");
      git(dir, "reset", "-q", "--hard", "HEAD~1");
    },
    reason: "1 commit no branch, remote, tag or stash holds",
  },
  {
    name: "a commit under refs/worktree/",
    change: (dir) => void git(dir, "update-ref", "refs/worktree/wip", looseCommit(dir)),
    reason: "1 commit no branch, remote, tag or stash holds",
  },
  {
    name: "a commit under refs/bisect/",
    change: (dir) => void git(dir, "update-ref", "refs/bisect/wip", looseCommit(dir)),
    reason: "1 commit no branch, remote, tag or stash holds",
  },
  {
    name: "git settings of its own",
    change: (dir, world) => {
      git(world.main, "config", "extensions.worktreeConfig", "true");
      git(dir, "config", "--worktree", "alias.wip", "commit -m wip");
    },
    reason: "git settings of its own (alias.wip)",
  },
  {
    name: "changes a killed commit set aside",
    change: (dir) => put(gitDir(dir), "workit/unstaged-1-1/files.json", "{}"),
    reason: "changes a killed `workit git commit` set aside",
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
  {
    name: "a git command under way",
    change: (dir) => put(gitDir(dir), "index.lock", ""),
    reason: "a git command runs in it or was cut short (index.lock)",
  },
];

for (const item of HIDDEN)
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

test("Given a clean merged slice with node_modules, dist and coverage, Then one sweep removes it and its branch", () => {
  const world = setup();
  const item = slice(world, "x");
  put(item.dir, "node_modules/lib/index.js");
  put(item.dir, "dist/index.js");
  put(item.dir, "packages/p/dist/index.js");
  put(item.dir, "coverage/lcov.info");
  // A package installed from git keeps its own .git: still a dependency.
  git(world.root, "clone", "-q", world.bare, path.join(item.dir, "node_modules", "from-git"));
  git(world.main, "fetch", "-q", "origin");
  const swept = sweep(world);
  expect(swept.kept).toEqual([]);
  expect(swept.removed).toEqual([item.dir]);
  expect(existsSync(item.dir)).toBe(false);
  expect(branches(world)).toEqual(["main"]);
});

test("Given flagged files without an edit, a sparse checkout and a rebased branch, Then none of them keeps the landed worktree", async () => {
  const world = setup();
  const dir = added(world, "x");
  commit(dir, "x1.txt");
  commit(dir, "x2.txt");
  commit(forgeClone(world), "theirs/b.txt");
  git(forgeClone(world), "push", "-q", "origin", "main");
  git(dir, "fetch", "-q", "origin");
  git(dir, "rebase", "-q", "origin/main");
  git(dir, "update-index", "--assume-unchanged", "a.txt");
  git(dir, "sparse-checkout", "set", "nothing-here");
  expect(existsSync(path.join(dir, "theirs", "b.txt"))).toBe(false);
  const out = await merged(world, land(world, dir, "x"), world.main);
  expect(out.notes).toEqual([]);
  expect(out.worktreeRemoved).toBe(dir);
});

test("Given a slice with a commit reset away before it merged, When the merge runs elsewhere, Then the worktree and the branch stay", async () => {
  const world = setup();
  const dir = added(world, "x");
  commit(dir, "x.txt");
  const lost = commit(dir, "idea.txt");
  git(dir, "reset", "-q", "--hard", "HEAD~1");
  const out = await merged(world, land(world, dir, "x"), world.main);
  expect(out).toMatchObject({ worktreeRemoved: null, branchDeleted: false });
  expect(out.notes).toEqual([
    expect.stringContaining(
      `1 commit no branch, remote, tag or stash holds (${lost.slice(0, 12)})`,
    ),
  ]);
});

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
  table = [{ pid: 4242, name: "zsh", cwd: path.join(alias, "x") }];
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
  table = [{ pid: 4242, name: "node", cwd: path.join(scratch, "run") }];
  const out = await merged(world, item);
  expect(out).toMatchObject({ worktreeRemoved: item.dir, scratchRemoved: [] });
  expect(out.notes).toEqual([
    `kept worker scratch ${scratch}: a process runs in it (node, pid 4242)`,
  ]);
  expect(existsSync(scratch)).toBe(true);
});

test("Given git refuses to remove the worktree (a submodule's git dir), Then its node_modules link is put back", async () => {
  const world = setup();
  const item = slice(world, "x");
  const { dir } = item;
  mkdirSync(path.join(gitDir(dir), "modules"));
  const target = path.join(world.root, "shared-modules");
  mkdirSync(target);
  symlinkSync(target, path.join(dir, "node_modules"), "junction");
  const out = await merged(world, item, world.main);
  expect(out.worktreeRemoved).toBeNull();
  expect(out.notes.join("\n")).toContain("could not remove worktree");
  expect(lstatSync(path.join(dir, "node_modules")).isSymbolicLink()).toBe(true);
  expect(realpathSync.native(path.join(dir, "node_modules"))).toBe(realpathSync.native(target));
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
