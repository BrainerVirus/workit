// What a cleanup cut short, a state dir that is away and a full trash may cost:
// at most a restore. Also the merge's own mark, where patch ids miss a squash.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  emptyTrash,
  managedWorktreeRoot,
  purgeLines,
  purgeTrash,
  restoreTrash,
  sweepBranches,
  trashEntries,
  trashedBranches,
} from "@/packages/workit-core/src/core/cleanup";
import { recordDecision } from "@/packages/workit-core/src/ledger";
import { pasteBoard, posix, printedAfter, SHELLS } from "@/test/shared/helpers/paste";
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
const trashDir = (world: World) => path.join(managedWorktreeRoot(world.env), "proj", ".trash");
const names = (world: World) =>
  trashEntries(world.main)
    .map((entry) => entry.name)
    .toSorted();

/** Merged slices, swept one by one, so the first is the oldest in the trash. */
const trashed = (world: World, ...all: string[]) =>
  all.map((name) => {
    const item = slice(world, name);
    git(world.main, "fetch", "-q", "origin");
    expect(sweep(world).removed).toEqual([item.dir]);
    return { ...item, path: path.join(trashDir(world), name) };
  });

/** Make a trash entry and its branch's backup ref look `days` old. */
const age = (world: World, name: string, days: number) => {
  const entry = trashEntries(world.main).find((item) => item.name === name);
  if (!entry) throw new Error(`${name} is not in the trash`);
  const then = new Date(Date.now() - days * DAY).toISOString();
  const stamp = ["workit-trash", then, entry.branch ?? "-", entry.head, name].join(" ");
  // The admin dir, not the path: the tree may be away.
  writeFileSync(path.join(world.main, ".git", "worktrees", name, "locked"), `${stamp}\n`);
  for (const { ref, tip, name: branch } of trashedBranches(world.main)) {
    if (branch !== entry.branch) continue;
    git(world.main, "update-ref", "-d", ref);
    const old = then.slice(0, 10).replaceAll("-", "");
    git(world.main, "update-ref", `refs/workit/trash/${old}/${branch}`, tip);
  }
};

/** A slice that edits line 1 of a file whose line 4 the trunk changed meanwhile, squash-merged. */
const nearby = (world: World) => {
  const lines = (first: string, fourth: string) => `${first}\n2\n3\n${fourth}\n5\n6\n7\n8\n`;
  commit(world.main, "n.txt", lines("1", "4"));
  git(world.main, "push", "-q", "origin", "main");
  const dir = added(world, "x");
  commit(dir, "n.txt", lines("mine", "4"));
  commit(forgeClone(world), "n.txt", lines("1", "theirs"));
  git(forgeClone(world), "push", "-q", "origin", "main");
  return land(world, dir, "x");
};

const shellIn = (dir: string) => [{ pid: 4242, name: "zsh", cwd: dir }];

test("Given a slice next to a later trunk change, When it merges from inside, Then the same merge moves it to the trash", async () => {
  const world = setup();
  const item = nearby(world);
  const out = await merged(world, item);
  expect(out).toMatchObject({ worktreeRemoved: item.dir, branchDeleted: true, notes: [] });
  expect(restoreTrash(world.main, "x")).toMatchObject({ path: item.dir, branch: "feature/x" });
});

for (const more of [false, true])
  test(`Given such a slice that was in use when it merged${more ? ", with one more commit since" : ""}, When gc sweeps, Then it ${more ? "stays" : "goes to the trash"}`, async () => {
    const world = setup();
    const item = nearby(world);
    put(item.dir, "wip.txt");
    await merged(world, item, world.main);
    expect(existsSync(item.dir)).toBe(true);
    rmSync(path.join(item.dir, "wip.txt"));
    if (more) commit(item.dir, "later.txt");
    const swept = sweep(world);
    expect(swept.removed).toEqual(more ? [] : [item.dir]);
    expect(branches(world)).toEqual(more ? ["feature/x", "main"] : ["main"]);
  });

