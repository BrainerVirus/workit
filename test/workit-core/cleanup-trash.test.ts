// The trash (`workit gc --trash`, `--restore`): a merged worktree is moved
// there with its commits, a deleted branch keeps a backup ref, both for 14 days.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  cleanupLines,
  cwdProbe,
  managedWorktreeRoot,
  purgeLines,
  purgeTrash,
  restoreTrash,
  sweepBranches,
  sweepWorktrees,
  trashEntries,
  type trashWorktree,
  trashedBranches,
} from "@/packages/workit-core/src/core/cleanup";
import { ledgerPath, readLedger, recordDecision } from "@/packages/workit-core/src/ledger";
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
afterEach(reset);

const DAY = 24 * 60 * 60 * 1000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const trashDir = (world: World) => path.join(managedWorktreeRoot(world.env), "proj", ".trash");
const names = (world: World) => trashEntries(world.main).map((entry) => entry.name);

/** A merged slice, swept: its worktree is in the trash. */
const trashed = (world: World, name = "x") => {
  const item = slice(world, name);
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([item.dir]);
  return { ...item, path: path.join(trashDir(world), name) };
};

/** Make a trash entry and its branch's backup ref look `days` old. */
const age = (world: World, name: string, days: number) => {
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

test("Given an ordinary merged slice (dependencies, build output, a rebase, one more commit, merged on the forge), Then one sweep moves it out, slim, and a restore brings it back on its branch", () => {
  const world = setup();
  const dir = added(world, "x");
  commit(dir, "x1.txt");
  commit(forgeClone(world), "theirs.txt");
  git(forgeClone(world), "push", "-q", "origin", "main");
  git(dir, "fetch", "-q", "origin");
  git(dir, "rebase", "-q", "origin/main");
  commit(dir, "x2.txt");
  for (const file of ["node_modules/l/i.js", "dist/i.js", "packages/p/dist/i.js", "coverage/l"])
    put(dir, file);
  const { head } = land(world, dir, "x");
  git(world.main, "fetch", "-q", "origin");

  const swept = sweep(world);
  expect(swept).toMatchObject({
    kept: [],
    notes: [],
    removed: [dir],
    deletedBranches: ["feature/x"],
  });
  expect(existsSync(dir)).toBe(false);
  expect(branches(world)).toEqual(["main"]);
  const [entry] = trashEntries(world.main);
  expect(entry).toMatchObject({ name: "x", from: dir, branch: "feature/x", head });
  expect(entry.until).toBe(day(Date.parse(entry.at) + 14 * DAY));
  for (const gone of ["node_modules", "dist", "packages/p/dist", "coverage"])
    expect(existsSync(path.join(entry.path, gone))).toBe(false);

  expect(restoreTrash(world.main, "x")).toEqual({ path: dir, branch: "feature/x", notes: [] });
  expect(git(dir, "status", "--porcelain", "--branch")).toBe("## feature/x");
  expect(git(dir, "rev-parse", "HEAD")).toBe(head);
  expect(names(world)).toEqual([]);
  expect(existsSync(trashDir(world))).toBe(false);
  expect(trashedBranches(world.main)).toEqual([]);
});

test("Given a slice merged from inside and trashed by a later merge, Then the lines name it, and a restore brings back the detached tree and its branch", async () => {
  const world = setup();
  const first = await landed(world);
  const out = await merged(world, slice(world, "y"), world.main);
  expect(out).toMatchObject({ landedRemoved: [first.dir], notes: [] });
  const until = day(Date.now() + 14 * DAY);
  expect(cleanupLines(out, "feature/y")).toEqual([
    `moved y to the trash (kept until ${until}); undo: workit gc --restore y`,
    `moved x to the trash (kept until ${until}); undo: workit gc --restore x`,
    "deleted local feature/y",
  ]);
  const back = restoreTrash(world.main, "x");
  expect(back).toEqual({
    path: first.dir,
    branch: "feature/x",
    notes: ["it is detached, as it was; git switch feature/x puts it on its branch"],
  });
  expect(git(world.main, "rev-parse", "feature/x")).toBe(first.head);
});

test("Given a restored worktree, Then no sweep takes it back for a day, whatever merges meanwhile", async () => {
  const world = setup();
  const item = trashed(world);
  restoreTrash(world.main, "x");
  const reason = "restored from the trash in the last 24 hours";
  expect(sweep(world).kept).toEqual([expect.objectContaining({ path: item.dir, reason })]);
  await merged(world, slice(world, "y"), world.main);
  expect(existsSync(item.dir)).toBe(true);
});

test("Given a trashed slice whose name is used and merged again, Then both are in the trash and each restores; a taken place is refused", () => {
  const world = setup();
  const first = trashed(world);
  const dir = added(world, "x");
  commit(dir, "again.txt");
  const again = land(world, dir, "x");
  git(world.main, "fetch", "-q", "origin");
  sweep(world);
  const second = names(world).find((name) => name !== "x") ?? "";
  expect(second).toMatch(/^x-[\da-f]{8}$/u);
  expect(names(world).toSorted()).toEqual(["x", second]);
  expect(restoreTrash(world.main, second)).toMatchObject({ path: dir, branch: "feature/x" });
  expect(git(dir, "rev-parse", "HEAD")).toBe(again.head);
  expect(restoreTrash(world.main, "x")).toEqual({
    error: `${dir} is taken; move that away, then restore x again`,
  });
  git(world.main, "worktree", "move", dir, `${dir}-now`);
  expect(restoreTrash(world.main, "x")).toEqual({
    path: dir,
    branch: null,
    notes: [`feature/x is checked out in ${dir}-now; the worktree stays detached`],
  });
  expect(git(dir, "rev-parse", "HEAD")).toBe(first.head);
});

test("Given a trashed worktree, Then no sweep, dry run or branch sweep lists it", async () => {
  const world = setup();
  const { path: at } = trashed(world);
  for (const apply of [false, true]) {
    const swept = sweep(world, apply);
    expect(swept).toMatchObject({ removable: [], kept: [], removed: [], notes: [] });
    expect(sweepBranches(world.main, { apply, actor, forge: null }).kept).toEqual([]);
  }
  const out = await merged(world, slice(world, "y"), world.main);
  expect(out).toMatchObject({ landedRemoved: [], notes: [] });
  expect(existsSync(at)).toBe(true);
});

test("Given diff.relative=true and a sweep from a subdirectory, Then a branch whose change is outside it stays, as not landed", () => {
  const world = setup();
  commit(world.main, "docs/a.md");
  git(world.main, "push", "-q", "origin", "main");
  const dir = added(world, "x");
  put(dir, "docs/b.md");
  commit(dir, "secret.txt");
  git(world.main, "worktree", "remove", dir);
  commit(world.main, "docs/b.md", "x\n");
  git(world.main, "push", "-q", "origin", "main");
  git(world.main, "config", "diff.relative", "true");
  const from = path.join(world.main, "docs");
  expect(sweepBranches(from, { apply: true, actor, forge: null })).toMatchObject({
    deleted: [],
    kept: [expect.objectContaining({ name: "feature/x" })],
  });
  git(world.main, "worktree", "add", "-q", dir, "feature/x");
  expect(sweepWorktrees(from, { apply: true, actor, env: world.env }).removed).toEqual([]);
});

test("Given branches gc deleted, one of them twice in a day, Then each comes back from its backup ref at its last tip", () => {
  const world = setup();
  const drop = (name: string, file: string) => {
    git(world.main, "switch", "-q", "-c", name);
    const tip = commit(world.main, file);
    git(world.main, "switch", "-q", "main");
    git(world.main, "merge", "-q", "--ff-only", name);
    git(world.main, "push", "-q", "origin", "main");
    expect(sweepBranches(world.main, { apply: true, actor, forge: null }).deleted).toEqual([name]);
    return tip;
  };
  drop("feature/x", "one.txt");
  const second = drop("feature/x", "two.txt");
  // `feature` beside `feature/x`: one ref cannot be both a file and a directory.
  const plain = drop("feature", "three.txt");
  git(world.main, "gc", "-q", "--prune=now");
  expect(restoreTrash(world.main, "feature/x")).toEqual({
    path: null,
    branch: "feature/x",
    notes: [],
  });
  expect(git(world.main, "rev-parse", "feature/x")).toBe(second);
  git(world.main, "branch", "-D", "feature/x");
  expect(restoreTrash(world.main, "feature")).toMatchObject({ branch: "feature" });
  expect(git(world.main, "rev-parse", "feature")).toBe(plain);
  expect(restoreTrash(world.main, "nope")).toEqual({
    error: "nothing in the trash is named nope",
  });
});

test("Given trash entries of 13 and 15 days, When a merge ends, Then the older one and its branch are gone for good and the younger stays", async () => {
  const world = setup();
  trashed(world, "old");
  trashed(world, "young");
  const then = age(world, "old", 15);
  age(world, "young", 13);
  const out = await merged(world, slice(world, "y"), world.main);
  expect(out.notes).toEqual([
    `purged old from the trash (trashed ${then})`,
    `purged branch feature/old from the trash (trashed ${then})`,
  ]);
  expect(names(world).toSorted()).toEqual(["y", "young"]);
  expect(existsSync(path.join(trashDir(world), "old"))).toBe(false);
  expect(trashedBranches(world.main).map((branch) => branch.name)).not.toContain("feature/old");
  const ledger = readLedger(world.main);
  if (!ledger.ok) throw new Error(ledger.error);
  expect(ledger.value.rows).toContainEqual(
    expect.objectContaining({
      type: "cleanup.removed",
      purged: ["old"],
      purgedBranches: ["feature/old"],
    }),
  );
});

const PURGE_KEPT: { name: string; change: (world: World, at: string) => void; reason: string }[] = [
  {
    name: "got an edit",
    change: (_, at) => put(at, "wip.txt"),
    reason: "1 uncommitted change (wip.txt)",
  },
  {
    name: "got a commit",
    change: (_, at) => void commit(at, "later.txt"),
    reason: "it moved since it was trashed",
  },
  {
    name: "a process runs in",
    change: (_, at) => void (processes.table = [{ pid: 4242, name: "zsh", cwd: at }]),
    reason: "a process runs in it (zsh, pid 4242)",
  },
  {
    name: "a decision keeps",
    change: (world) => {
      const dir = path.join(managedWorktreeRoot(world.env), "proj", "x");
      const row = recordDecision(
        { cwd: world.main, actor, branch: null },
        { what: "keep it", why: "the user: keep it", keep: [`worktree:${dir}`] },
      );
      if (!row.ok) throw new Error(row.error);
    },
    reason: "keeps it",
  },
  {
    name: "a ledger nobody can read may keep",
    change: (world) => {
      const file = ledgerPath(world.main);
      if (!file.ok) throw new Error(file.error);
      writeFileSync(file.value, '{"type":"decision","keep":["branch:feat\n');
    },
    reason: "keep decisions cannot be read",
  },
];
for (const item of PURGE_KEPT)
  test(`Given a 15-day-old trash entry that ${item.name}, Then the purge keeps it and says why, and it still restores`, () => {
    const world = setup();
    const { path: at, dir } = trashed(world);
    age(world, "x", 15);
    item.change(world, at);
    const purge = purgeTrash(world.main, 14, world.env);
    expect(purge.purged).toEqual([]);
    const line = purgeLines(purge).find((text) => text.startsWith("kept x: "));
    expect(line).toContain(item.reason);
    expect(existsSync(at)).toBe(true);
    expect(restoreTrash(world.main, "x")).toMatchObject({ path: dir });
  });

test("Given a worktree git cannot move (a submodule), Then merge and gc keep it on its branch with git's reason, its node_modules link and build output too", async () => {
  const world = setup();
  const item = slice(world, "x");
  const { dir } = item;
  mkdirSync(path.join(gitDir(dir), "modules"));
  const target = path.join(world.root, "shared-modules");
  mkdirSync(target);
  symlinkSync(target, path.join(dir, "node_modules"), "junction");
  put(dir, "dist/i.js");
  const reason =
    "kept x: working trees containing submodules cannot be moved or removed; local feature/x stays too";
  const out = await merged(world, item, world.main);
  expect(out).toMatchObject({ worktreeRemoved: null, branchDeleted: false, notes: [reason] });
  git(world.main, "fetch", "-q", "origin");
  const swept = sweep(world);
  expect(swept).toMatchObject({ removed: [], notes: [reason.split(";")[0]] });
  expect(git(dir, "symbolic-ref", "HEAD")).toBe("refs/heads/feature/x");
  expect(lstatSync(path.join(dir, "node_modules")).isSymbolicLink()).toBe(true);
  expect(existsSync(path.join(dir, "dist", "i.js"))).toBe(true);
  expect(names(world)).toEqual([]);
  expect(git(world.main, "worktree", "list", "--porcelain")).not.toContain("locked");
});

test("Given the trash cannot be made (a file in its place), Then the worktree is untouched and reported", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  writeFileSync(trashDir(world), "in the way\n");
  const swept = sweep(world);
  expect(swept.removed).toEqual([]);
  expect(swept.notes).toEqual([expect.stringMatching(/^kept x: ./u)]);
  expect(git(item.dir, "status", "--porcelain", "--branch")).toBe("## feature/x");
  expect(readFileSync(trashDir(world), "utf8")).toBe("in the way\n");
  expect(git(world.main, "worktree", "list", "--porcelain")).not.toContain("locked");
});

