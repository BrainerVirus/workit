// A slice worktree `pr merge` ran inside goes without anyone asking: the merge
// detaches it, marks it landed and removes it once no process has its cwd
// there, at the end of that merge or at the next one. Work that exists only
// there, a session that is active and a scratch dir holding a KEEP file stay.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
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
  cleanupLines,
  cwdProbe,
  managedWorktreeRoot,
  sweepWorktrees,
  type ProcessCwd,
} from "@/packages/workit-core/src/core/cleanup";
import { markerFile } from "@/packages/workit-core/src/core/live-session";
import { ledgerPath, readLedger, recordDecision } from "@/packages/workit-core/src/ledger";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { removeDir } from "@/test/shared/helpers/remove-dir";

setDefaultTimeout(spawnHeavyTimeout());

const roots: string[] = [];
const children: ChildProcess[] = [];
const probe = { ...cwdProbe };
/** The processes the fake table shows; a test adds to it. */
let table: ProcessCwd[] = [];
const fakeTable = () => {
  cwdProbe.list = () => table;
};
afterEach(() => {
  Object.assign(cwdProbe, probe);
  table = [];
  for (const child of children.splice(0)) child.kill("SIGKILL");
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

const commit = (cwd: string, file: string) => {
  writeFileSync(path.join(cwd, file), `${file}\n`);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `add ${file}`);
  return git(cwd, "rev-parse", "HEAD");
};

/** <root>/proj on main with a bare origin; managed slices under <root>/state. */
const setup = () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-landed-")));
  roots.push(root);
  const main = path.join(root, "proj");
  const bare = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "init", "-q", "-b", "main", main);
  git(main, "config", "user.email", "t@t");
  git(main, "config", "user.name", "t");
  git(main, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(main, ".gitignore"), "node_modules/\ndist/\nprivate/\n.env\n");
  commit(main, "a.txt");
  git(main, "remote", "add", "origin", bare);
  git(main, "push", "-q", "origin", "main");
  const state = path.join(root, "state");
  const env = { ...process.env, WORKIT_STATE_DIR: state };
  return { root, main, bare, state, env };
};
type World = ReturnType<typeof setup>;

/** A managed slice on feature/<name> with one commit, squash-merged onto origin/main. */
const slice = (world: World, name: string) => {
  const dir = path.join(managedWorktreeRoot(world.env), "proj", name);
  mkdirSync(path.dirname(dir), { recursive: true });
  git(world.main, "worktree", "add", "-q", "-b", `feature/${name}`, dir, "main");
  const head = commit(dir, `${name}.txt`);
  const clone = path.join(world.root, `squash-${name}`);
  git(world.root, "clone", "-q", world.bare, clone);
  git(clone, "config", "user.email", "t@t");
  git(clone, "config", "user.name", "t");
  git(clone, "config", "commit.gpgsign", "false");
  git(clone, "fetch", "-q", world.main, `feature/${name}`);
  git(clone, "merge", "-q", "--squash", "FETCH_HEAD");
  git(clone, "commit", "-q", "-m", `feat: ${name}`);
  git(clone, "push", "-q", "origin", "main");
  return { dir, head, branch: `feature/${name}` };
};
type Slice = ReturnType<typeof slice>;

/** What `pr merge` runs once the merge landed, from inside the slice unless `cwd` says otherwise. */
const merged = (world: World, item: Slice, cwd = item.dir) =>
  cleanupAfterMerge(cwd, item.branch, item.head, { actor, trigger: "pr merge", env: world.env });

const sweep = (world: World, apply = true) =>
  sweepWorktrees(world.main, { apply, actor, env: world.env });

const branches = (world: World) =>
  git(world.main, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");

const marker = (world: World, dir: string, session: string, ageMs = 0) => {
  const file = markerFile(dir, world.state);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      session,
      leads: [session],
      host: "opencode",
      pid: process.pid,
      pidStart: null,
      machine: os.hostname(),
      checkout: dir,
      heartbeatAt: new Date(Date.now() - ageMs).toISOString(),
    }),
  );
};