test("Given such a slice whose new branch starts at the merged commit, Then the mark does not count for it", async () => {
  const world = setup();
  const item = nearby(world);
  put(item.dir, "wip.txt");
  await merged(world, item, world.main);
  rmSync(path.join(item.dir, "wip.txt"));
  git(item.dir, "switch", "-q", "-c", "feature/next");
  expect(sweep(world).removed).toEqual([]);
});

/** What a cleanup killed after its lock leaves; `moved`: killed after its move. */
const cutShort = (world: World, moved: boolean) => {
  const item = slice(world, "x");
  const at = new Date(Date.now() - DAY).toISOString();
  const stamp = ["workit-trash", at, item.branch, item.head, "x"].join(" ");
  git(world.main, "worktree", "lock", "--reason", stamp, item.dir);
  if (!moved) return item;
  mkdirSync(trashDir(world));
  const to = path.join(trashDir(world), "x");
  git(world.main, "worktree", "move", "--force", "--force", item.dir, to);
  return item;
};

test("Given a cleanup killed after the lock, When the merge cleanup runs again, Then the branch stays and the note names the restore", async () => {
  const world = setup();
  const item = cutShort(world, false);
  const out = await merged(world, item, world.main);
  expect(out.branchDeleted).toBe(false);
  expect(out.notes).toEqual([
    `kept local feature/x: it is checked out in ${item.dir}, which a cleanup did not finish moving; workit gc --restore x undoes that`,
  ]);
  expect(sweepBranches(world.main, { apply: true, actor, forge: null }).kept).toEqual([
    { name: "feature/x", reason: `checked out in ${item.dir}` },
  ]);
  expect(restoreTrash(world.main, "x")).toEqual({
    path: item.dir,
    branch: "feature/x",
    notes: [],
  });
});

test("Given a cleanup killed after the move, When the merge cleanup runs again, Then the tree is detached first, the branch goes, and a restore brings both back", async () => {
  const world = setup();
  const item = cutShort(world, true);
  const out = await merged(world, item, world.main);
  expect(out).toMatchObject({ branchDeleted: true, notes: [] });
  expect(git(path.join(trashDir(world), "x"), "rev-parse", "HEAD")).toBe(item.head);
  expect(restoreTrash(world.main, "x")).toEqual({
    path: item.dir,
    branch: "feature/x",
    notes: [],
  });
  expect(git(item.dir, "status", "--porcelain", "--branch")).toBe("## feature/x");
});

test("Given a trashed tree whose branch an older Workit deleted under it, Then a restore makes the branch again at the recorded commit", () => {
  const world = setup();
  const item = cutShort(world, true);
  git(world.main, "update-ref", "-d", "refs/heads/feature/x");
  expect(restoreTrash(world.main, "x")).toEqual({
    path: item.dir,
    branch: "feature/x",
    notes: [],
  });
  expect(git(item.dir, "rev-parse", "HEAD")).toBe(item.head);
  expect(git(item.dir, "status", "--porcelain")).toBe("");
});