test("Given a second sweep that takes the worktree while the first one checks it, Then it is trashed once and the first says who has it", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  let reads = 0;
  cwdProbe.list = () => {
    reads += 1;
    // The first sweep's last check reads the process table: the other sweep runs right then.
    if (reads === 2) expect(sweep(world).removed).toEqual([item.dir]);
    return [];
  };
  const swept = sweep(world);
  expect(swept).toMatchObject({
    removed: [],
    trashed: [],
    deletedBranches: [],
    notes: ["kept x: another cleanup took it"],
  });
  expect(names(world)).toEqual(["x"]);
  expect(restoreTrash(world.main, "x")).toEqual({
    path: item.dir,
    branch: "feature/x",
    notes: [],
  });
});

test("Given a cleanup killed after it locked a worktree and before it moved it, Then a restore frees it where it is at once", () => {
  const world = setup();
  const { dir, head, branch } = slice(world, "x");
  const stamp = ["workit-trash", new Date().toISOString(), branch, head, "x"].join(" ");
  git(world.main, "worktree", "lock", "--reason", stamp, dir);
  expect(restoreTrash(world.main, "x")).toEqual({ path: dir, branch, notes: [] });
  expect(git(dir, "status", "--porcelain", "--branch")).toBe(`## ${branch}`);
  expect(names(world)).toEqual([]);
});