const shell = (dir: string): ProcessCwd => ({ pid: 4242, name: "zsh", cwd: dir });

test("Given a clean merged slice nothing runs in, When the merge ends, Then the worktree and its branch are gone and the ledger names it", async () => {
  const world = setup();
  fakeTable();
  const item = slice(world, "x");
  marker(world, item.dir, "lead-1");
  const out = await merged(world, item);
  expect(out).toMatchObject({
    worktreeRemoved: item.dir,
    branchDeleted: true,
    switched: null,
    notes: [],
  });
  expect(existsSync(item.dir)).toBe(false);
  expect(branches(world)).toEqual(["main"]);
  const ledger = readLedger(world.main);
  if (!ledger.ok) throw new Error(ledger.error);
  const rows = ledger.value.rows.filter((row) => row.type === "cleanup.removed");
  expect(rows.flatMap((row) => row.worktrees as string[])).toEqual([item.dir]);
  expect(rows.every((row) => row.trigger === "pr merge")).toBe(true);
});

test("Given the main checkout on another branch, When a slice's merge ends, Then the slice never takes the trunk and the trunk branch stays", async () => {
  const world = setup();
  fakeTable();
  git(world.main, "switch", "-q", "-c", "feature/other");
  const item = slice(world, "x");
  table = [shell(item.dir)];
  const out = await merged(world, item);
  expect(out.switched?.to).toBe("origin/main (detached)");
  table = [];
  expect(sweep(world).removed).toEqual([item.dir]);
  expect(branches(world).toSorted()).toEqual(["feature/other", "main"]);
});

test.if(process.platform === "linux")(
  "Given a real process whose cwd is in the slice, Then the merge detaches and keeps it, naming the process; the next merge removes it once the process ended (Linux reads /proc)",
  async () => {
    const world = setup();
    const item = slice(world, "x");
    const held = path.join(item.dir, "sub");
    mkdirSync(held);
    const child = spawn("sleep", ["60"], { cwd: held, stdio: "ignore" });
    children.push(child);
    await new Promise((resolve) => child.once("spawn", resolve));
    const first = await merged(world, item);
    expect(first).toMatchObject({ worktreeRemoved: null, branchDeleted: true });
    expect(first.notes).toEqual([
      expect.stringContaining(`has landed: a process runs in it (sleep, pid ${child.pid})`),
    ]);
    expect(existsSync(item.dir)).toBe(true);
    const ended = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await ended;
    const next = slice(world, "y");
    const second = await merged(world, next, world.main);
    expect(second).toMatchObject({ worktreeRemoved: next.dir, landedRemoved: [item.dir] });
    expect(cleanupLines(second, next.branch)).toContainEqual(
      expect.stringMatching(
        /^moved x to the trash \(kept until .+\); undo: workit gc --restore x$/u,
      ),
    );
    expect(existsSync(item.dir)).toBe(false);
  },
);

test("Given a host whose process table cannot be read, Then the slice waits for the next sweep", async () => {
  const world = setup();
  cwdProbe.list = () => null;
  const item = slice(world, "x");
  const out = await merged(world, item);
  expect(out.worktreeRemoved).toBeNull();
  expect(out.notes.join("\n")).toContain("has landed; the next `workit pr merge`");
  expect(existsSync(item.dir)).toBe(true);
  expect(sweep(world).removed).toEqual([item.dir]);
});

const HELD = [
  {
    name: "an uncommitted file",
    change: (dir: string) => writeFileSync(path.join(dir, "wip.txt"), "unsaved\n"),
    reason: "1 uncommitted change (wip.txt)",
  },
  {
    name: "an unpushed commit",
    change: (dir: string) => void commit(dir, "later.txt"),
    reason: "it moved since its merge",
  },
  {
    name: "an ignored .env",
    change: (dir: string) => writeFileSync(path.join(dir, ".env"), "SECRET=1\n"),
    reason: "ignored files that are not regenerable (.env)",
  },
  {
    name: "a new branch for the next change",
    change: (dir: string) => void git(dir, "switch", "-q", "-c", "feature/next"),
    reason: "it moved since its merge",
  },
] as const;