test("Given a cleanup killed while it makes the lock, Then no empty lock is left and the next sweep takes the worktree", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  const source = path.resolve(import.meta.dir, "../../packages/workit-core/src/core/cleanup.ts");
  const script = path.join(world.root, "killed.ts");
  writeFileSync(
    script,
    `import fs from "node:fs";
import { trashWorktree } from ${JSON.stringify(source)};
const die = () => process.kill(process.pid, "SIGKILL");
const write = fs.writeFileSync;
// Killed right after the file \`locked\` exists, or right before it would.
const link = fs.linkSync;
fs.linkSync = (from, to) => (String(to).endsWith("locked") ? die() : link(from, to));
fs.writeFileSync = (file, text, options) => {
  if (!String(file).endsWith("locked")) return write(file, text, options);
  write(file, "", options);
  die();
};
trashWorktree(${JSON.stringify(world.main)}, ${JSON.stringify(item.dir)}, "feature/x", ${JSON.stringify(item.head)});
console.log("survived");
`,
  );
  const run = spawnSync(process.execPath, [script], {
    cwd: world.root,
    env: world.env,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(run.stdout).toBe("");
  expect(existsSync(path.join(gitDir(item.dir), "locked"))).toBe(false);
  expect(sweep(world).removed).toEqual([item.dir]);
});

test("Given a lock the user made without a reason, which git writes as an empty file, Then no sweep touches it however old, and the line names the unlock", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  git(world.main, "worktree", "lock", item.dir);
  const old = new Date(Date.now() - DAY);
  utimesSync(path.join(gitDir(item.dir), "locked"), old, old);
  const swept = sweep(world);
  expect(swept.removed).toEqual([]);
  expect(swept.kept).toEqual([
    expect.objectContaining({
      reason: `locked without a reason; if you did not lock it, git worktree unlock ${process.platform === "win32" ? `'${item.dir}'` : item.dir}`,
    }),
  ]);
  expect(existsSync(path.join(gitDir(item.dir), "locked"))).toBe(true);
});

for (const again of [false, true])
  test(`Given a state dir that moved away${again ? ", with a new trash in its old place" : ""}, Then no purge drops anything and says why; back in place, the entry restores`, () => {
    const world = setup();
    const [item] = trashed(world, "x");
    age(world, "x", 20);
    const away = `${world.state}-away`;
    renameSync(world.state, away);
    if (again) mkdirSync(trashDir(world), { recursive: true });
    for (const purge of [
      purgeTrash(world.main, 14, world.env),
      emptyTrash(world.main, actor, world.env),
    ]) {
      expect(purge).toMatchObject({ purged: [], branches: [] });
      expect(purgeLines(purge)).toEqual([
        expect.stringContaining(`kept x: ${item.path} cannot be reached`),
        "kept feature/x: its worktree x stays in the trash",
      ]);
    }
    expect(restoreTrash(world.main, "x")).toEqual({
      error: expect.stringContaining(`its commit is ${item.head}`),
    });
    expect(names(world)).toEqual(["x"]);
    rmSync(world.state, { recursive: true, force: true });
    renameSync(away, world.state);
    expect(restoreTrash(world.main, "x")).toMatchObject({ path: item.dir, branch: "feature/x" });
  });

test("Given two expired entries, one deleted by hand, Then the purge drops both and the empty trash dir", () => {
  const world = setup();
  const [, hand] = trashed(world, "x", "y");
  age(world, "x", 20);
  age(world, "y", 19);
  rmSync(hand.path, { recursive: true });
  const purge = purgeTrash(world.main, 14, world.env);
  expect(purge.purged.map((entry) => entry.name)).toEqual(["x", "y"]);
  expect(purge.kept).toEqual([]);
  expect(existsSync(trashDir(world))).toBe(false);
});

test("Given a slice merged from inside that got a change in the trash, When it is purged now, Then the backup of its branch stays with it", async () => {
  const world = setup();
  const item = slice(world, "x");
  await merged(world, item);
  put(path.join(trashDir(world), "x"), "wip.txt");
  expect(emptyTrash(world.main, actor, world.env)).toMatchObject({ purged: [], branches: [] });
  expect(restoreTrash(world.main, "x")).toMatchObject({ path: item.dir, branch: "feature/x" });
  expect(git(world.main, "rev-parse", "feature/x")).toBe(item.head);
});