test("Given a restore or a cleanup of 15 days ago that was cut short, so that its worktree is locked in its own place, Then the purge keeps it and names the restore", () => {
  const world = setup();
  const { dir, path: at } = trashed(world);
  age(world, "x", 15);
  git(world.main, "worktree", "move", "--force", "--force", at, dir);
  const purge = purgeTrash(world.main, 14, world.env);
  expect(purge.purged).toEqual([]);
  expect(purgeLines(purge)).toContain(
    `kept x: it is in its own place, ${dir}; workit gc --restore x finishes that`,
  );
  expect(existsSync(dir)).toBe(true);
  expect(restoreTrash(world.main, "x")).toMatchObject({ path: dir, branch: "feature/x" });
});

test("Given a restore while a sweep is about to take the same worktree, Then the sweep leaves it", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  let reads = 0;
  cwdProbe.list = () => {
    reads += 1;
    if (reads === 2) {
      sweep(world);
      expect(restoreTrash(world.main, "x")).toMatchObject({ path: item.dir });
    }
    return [];
  };
  const swept = sweep(world);
  expect(swept.removed).toEqual([]);
  expect(swept.kept).toEqual([
    expect.objectContaining({ reason: "restored from the trash in the last 24 hours" }),
  ]);
  expect(git(item.dir, "status", "--porcelain", "--branch")).toBe("## feature/x");
});

