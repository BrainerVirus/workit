// Old notes of finished work are packed, stay readable and come back whole (#1545).
import "@/test/shared/state-isolation";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { purgeTrash } from "@/packages/workit-core/src/core/cleanup";
import { sweepScratch, writeScratchOwner } from "@/packages/workit-core/src/core/cleanup-scratch";
import {
  findOldNotes,
  listOldNotes,
  packOldNotes,
  restoreOldNotes,
  type PackOptions,
} from "@/packages/workit-core/src/core/old-notes";
import {
  handOver,
  oldNotesRoot,
  packedFile,
  readOldNotes,
  type OldNote,
} from "@/packages/workit-core/src/core/old-notes-store";
import { packRuntime } from "@/packages/workit-core/src/store/pack";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { age, DAY, trashed } from "./cleanup-trash-world";
import { git, processes, put, reset, setup, type World } from "./cleanup-world";

setDefaultTimeout(spawnHeavyTimeout());
const real = { ...packRuntime };
const { renameSync } = fs;
const { open } = fs.promises;
afterEach(() => {
  Object.assign(packRuntime, real);
  fs.renameSync = renameSync;
  fs.promises.open = open;
  reset();
});

const isWindows = process.platform === "win32";
const scratch = (world: World, name = "x") => path.join(world.state, "scratch", "proj", name);
const pack = (world: World, days: number, options: PackOptions = {}) =>
  packOldNotes(world.main, { env: world.env, now: Date.now() + days * DAY, ...options });

/** Every file, link and empty directory under `dir`, with what it holds. */
const contents = (dir: string): Record<string, string> =>
  Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);
        const name = path.relative(dir, file).replaceAll(path.sep, "/");
        if (entry.isSymbolicLink()) return [name, `link ${fs.readlinkSync(file)}`];
        if (entry.isDirectory()) return [`${name}/`, "dir"];
        const mode = isWindows ? "" : (fs.statSync(file).mode & 0o777).toString(8);
        return [name, `${mode} ${fs.readFileSync(file).toString("base64")}`];
      })
      .toSorted(([a], [b]) => (a < b ? -1 : 1)),
  );

const LONG = `${"a-long-folder-name/".repeat(7)}señal – ñandú.md`;
/** A folder of each kind of thing that a scratch dir holds. */
const notesIn = (dir: string) => {
  put(dir, "findings.md", "# What the review found\n\nThe lock is never released.\n");
  put(dir, "deep/er/more.txt", "the second page\n");
  put(dir, LONG, "a long name\n");
  put(dir, "shot.png", Buffer.from([0x89, 0x50, 0, 1, 2, 3]));
  put(dir, "run.log", "line one\nthe needle is here\n".repeat(400));
  put(dir, "repro.sh", "#!/bin/sh\nexit 1\n");
  put(dir, "empty.txt", "");
  fs.chmodSync(path.join(dir, "repro.sh"), 0o755);
  fs.mkdirSync(path.join(dir, "nothing-in-it"));
  return dir;
};
const only = (world: World): OldNote => {
  const { notes } = readOldNotes(world.env);
  expect(notes).toHaveLength(1);
  return notes[0];
};

test("Given a folder that nobody used for 8 days, When it is packed and brought back, Then every file, mode and link is as it was, and the folder was gone in between", async () => {
  const world = setup();
  const dir = notesIn(scratch(world));
  const outside = path.join(world.root, "outside");
  put(outside, "theirs.md", "not ours\n");
  if (!isWindows) fs.symlinkSync(outside, path.join(dir, "link"));
  const before = contents(dir);

  expect((await pack(world, 6)).packed).toEqual([]);
  expect(contents(dir)).toEqual(before);

  const report = await pack(world, 8);
  expect(report.left).toEqual([]);
  expect(report.packed).toEqual([expect.objectContaining({ path: dir, name: "proj/x" })]);
  expect(fs.existsSync(dir)).toBe(false);
  expect(fs.readFileSync(path.join(outside, "theirs.md"), "utf8")).toBe("not ours\n");
  const note = only(world);
  expect(note).toMatchObject({ files: 7, format: "zstd", landed: false, scripts: { files: 2 } });
  expect(note.notes[0]).toEqual({
    path: "findings.md",
    lines: ["# What the review found", "The lock is never released."],
  });
  expect(note.clearing).toBeUndefined();

  expect(await restoreOldNotes("proj/x", { env: world.env })).toMatchObject({ path: dir });
  expect(contents(dir)).toEqual(before);
  // The packed file stays, and the folder that nobody changed is packed again without a second one.
  await pack(world, 8);
  expect(fs.existsSync(dir)).toBe(false);
  expect(only(world).name).toBe("proj/x");
});