for (const item of HELD)
  test(`Given a landed slice that then got ${item.name}, When another merge and gc sweep, Then it stays and both say why`, async () => {
    const world = setup();
    fakeTable();
    const first = slice(world, "x");
    table = [shell(first.dir)];
    await merged(world, first);
    table = [];
    item.change(first.dir);
    const second = await merged(world, slice(world, "y"), world.main);
    expect(second.landedRemoved).toEqual([]);
    expect(second.notes).toEqual([expect.stringContaining(`${first.dir} has landed: `)]);
    expect(second.notes[0]).toContain(item.reason);
    const swept = sweep(world);
    expect(swept.removed).toEqual([]);
    expect(swept.kept).toEqual([expect.objectContaining({ path: first.dir })]);
    expect(existsSync(first.dir)).toBe(true);
  });

test("Given a slice dirty when it merged, Then its branch stays too, and once it is clean the next merge removes both", async () => {
  const world = setup();
  fakeTable();
  const first = slice(world, "x");
  writeFileSync(path.join(first.dir, "wip.txt"), "unsaved\n");
  const kept = await merged(world, first);
  expect(kept.notes).toEqual([expect.stringContaining("1 uncommitted change (wip.txt)")]);
  expect(branches(world)).toContain("feature/x");
  git(first.dir, "clean", "-fq");
  const second = await merged(world, slice(world, "y"), world.main);
  expect(second.landedRemoved).toEqual([first.dir]);
  expect(branches(world)).toEqual(["main"]);
});

test("Given the user kept a landed worktree by decision, Then no sweep removes it", async () => {
  const world = setup();
  fakeTable();
  const item = slice(world, "x");
  table = [shell(item.dir)];
  await merged(world, item);
  table = [];
  const row = recordDecision(
    { cwd: world.main, actor, branch: null },
    { what: "keep it", why: "the user: keep it", keep: [`worktree:${item.dir}`] },
  );
  if (!row.ok) throw new Error(row.error);
  const swept = sweep(world);
  expect(swept.removed).toEqual([]);
  expect(swept.kept).toEqual([
    expect.objectContaining({ reason: `decision ${row.value.id} keeps it` }),
  ]);
});

for (const how of ["gc", "merge"] as const)
  test(`Given another session that becomes active between the check and the removal (${how}), Then the re-check keeps the worktree`, async () => {
    const world = setup();
    const item = slice(world, "x");
    git(world.main, "fetch", "-q", "origin");
    // The first read of the process table is part of the check: the session arrives during it.
    let reads = 0;
    cwdProbe.list = () => {
      reads += 1;
      if (reads === 1) marker(world, item.dir, "someone-else");
      return [];
    };
    const reason = "another live session works in it (someone-else";
    if (how === "gc") {
      const swept = sweep(world);
      expect(swept.removable).toHaveLength(1);
      expect(swept.removed).toEqual([]);
      expect(swept.kept).toEqual([
        expect.objectContaining({ path: item.dir, reason: expect.stringContaining(reason) }),
      ]);
    } else {
      const out = await merged(world, item, world.main);
      expect(out).toMatchObject({ worktreeRemoved: null, branchDeleted: false });
      expect(out.notes).toEqual([expect.stringContaining(reason)]);
    }
    expect(existsSync(item.dir)).toBe(true);
    expect(branches(world)).toContain("feature/x");
  });