test("Given cleanups in several processes that take one worktree at the same moment, Then exactly one has it, the others say so, and it stays locked in the trash", async () => {
  const world = setup();
  const source = path.resolve(import.meta.dir, "../../packages/workit-core/src/core/cleanup.ts");
  const script = path.join(world.root, "take.ts");
  writeFileSync(
    script,
    `import { trashWorktree } from ${JSON.stringify(source)};
const [dir, branch, head, at] = process.argv.slice(2);
while (Date.now() < Number(at)) {}
console.log(JSON.stringify(trashWorktree(${JSON.stringify(world.main)}, dir, branch, head)));
`,
  );
  for (const name of ["p", "q", "r"]) {
    const item = slice(world, name);
    const at = String(Date.now() + 1_500);
    const run = async () => {
      const child = spawn(process.execPath, [script, item.dir, item.branch, item.head, at], {
        cwd: world.root,
        env: world.env,
        stdio: ["ignore", "pipe", "inherit"],
      });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      await new Promise((resolve) => child.on("close", resolve));
      return JSON.parse(stdout) as ReturnType<typeof trashWorktree>;
    };
    const out = await Promise.all(Array.from({ length: 6 }, run));
    const kept = out.flatMap((one) => ("kept" in one ? [one.kept] : []));
    expect(kept).toHaveLength(5);
    for (const why of kept)
      expect(why).toMatch(/^another cleanup(?: took it|, purge or restore is working on it)/u);
    expect(names(world)).toContain(name);
    expect(existsSync(path.join(trashDir(world), name, `${name}.txt`))).toBe(true);
  }
});

