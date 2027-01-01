// A slice's worker scratch goes to the trash with its worktree, and comes back or
// is purged with it (see cleanup-trash.test.ts).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { purgeTrash, restoreTrash } from "@/packages/workit-core/src/core/cleanup";
import { packOldNotes, restoreOldNotes } from "@/packages/workit-core/src/core/old-notes";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { age, DAY, trashDir, trashed } from "./cleanup-trash-world";
import {
  commit,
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
  const files = ["HEAD", path.join("logs", "HEAD"), "workit-restored"];
  for (const file of files.map((name) => path.join(gitDir(dir), name)))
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

test("Given notes in a worktree's own .workit-scratch, When its trash entry is purged, Then they are kept and a restore has a place for them", async () => {
  const world = setup();
  const item = slice(world, "x");
  put(item.dir, ".workit-scratch/rev/findings.md", "by hand\n");
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([item.dir]);
  age(world, "x", 15);
  const tree = path.join(trashDir(world), "x");
  const notes = path.join(tree, ".workit-scratch", "rev", "findings.md");
  // While they cannot be handed over the entry stays as it was.
  put(world.state, "old-notes", "a file in the way");
  const stopped = purgeTrash(world.main, 14, world.env);
  expect(stopped.purged).toEqual([]);
  expect(stopped.kept.map(({ name }) => name)).toContain("x");
  expect(readFileSync(notes, "utf8")).toBe("by hand\n");
  rmSync(path.join(world.state, "old-notes"));

  expect(purgeTrash(world.main, 14, world.env).purged).toMatchObject([{ name: "x" }]);
  expect(existsSync(tree)).toBe(false);
  const { packed } = await packOldNotes(world.main, {
    env: world.env,
    now: Date.now() + 8 * DAY,
  });
  expect(packed.map(({ name }) => name)).toEqual(["proj/x-tree"]);
  const place = path.join(world.state, "scratch", "proj", "x-tree");
  expect(await restoreOldNotes("proj/x-tree", { env: world.env })).toMatchObject({ path: place });
  expect(readFileSync(path.join(place, "rev", "findings.md"), "utf8")).toBe("by hand\n");
});

test("Given a file further down in .workit-scratch with the name of one of Workit's own, When the trash entry is purged, Then it is kept too", () => {
  const world = setup();
  const item = slice(world, "x");
  put(item.dir, ".workit-scratch/rev/deps-install.log", "by hand\n");
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([item.dir]);
  age(world, "x", 15);
  expect(purgeTrash(world.main, 14, world.env).purged).toMatchObject([{ name: "x" }]);
  const kept = readdirSync(path.join(world.state, "old-notes"), { recursive: true }).map(String);
  expect(kept.some((name) => name.endsWith(path.join("rev", "deps-install.log")))).toBe(true);
});