test.skipIf(isWindows)(
  "Given a packed folder, Then the system's own tar opens it without Workit",
  async () => {
    const world = setup();
    const dir = notesIn(scratch(world));
    const before = contents(dir);
    packRuntime.hasZstd = () => false;
    await pack(world, 8);
    const note = only(world);
    expect(note).toMatchObject({ format: "gzip", file: "x.tar.gz" });
    const to = path.join(world.root, "by-hand");
    fs.mkdirSync(to);
    execFileSync("tar", ["-xf", packedFile(oldNotesRoot(world.env), note), "-C", to], {
      timeout: 30_000,
    });
    expect(contents(to)).toEqual(before);
    // And Workit reads it back where zstd is there again.
    Object.assign(packRuntime, real);
    await restoreOldNotes("proj/x", { env: world.env });
    expect(contents(dir)).toEqual(before);
  },
);

/** What a kill leaves must hold every file: in the folder, or in a packed file that reads back. */
const nothingLost = async (world: World, dir: string, before: Record<string, string>) => {
  const there = fs.existsSync(dir) ? contents(dir) : {};
  const missing = Object.keys(before).filter((name) => there[name] !== before[name]);
  if (!missing.length) return;
  only(world);
  const isThere = fs.existsSync(dir);
  if (isThere) fs.renameSync(dir, `${dir}.half`);
  await restoreOldNotes("proj/x", { env: world.env });
  expect(contents(dir)).toEqual(before);
  fs.rmSync(dir, { recursive: true });
  if (isThere) fs.renameSync(`${dir}.half`, dir);
};

test.skipIf(isWindows)(
  "Given a run that is killed before each of its changes, Then no file is lost at any step, and the next run finishes",
  async () => {
    const script = (world: World, step: number) => `
import fs from "node:fs";
import { packOldNotes } from ${JSON.stringify(path.resolve(import.meta.dir, "../../packages/workit-core/src/core/old-notes.ts"))};
import { cwdProbe } from ${JSON.stringify(path.resolve(import.meta.dir, "../../packages/workit-core/src/core/cleanup.ts"))};
cwdProbe.list = () => [];
let left = ${step};
const count = () => { if (left-- === 0) process.kill(process.pid, "SIGKILL"); };
for (const name of ["renameSync", "unlinkSync", "rmdirSync", "rmSync", "writeFileSync", "mkdirSync", "fsyncSync"]) {
  const real = fs[name];
  fs[name] = (...args) => { count(); return real(...args); };
}
const open = fs.promises.open;
fs.promises.open = async (file, flags, mode) => {
  const handle = await open(file, flags, mode);
  if (flags === "wx") { const append = handle.appendFile.bind(handle); handle.appendFile = (bytes) => { count(); return append(bytes); }; }
  return handle;
};
const report = await packOldNotes(${JSON.stringify(world.main)}, { now: Date.now() + ${8 * DAY} });
if (report.left.length) { console.error(JSON.stringify(report)); process.exitCode = 3; }
`;
    let step = 0;
    for (; ; step += 1) {
      const world = setup();
      const dir = notesIn(scratch(world));
      const before = contents(dir);
      const file = path.join(world.root, "killed.ts");
      fs.writeFileSync(file, script(world, step));
      const child = spawn(process.execPath, [file], {
        cwd: world.root,
        env: world.env,
        stdio: ["ignore", "ignore", "inherit"],
      });
      const died = await new Promise((done) =>
        child.on("close", (code, signal) => done(signal ?? code)),
      );
      await nothingLost(world, dir, before);
      await pack(world, 8);
      expect(fs.existsSync(dir), `step ${step}`).toBe(false);
      await restoreOldNotes("proj/x", { env: world.env });
      expect(contents(dir), `step ${step}`).toEqual(before);
      if (died === 0) break;
      expect(died, `step ${step}`).toBe("SIGKILL");
    }
    // The claim, the drafts, the index, the packed file, and each file and directory of the folder.
    expect(step).toBeGreaterThan(20);
  },
  spawnHeavyTimeout() * 6,
);