test("Given two sweeps in processes of their own at the same time, Then every merged worktree is in the trash once and restores", async () => {
  const world = setup();
  const items = ["p", "q", "r", "s"].map((name) => slice(world, name));
  git(world.main, "fetch", "-q", "origin");
  const source = path.resolve(import.meta.dir, "../../packages/workit-core/src/core/cleanup.ts");
  const script = path.join(world.root, "sweep.ts");
  writeFileSync(
    script,
    `import { sweepWorktrees } from ${JSON.stringify(source)};
const out = sweepWorktrees(${JSON.stringify(world.main)}, { apply: true, actor: ${JSON.stringify(actor)} });
console.log(JSON.stringify(out.removed));
`,
  );
  const run = () =>
    new Promise<string[]>((resolve, reject) => {
      const child = spawn(process.execPath, [script], {
        cwd: world.root,
        env: world.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)),
      );
    });
  const removed = (await Promise.all([run(), run()])).flat();
  // Whatever a lost race left behind, the next sweep takes.
  removed.push(...sweep(world).removed);
  expect(removed.toSorted()).toEqual(items.map((item) => item.dir));
  expect(names(world).toSorted()).toEqual(["p", "q", "r", "s"]);
  for (const item of items) {
    expect(restoreTrash(world.main, path.basename(item.dir))).toMatchObject({
      path: item.dir,
      branch: item.branch,
    });
    expect(git(item.dir, "rev-parse", "HEAD")).toBe(item.head);
  }
});

test("Given a second entry that an older Workit named x-2, Then it is listed under that name, restored to its place, and purged", () => {
  const world = setup();
  const { path: at, dir } = trashed(world);
  // Its lock reason has the old place; only the name in the trash differs.
  git(world.main, "worktree", "move", "--force", "--force", at, `${at}-2`);
  expect(trashEntries(world.main)).toMatchObject([{ name: "x-2", from: dir }]);
  expect(restoreTrash(world.main, "x-2")).toMatchObject({ path: dir, branch: "feature/x" });
  const other = trashed(world, "y");
  git(world.main, "worktree", "move", "--force", "--force", other.path, `${other.path}-2`);
  expect(purgeTrash(world.main, -1, world.env).purged).toMatchObject([{ name: "y-2" }]);
});

/** The scratch dir of slice `name`, with one file in it. */
const scratchOf = (world: World, name: string) => {
  const dir = path.join(world.state, "scratch", "proj", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, "repro.sh"), `${name}\n`);
  return dir;
};
const scratchTrash = (world: World) => path.join(world.state, "scratch", "proj", ".trash");