test("Given a node_modules symlink and build output alone in an unignored directory, Then both are regenerable and the link's target is untouched; an ignored dir of one's own is not", async () => {
  const world = setup();
  fakeTable();
  const item = slice(world, "x");
  const target = path.join(world.root, "shared-modules");
  mkdirSync(target);
  writeFileSync(path.join(target, "lib.js"), "lib\n");
  symlinkSync(target, path.join(item.dir, "node_modules"), "junction");
  mkdirSync(path.join(item.dir, "packages", "gone", "dist"), { recursive: true });
  writeFileSync(path.join(item.dir, "packages", "gone", "dist", "index.js"), "built\n");
  // Not ignored-by-name build output: the whole private/ dir is the user's.
  mkdirSync(path.join(item.dir, "private", "build"), { recursive: true });
  writeFileSync(path.join(item.dir, "private", "build", "notes.md"), "mine\n");
  const kept = await merged(world, item);
  expect(kept.worktreeRemoved).toBeNull();
  expect(kept.notes).toEqual([
    expect.stringContaining("ignored files that are not regenerable (private/)"),
  ]);
  expect(existsSync(path.join(item.dir, "private", "build", "notes.md"))).toBe(true);
  removeDir(path.join(item.dir, "private"));
  expect(sweep(world).removed).toEqual([item.dir]);
  expect(readFileSync(path.join(target, "lib.js"), "utf8")).toBe("lib\n");
});

for (const place of ["", "handoff"])
  test(`Given a worker scratch dir holding ${path.join(place, "KEEP")}, When its worktree is removed by merge or gc, Then the scratch stays and is reported`, async () => {
    const world = setup();
    fakeTable();
    const items = [slice(world, "x"), slice(world, "y")];
    const scratches = items.map((item) => {
      const dir = path.join(world.state, "scratch", "proj", path.basename(item.dir));
      mkdirSync(path.join(dir, place), { recursive: true, mode: 0o700 });
      writeFileSync(path.join(dir, place, "KEEP"), "the handoff needs this\n");
      return dir;
    });
    const out = await merged(world, items[0]);
    expect(out).toMatchObject({ worktreeRemoved: items[0].dir, scratchRemoved: [] });
    expect(out.notes).toEqual([`kept worker scratch ${scratches[0]}: it holds a KEEP file`]);
    const swept = sweep(world);
    expect(swept.removed).toEqual([items[1].dir]);
    expect(swept.removedScratch).toEqual([]);
    expect(swept.notes).toEqual([`kept worker scratch ${scratches[1]}: it holds a KEEP file`]);
    for (const dir of scratches) expect(existsSync(path.join(dir, place, "KEEP"))).toBe(true);
  });

test("Given a process whose cwd is in a merged worktree, Then the gc dry run already lists it as kept", () => {
  const world = setup();
  fakeTable();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  table = [shell(path.join(item.dir, "src")), shell(item.dir), shell(`${item.dir}-other`)];
  const dry = sweep(world, false);
  expect(dry.removable).toEqual([]);
  expect(dry.kept).toEqual([
    expect.objectContaining({ reason: "a process runs in it (zsh, pid 4242, and 1 more)" }),
  ]);
});

test("Given a managed worktree an older merge left on the trunk itself, When gc removes it, Then the local trunk branch stays", () => {
  const world = setup();
  fakeTable();
  git(world.main, "switch", "-q", "-c", "feature/other");
  const dir = path.join(managedWorktreeRoot(world.env), "proj", "x");
  mkdirSync(path.dirname(dir), { recursive: true });
  git(world.main, "worktree", "add", "-q", dir, "main");
  const swept = sweep(world);
  expect(swept.removed).toEqual([dir]);
  expect(branches(world).toSorted()).toEqual(["feature/other", "main"]);
});

test("Given a ledger that cannot be read, Then gc keeps the merged worktree, since a decision may keep it", () => {
  const world = setup();
  fakeTable();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  const file = ledgerPath(world.main);
  if (!file.ok) throw new Error(file.error);
  // A directory in the ledger's place: reading it fails, on every platform and as root.
  mkdirSync(file.value, { recursive: true });
  const swept = sweep(world);
  expect(swept.removed).toEqual([]);
  expect(swept.kept).toEqual([
    expect.objectContaining({ reason: expect.stringContaining("keep decisions cannot be read") }),
  ]);
  expect(existsSync(item.dir)).toBe(true);
});