test("Given a disk that is full while the packed file is written, Then the folder stays whole, no draft is left and the reason is named", async () => {
  const world = setup();
  const dir = notesIn(scratch(world));
  const before = contents(dir);
  fs.promises.open = (async (file: string, flags: string, mode: number) => {
    const handle = await open(file, flags, mode);
    if (flags === "wx")
      handle.appendFile = () =>
        Promise.reject(Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" }));
    return handle;
  }) as typeof open;
  const report = await pack(world, 8);
  expect(report).toMatchObject({
    packed: [],
    left: [{ path: dir, reason: "ENOSPC: no space left" }],
  });
  expect(contents(dir)).toEqual(before);
  expect(fs.readdirSync(path.join(oldNotesRoot(world.env), "proj"))).toEqual([]);

  fs.promises.open = open;
  // Unasked it is not tried again at once; a person's own call does.
  expect(await pack(world, 8, { automatic: true })).toMatchObject({ packed: [], left: [] });
  expect((await pack(world, 8)).packed).toHaveLength(1);
});

test("Given a file that is written while its folder is packed, Then nothing goes; and one that comes after the comparison stays and is packed the next time", async () => {
  const world = setup();
  const dir = notesIn(scratch(world));
  packRuntime.hasZstd = () => {
    fs.appendFileSync(path.join(dir, "findings.md"), "one more\n");
    return true;
  };
  const report = await pack(world, 8);
  expect(report.packed).toEqual([]);
  expect(report.left[0].reason).toContain("findings.md changed");
  expect(readOldNotes(world.env).notes).toEqual([]);

  Object.assign(packRuntime, real);
  fs.renameSync = (from, to) => {
    renameSync(from, to);
    if (String(to).endsWith(".tar.zst")) fs.writeFileSync(path.join(dir, "late.md"), "late\n");
  };
  expect((await pack(world, 8)).left[0].reason).toContain("still there in part");
  expect(contents(dir)).toMatchObject({ "late.md": expect.stringContaining("") });
  fs.renameSync = renameSync;
  await pack(world, 8);
  expect(fs.existsSync(dir)).toBe(false);
  const { notes } = readOldNotes(world.env);
  expect(notes.map((note) => note.files)).toEqual(expect.arrayContaining([7, 1]));
});

test("Given a run that was cut short after its folder had gone, When a new folder takes that place, Then it gets its own 7 days", async () => {
  const world = setup();
  const dir = notesIn(scratch(world));
  await pack(world, 8);
  const index = path.join(oldNotesRoot(world.env), "proj", "x.json");
  const note = JSON.parse(fs.readFileSync(index, "utf8"));
  fs.writeFileSync(index, JSON.stringify({ ...note, clearing: true }));
  put(dir, "new.md", "today's work\n");
  expect(await pack(world, 0)).toMatchObject({
    packed: [],
    left: [{ path: dir, reason: "used in the last 7 days" }],
  });
  expect(fs.readFileSync(path.join(dir, "new.md"), "utf8")).toBe("today's work\n");
  expect(only(world).clearing).toBeUndefined();
});

test("Given a packed file with one changed byte, When it is restored or searched, Then it says so and puts nothing into the folder's place", async () => {
  const world = setup();
  const dir = notesIn(scratch(world));
  await pack(world, 8);
  const note = only(world);
  const file = packedFile(oldNotesRoot(world.env), note);
  const bytes = fs.readFileSync(file);
  bytes[bytes.length >> 1] ^= 1;
  fs.writeFileSync(file, bytes);
  const broken = await restoreOldNotes("proj/x", { env: world.env });
  expect(broken).toEqual({ error: expect.stringContaining("proj/x did not come back") });
  expect(fs.existsSync(dir)).toBe(false);
  expect(await findOldNotes("needle", { env: world.env })).toMatchObject({
    hits: [],
    broken: [{ name: "proj/x" }],
  });
  // A folder brought back by other means is not taken for packed by a broken file.
  notesIn(dir);
  await pack(world, 8);
  expect(readOldNotes(world.env).notes).toHaveLength(2);
});

test("Given a folder that is only read, Then reading puts packing off for 7 days, but not past 30 days after the last write", async () => {
  const world = setup();
  const write = (name: string, days: number, readDays: number) => {
    const dir = scratch(world, name);
    put(dir, "a.md", `${name}\n`);
    const [written, read] = [days, readDays].map((ago) => new Date(Date.now() - ago * DAY));
    fs.utimesSync(path.join(dir, "a.md"), read, written);
    fs.utimesSync(dir, written, written);
  };
  write("read-yesterday", 29, 1);
  write("read-long-ago", 29, 8);
  write("searched", 31, 0);
  await pack(world, 0);
  expect(readOldNotes(world.env).notes.map((note) => note.name)).toEqual([
    "proj/read-long-ago",
    "proj/searched",
  ]);
});

const TAG = "Signature: 8a477f597d28d172789f06886806bc55\n";

test("Given dependencies, caches and build output, Then only what a command makes again goes; what git tracks, and what may be somebody's, is packed", async () => {
  const world = setup();
  const dir = scratch(world);
  put(dir, "app/node_modules/a/index.js", "x".repeat(5000));
  put(dir, "rust/target/CACHEDIR.TAG", TAG);
  put(dir, "rust/target/debug/app", "binary");
  put(dir, "home/.bun/install/cache/a/index.js", "x");
  put(dir, "build/notes.md", "my notes in a folder called build\n");
  put(dir, "fork/node_modules/lib/.git/HEAD", "ref: refs/heads/mine\n");
  const repo = path.join(dir, "repo");
  git(world.root, "init", "-q", "-b", "main", repo);
  put(repo, ".gitignore", "dist/\n");
  put(repo, "dist/out.js", "built\n");
  put(repo, "out/dist/.env", "TOKEN=mine\n");
  put(repo, "node_modules/patched/index.js", "a patch of ours\n");
  git(repo, "add", "-f", "node_modules", ".gitignore");
  fs.writeFileSync(path.join(dir, "findings.md"), "the findings\n");
  await pack(world, 8);

  const note = only(world);
  expect(note.again.dirs.toSorted()).toEqual([
    "app/node_modules",
    "home/.bun/install/cache",
    "repo/dist",
    "rust/target",
  ]);
  await restoreOldNotes("proj/x", { env: world.env });
  const back = contents(dir);
  for (const file of [
    "build/notes.md",
    "fork/node_modules/lib/.git/HEAD",
    "repo/out/dist/.env",
    "repo/node_modules/patched/index.js",
    "findings.md",
  ])
    expect(back).toHaveProperty([file]);
  expect(back).not.toHaveProperty(["app/node_modules/a/index.js"]);
});

test("Given folders that somebody may still need, Then each stays as it is, with its reason", async () => {
  const world = setup();
  for (const name of ["kept", "busy", "working", "mine"])
    put(scratch(world, name), "a.md", `${name}\n`);
  put(scratch(world, "kept"), "deep/KEEP", "");
  processes.table = [{ pid: 4242, name: "node", cwd: scratch(world, "busy") }];
  fs.mkdirSync(path.join(world.state, "worktrees", "proj", "working"), { recursive: true });
  writeScratchOwner(scratch(world, "mine"), { session: "lead-1" });
  const report = await pack(world, 8, { callerSession: "lead-1" });
  expect(report).toMatchObject({ packed: [], left: [] });
  const why = new Map(
    sweepScratch(world.main, {
      apply: false,
      env: world.env,
      now: Date.now() + 8 * DAY,
      callerSession: "lead-1",
    }).entries.map((entry) => [path.basename(entry.path), entry.reason]),
  );
  expect(why.get("kept")).toBe("holds a KEEP file");
  expect(why.get("busy")).toContain("a process runs in it");
  expect(why.get("working")).toContain("worktree still exists");
  expect(why.get("mine")).toContain("is this session");
});

test.skipIf(isWindows)(
  "Given a link in the place of a scratch folder, Then neither it nor its target is touched",
  async () => {
    const world = setup();
    const outside = path.join(world.root, "outside");
    put(outside, "theirs.md", "not ours\n");
    fs.mkdirSync(path.dirname(scratch(world)), { recursive: true });
    fs.symlinkSync(outside, scratch(world));
    expect(await pack(world, 800)).toMatchObject({ packed: [], left: [] });
    expect(fs.readFileSync(path.join(outside, "theirs.md"), "utf8")).toBe("not ours\n");
    expect(fs.lstatSync(scratch(world)).isSymbolicLink()).toBe(true);
  },
);

test("Given a merged slice whose worktree leaves the trash, Then its scratch is not deleted but packed, with its branch and that it landed", async () => {
  const world = setup();
  const dir = notesIn(scratch(world));
  const before = contents(dir);
  trashed(world);
  age(world, "x", 15);
  expect(purgeTrash(world.main, 14, world.env).purged).toHaveLength(1);
  expect(fs.existsSync(path.join(world.state, "scratch", "proj"))).toBe(false);

  expect((await pack(world, 8)).packed).toHaveLength(1);
  const note = only(world);
  expect(note).toMatchObject({
    name: "proj/x",
    from: dir,
    repo: world.main,
    branch: "feature/x",
    landed: true,
  });
  expect(fs.readdirSync(path.join(oldNotesRoot(world.env), "proj")).toSorted()).toEqual([
    "x.json",
    "x.tar.zst",
  ]);
  await restoreOldNotes("proj/x", { env: world.env });
  expect(contents(dir)).toEqual(before);
});

test("Given folders that nobody used for a month, one packed and one that waits for it, When they are brought back, Then they are whole and not due again for 7 days", async () => {
  const world = setup();
  const month = new Date(Date.now() - 30 * DAY);
  let before = {};
  const [dir, waits] = ["x", "waits"].map((name) => {
    const made = notesIn(scratch(world, name));
    before = contents(made);
    for (const file of fs.readdirSync(made, { recursive: true }) as string[])
      fs.utimesSync(path.join(made, file), month, month);
    fs.utimesSync(made, month, month);
    return made;
  });
  expect((await pack(world, 0, { only: [dir] })).packed).toHaveLength(1);
  const origin = { from: waits, repo: world.main, branch: null, landed: false };
  handOver(waits, "proj", origin, world.env);
  expect(listOldNotes(world.env)).toMatchObject({
    notes: [{ name: "proj/x" }],
    waiting: [{ name: "proj/waits" }],
  });

  expect(await restoreOldNotes("x", { env: world.env })).toMatchObject({ path: dir });
  expect(await restoreOldNotes("waits", { env: world.env })).toEqual({ path: waits, note: null });
  expect(contents(dir)).toEqual(before);
  expect(contents(waits)).toEqual(before);
  expect(listOldNotes(world.env).waiting).toEqual([]);
  expect(await pack(world, 6)).toMatchObject({ packed: [], left: [] });
  expect((await pack(world, 8)).packed).toHaveLength(2);
});

test("Given two folders of one name, one after the other, Then both are packed, and the short name asks which", async () => {
  const world = setup();
  put(scratch(world), "a.md", "the first\n");
  await pack(world, 8);
  put(scratch(world), "a.md", "the second\n");
  await pack(world, 8);
  const { notes } = readOldNotes(world.env);
  expect(notes.map((note) => note.notes[0].lines[0]).toSorted()).toEqual([
    "the first",
    "the second",
  ]);
  expect(await restoreOldNotes("nowhere", { env: world.env })).toBeNull();
  put(path.join(world.state, "scratch", "other", "x"), "a.md", "another repository\n");
  await pack(world, 8);
  expect(await restoreOldNotes("x", { env: world.env })).toEqual({
    error: expect.stringContaining("other/x, proj/x"),
  });
});

test("Given packed folders, When a word is searched, Then names and first lines answer without a packed file, and the files themselves when they do not", async () => {
  const world = setup();
  notesIn(scratch(world, "locks"));
  put(scratch(world, "other"), "b.md", "nothing of interest\n");
  await pack(world, 8);
  const at = Date.now() + 30 * DAY;
  const store = oldNotesRoot(world.env);
  const inside = await findOldNotes("NEEDLE", { env: world.env, now: at });
  expect(inside.looked).toBe("files");
  expect(inside.hits).toHaveLength(1);
  expect(inside.hits[0].hits[0]).toEqual({ path: "run.log", line: 2, text: "the needle is here" });
  // A search that finds a folder is use of that one, and of no other.
  const used = () =>
    Object.fromEntries(readOldNotes(world.env).notes.map((note) => [note.name, note.used]));
  expect(used()["proj/locks"]).toBe(new Date(at).toISOString());
  expect(Date.parse(used()["proj/other"])).toBeLessThan(at - 20 * DAY);

  // No packed file can be read now, and the index still answers.
  for (const note of readOldNotes(world.env).notes) fs.truncateSync(packedFile(store, note), 1);
  const first = await findOldNotes("never released", { env: world.env, now: at });
  expect(first).toMatchObject({ looked: "index", broken: [] });
  expect(first.hits.map(({ note }) => note.name)).toEqual(["proj/locks"]);

  listOldNotes(world.env, at + DAY);
  expect(Object.values(used())).toEqual(Array(2).fill(new Date(at + DAY).toISOString()));
});

test("Given more than one run may do, Then it begins no folder after its time and says how many wait; and a second run at the same time packs nothing", async () => {
  const world = setup();
  for (const name of ["a", "b"]) put(scratch(world, name), "a.md", `${name}\n`);
  expect(await pack(world, 8, { automatic: true, runMs: 0 })).toMatchObject({
    packed: [],
    later: 2,
  });
  let second: Awaited<ReturnType<typeof pack>> | null = null;
  const first = pack(world, 8);
  second = await pack(world, 8);
  expect(second.busy).toContain("another cleanup, purge or restore is working on it");
  expect((await first).packed).toHaveLength(2);
});