test("Given an entry without a record whose state dir was replaced by a new one, Then no purge takes it as deleted by hand", () => {
  const world = setup();
  const [item] = trashed(world, "x");
  age(world, "x", 20);
  rmSync(path.join(world.main, ".git", "worktrees", "x", "workit-trashed.json"));
  renameSync(world.state, `${world.state}-away`);
  mkdirSync(trashDir(world), { recursive: true });
  const purge = purgeTrash(world.main, 14, world.env);
  expect(purge.purged).toEqual([]);
  expect(purge.kept[0].reason).toContain(`${item.path} cannot be reached`);
  expect(names(world)).toEqual(["x"]);
  // The command it leaves to the user forgets the entry, pasted anywhere.
  const board = pasteBoard();
  try {
    const [shell] = posix ? SHELLS : [];
    if (!shell) return;
    const ran = board.paste(shell, printedAfter(purge.kept[0].reason, "the user runs `"));
    expect(ran.code, ran.out).toBe(0);
    expect(git(world.main, "worktree", "list")).not.toContain(item.path);
  } finally {
    board.cleanup();
  }
});

/** A slice with a 100 kB file, so a trash of them has a known size. */
const big = (world: World, name: string, days: number) => {
  const dir = added(world, name);
  commit(dir, `${name}.bin`, Buffer.alloc(100_000, name));
  land(world, dir, name);
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([dir]);
  age(world, name, days);
  return path.join(trashDir(world), name);
};

test("Given a trash over its limit, Then the oldest entries go until it fits, each with a line that says so, and their commits stay under the backup refs", () => {
  const world = setup();
  for (const [at, name] of ["a", "b", "c", "d"].entries()) big(world, name, 9 - at);
  expect(purgeTrash(world.main, 14, world.env).purged).toEqual([]);
  const purge = purgeTrash(world.main, 14, world.env, { bytes: 250_000 });
  expect(purge.purged.map((entry) => entry.name)).toEqual(["a", "b"]);
  expect(purgeLines(purge)[0]).toMatch(
    /^purged a from the trash \(trashed .+\): the oldest one, and the trash was over its size limit$/u,
  );
  expect(names(world)).toEqual(["c", "d"]);
  expect(restoreTrash(world.main, "feature/a")).toMatchObject({ branch: "feature/a" });
});

test("Given a trash over its limit whose oldest entries are changed or kept by decision, Then they stay, the next one goes, and never one of the last 24 hours, which the lines say", () => {
  const world = setup();
  const [a] = ["a", "b", "c", "d"].map((name, at) => big(world, name, 9 - at));
  for (const name of ["e", "f"]) big(world, name, 0.9);
  put(a, "wip.txt");
  const row = recordDecision(
    { cwd: world.main, actor, branch: null },
    { what: "keep it", why: "the user: keep it", keep: ["branch:feature/b"] },
  );
  if (!row.ok) throw new Error(row.error);
  const purge = purgeTrash(world.main, 14, world.env, { bytes: 0 });
  expect(purge.purged.map((entry) => entry.name)).toEqual(["c", "d"]);
  expect(purgeLines(purge).at(-1)).toBe(
    "the trash is over its size limit; what was trashed in the last 24 hours stays",
  );
  expect(purge.kept).toEqual([
    {
      name: "a",
      reason: "1 uncommitted change (wip.txt) (the trash is over its size limit)",
    },
    {
      name: "b",
      reason: `decision ${row.value.id} keeps it (the trash is over its size limit)`,
    },
  ]);
  expect(names(world)).toEqual(["a", "b", "e", "f"]);
});

test("Given fresh trash, When it is purged now, Then all goes with its branch backups except what is in use", () => {
  const world = setup();
  const [, used] = trashed(world, "x", "y");
  processes.table = shellIn(used.path);
  const purge = emptyTrash(world.main, actor, world.env);
  expect(purge.purged.map((entry) => entry.name)).toEqual(["x"]);
  expect(purge.kept).toEqual([
    { name: "y", reason: "a process runs in it (zsh, pid 4242)" },
    { name: "feature/y", reason: "its worktree y stays in the trash" },
  ]);
  expect(purge.recorded).toEqual({ id: expect.any(String) });
  expect(names(world)).toEqual(["y"]);
});