for (const by of ["a merge", "gc"])
  test(`Given a slice with a worker scratch and one of its race attempts, When ${by} trashes its worktree, Then both wait in the trash and a restore brings them back`, async () => {
    const world = setup();
    const item = slice(world, "x");
    const dirs = [scratchOf(world, "x"), scratchOf(world, "x+try1")];
    const other = scratchOf(world, "y");
    if (by === "gc") {
      git(world.main, "fetch", "-q", "origin");
      expect(sweep(world).removedScratch).toEqual(dirs);
    } else expect((await merged(world, item, world.main)).scratchRemoved).toEqual(dirs);
    for (const dir of dirs) expect(existsSync(dir)).toBe(false);
    expect(readFileSync(path.join(scratchTrash(world), "x", "x", "repro.sh"), "utf8")).toBe("x\n");

    expect(restoreTrash(world.main, "x")).toEqual({
      path: item.dir,
      branch: "feature/x",
      notes: dirs.map((dir) => `its worker scratch is back in ${dir}`),
    });
    expect(readFileSync(path.join(dirs[0], "repro.sh"), "utf8")).toBe("x\n");
    expect(readFileSync(path.join(dirs[1], "repro.sh"), "utf8")).toBe("x+try1\n");
    expect(existsSync(scratchTrash(world))).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

test("Given a trashed scratch whose place a later slice took, When its worktree is restored, Then neither scratch is lost and the note says where the old one is", () => {
  const world = setup();
  const dir = scratchOf(world, "x");
  trashed(world);
  scratchOf(world, "x");
  writeFileSync(path.join(dir, "repro.sh"), "the later one\n");
  const old = path.join(scratchTrash(world), "x", "x");
  const back = restoreTrash(world.main, "x");
  expect(back).toMatchObject({ notes: [`its worker scratch stays in ${old}: ${dir} is taken`] });
  expect(readFileSync(path.join(dir, "repro.sh"), "utf8")).toBe("the later one\n");
  expect(readFileSync(path.join(old, "repro.sh"), "utf8")).toBe("x\n");
});

test("Given trash entries of 15 days with a scratch, When they are purged, Then the scratch goes too, but a KEEP file or a process in one keeps its entry", () => {
  const world = setup();
  for (const name of ["x", "y", "z"]) scratchOf(world, name);
  for (const name of ["x", "y", "z"]) trashed(world, name);
  for (const name of ["x", "y", "z"]) age(world, name, 15);
  const at = (name: string) => path.join(scratchTrash(world), name, name);
  writeFileSync(path.join(at("y"), "KEEP"), "");
  processes.table = [{ pid: 4242, name: "node", cwd: at("z") }];
  const purge = purgeTrash(world.main, 14, world.env);
  expect(purge.purged.map((entry) => entry.name)).toEqual(["x"]);
  expect(purge.kept.filter(({ name }) => !name.includes("/"))).toEqual([
    { name: "y", reason: `its worker scratch ${at("y")} holds a KEEP file` },
    { name: "z", reason: `its worker scratch ${at("z")}: a process runs in it (node, pid 4242)` },
  ]);
  expect(existsSync(at("x"))).toBe(false);
  for (const name of ["y", "z"]) expect(existsSync(path.join(at(name), "repro.sh"))).toBe(true);
  rmSync(path.join(at("y"), "KEEP"));
  processes.table = [];
  expect(purgeTrash(world.main, 14, world.env).purged).toHaveLength(2);
  expect(existsSync(scratchTrash(world))).toBe(false);
});

test("Given a scratch that is most of an entry's size, Then the size limit counts it", () => {
  const world = setup();
  writeFileSync(path.join(scratchOf(world, "x"), "big.bin"), Buffer.alloc(200_000));
  trashed(world);
  age(world, "x", 2);
  const purge = purgeTrash(world.main, 14, world.env, { bytes: 100_000 });
  expect(purge.purged).toEqual([expect.objectContaining({ name: "x", early: true })]);
});

/** Make a restored worktree look unused for two days, so that a sweep takes it again. */
const rested = (dir: string) => {
  const past = new Date(Date.now() - 2 * DAY);
  for (const file of ["HEAD", "workit-restored"].map((name) => path.join(gitDir(dir), name)))
    if (existsSync(file)) utimesSync(file, past, past);
};

for (const restore of ["done", "killed half way"])
  test(`Given a restore that was ${restore}, its worktree moved to another name and a new slice with a scratch in the old place, When both are trashed and the first is purged or restored, Then the new slice's scratch stays`, async () => {
    const world = setup();
    const item = slice(world, "x");
    scratchOf(world, "x");
    git(world.main, "fetch", "-q", "origin");
    sweep(world);
    if (restore === "done") {
      restoreTrash(world.main, "x");
    } else {
      const script = path.join(world.root, "killed.ts");
      writeFileSync(
        script,
        `import fs from "node:fs";
import { restoreTrash } from ${JSON.stringify(path.resolve(import.meta.dir, "../../packages/workit-core/src/core/cleanup.ts"))};
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (String(to) === ${JSON.stringify(path.join(world.state, "scratch", "proj", "x"))}) process.kill(process.pid, "SIGKILL");
};
restoreTrash(${JSON.stringify(world.main)}, "x");
`,
      );
      const child = spawn(process.execPath, [script], { cwd: world.root, env: world.env });
      // Windows has no signals: a killed child ends with an exit code there.
      const died = await new Promise((done) =>
        child.on("close", (code, signal) => done(signal ?? code)),
      );
      if (process.platform === "win32") expect(died).not.toBe(0);
      else expect(died).toBe("SIGKILL");
      git(world.main, "worktree", "unlock", item.dir);
    }
    git(world.main, "worktree", "move", item.dir, `${item.dir}old`);
    rested(`${item.dir}old`);
    git(world.main, "worktree", "add", "-q", "-b", "feature/x2", item.dir, "origin/main");
    commit(item.dir, "x2.txt");
    land(world, item.dir, "x2");
    writeFileSync(path.join(scratchOf(world, "x"), "repro.sh"), "the new one\n");
    git(world.main, "fetch", "-q", "origin");
    expect(sweep(world).removed.toSorted()).toEqual([item.dir, `${item.dir}old`]);
    const fresh = path.join(scratchTrash(world), "x", "x", "repro.sh");
    expect(readFileSync(fresh, "utf8")).toBe("the new one\n");

    expect(restoreTrash(world.main, "xold")).toMatchObject({ path: `${item.dir}old` });
    expect(readFileSync(fresh, "utf8")).toBe("the new one\n");
    rested(`${item.dir}old`);
    sweep(world);
    age(world, "xold", 15);
    const purge = purgeTrash(world.main, 14, world.env);
    expect(purge.purged.map((entry) => entry.name)).toEqual(["xold"]);
    expect(readFileSync(fresh, "utf8")).toBe("the new one\n");
    expect(restoreTrash(world.main, "x")).toMatchObject({ path: item.dir });
    expect(readdirSync(path.join(world.state, "scratch", "proj", "x"))).toEqual(["repro.sh"]);
  });

test("Given a trashed scratch without its mark, Then neither a purge nor a restore touches it, and both name it", () => {
  const world = setup();
  const dir = scratchOf(world, "x");
  trashed(world);
  age(world, "x", 15);
  const at = path.join(scratchTrash(world), "x", "x");
  rmSync(at, { recursive: true });
  mkdirSync(at);
  writeFileSync(path.join(at, "mine.md"), "mine\n");
  const why = "nothing in it says that it belongs to this entry";
  expect(purgeTrash(world.main, 14, world.env)).toMatchObject({
    purged: [],
    kept: [{ name: "x", reason: `its worker scratch ${at}: ${why}` }, {}],
  });
  expect(restoreTrash(world.main, "x")).toMatchObject({
    notes: [`its worker scratch stays in ${at}: ${why}`],
  });
  expect(readFileSync(path.join(at, "mine.md"), "utf8")).toBe("mine\n");
  expect(existsSync(dir)).toBe(false);
});
