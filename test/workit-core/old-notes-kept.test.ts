// What could lose a packed note (#1545): nothing goes that is not in the packed file byte for byte, no packed
// file takes the place of another, and nothing goes that changed or was used after it was looked at.
import "@/test/shared/state-isolation";
import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sweepScratch, writeScratchOwner } from "@/packages/workit-core/src/core/cleanup-scratch";
import {
  findOldNotes,
  listOldNotes,
  packOldNotes,
  restoreOldNotes,
} from "@/packages/workit-core/src/core/old-notes";
import { packedOfSession } from "@/packages/workit-core/src/core/old-notes-back";
import { dropScripts } from "@/packages/workit-core/src/core/old-notes-pack";
import {
  handOver,
  markUsed,
  oldNotesRoot,
  packedFile,
  readOldNotes,
  updateNote,
} from "@/packages/workit-core/src/core/old-notes-store";
import { expireOldNotes } from "@/packages/workit-core/src/core/old-notes-expire";
import { packRuntime } from "@/packages/workit-core/src/store/pack";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { DAY } from "./cleanup-trash-world";
import { actor, commit, git, put, reset, setup, type World } from "./cleanup-world";

setDefaultTimeout(spawnHeavyTimeout());
const real = { ...packRuntime };
const { linkSync, rmSync, createWriteStream } = fs;
const { open } = fs.promises;
afterEach(() => {
  Object.assign(packRuntime, real);
  Object.assign(fs, { linkSync, rmSync, createWriteStream });
  fs.promises.open = open;
  reset();
});

const isWindows = process.platform === "win32";
const scratch = (world: World, name = "x") => path.join(world.state, "scratch", "proj", name);
const pack = (world: World, days = 8) =>
  packOldNotes(world.main, { env: world.env, now: Date.now() + days * DAY });
const noteOf = (world: World, name = "x") =>
  readOldNotes(world.env).notes.find((note) => note.name === `proj/${name}`)!;
const back = (world: World, name = "x") => restoreOldNotes(`proj/${name}`, { env: world.env });
const textIn = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8");
const filesOf = (dir: string) =>
  (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((file) => !fs.statSync(path.join(dir, file)).isDirectory())
    .map((file) => file.replaceAll(path.sep, "/"))
    .toSorted();

/** Every entry under `dir`, with its kind, mode, time and bytes. */
const all = (dir: string): Record<string, string> =>
  Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((entry) => {
        const file = path.join(entry.parentPath, entry.name);
        const name = path.relative(dir, file).replaceAll(path.sep, "/");
        const { mode, mtimeMs } = fs.lstatSync(file);
        if (entry.isSymbolicLink()) return [name, `link ${fs.readlinkSync(file)}`];
        if (entry.isDirectory()) return [name, `dir ${mode}`];
        const bytes = fs.readFileSync(file).toString("base64");
        return [name, `${mode} ${Math.floor(mtimeMs / 1000)} ${bytes}`];
      })
      .toSorted(([a], [b]) => (a < b ? -1 : 1)),
  );

/** Every kind of thing that a scratch folder holds, most of all what somebody could take for made by a tool. */
const everyKind = (world: World): string => {
  const dir = scratch(world);
  const note = "by hand\n";
  put(dir, "findings.md", note);
  put(dir, "app/bun.lock", '{ "packages": { "a": ["a@1.0.0", "", {}] } }');
  put(dir, "app/node_modules/.package-lock.json", "{}");
  put(dir, "app/node_modules/a/package.json", '{ "name": "a", "version": "1.0.0" }');
  put(dir, "app/node_modules/a/README.md", "# a\n");
  put(dir, "app/node_modules/a/lib/deep/notes.md", note);
  put(dir, "app/node_modules/a/.env", "KEY=1\n");
  put(dir, "app/node_modules/.modules.yaml", "x");
  put(dir, "py/.venv/pyvenv.cfg", "home = /usr/bin\n");
  put(dir, "py/.venv/lib/site/fix.patch", note);
  put(dir, "rust/target/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55\n");
  put(dir, "rust/target/debug/shot.png", Buffer.from([0x89, 0x50, 0, 255, 2]));
  put(dir, "tmp/wkt-a1B2c3/.owner", "4242.1700000000");
  put(dir, "tmp/wkt-a1B2c3/state/a.json", '{ "a": 1 }');
  put(dir, ".cache/data.sqlite", Buffer.alloc(70_000, 7));
  put(dir, "results.json", "[1, 2]");
  put(dir, "unknown.xyz", Buffer.from([0, 1, 2, 254]));
  put(dir, "no-ending", note);
  put(dir, "empty", "");
  put(dir, ".workit-trashed", "a mark of ours");
  put(dir, "run.sh", "#!/bin/sh\n");
  fs.chmodSync(path.join(dir, "run.sh"), 0o755);
  fs.mkdirSync(path.join(dir, "dist", "nothing"), { recursive: true });
  fs.linkSync(path.join(dir, "findings.md"), path.join(dir, "second-name.md"));
  if (!isWindows) {
    fs.mkdirSync(path.join(dir, "app/node_modules/.bin"));
    fs.symlinkSync("../a/package.json", path.join(dir, "app/node_modules/.bin/a"));
    fs.symlinkSync("nowhere", path.join(dir, "broken"));
  }
  const repo = path.join(dir, "repo");
  git(world.root, "clone", "-q", world.bare, repo);
  put(repo, ".git/info/exclude", "ignored/\n");
  put(repo, "ignored/findings.md", note);
  return dir;
};

test("Given a folder with every kind of entry, When it is packed and brought back, Then each is as it was byte for byte, and the packed file had all of it", async () => {
  const world = setup();
  const dir = everyKind(world);
  const before = all(dir);
  expect(Object.keys(before).length).toBeGreaterThan(50);
  const { packed, left } = await pack(world);
  expect({ left, name: packed[0]?.name }).toEqual({ left: [], name: "proj/x" });
  expect(fs.existsSync(dir)).toBe(false);
  await back(world);
  expect(all(dir)).toEqual(before);
});

test.skipIf(isWindows)(
  "Given a packed file that lacks or changes any one entry, Then that entry is not deleted, whatever it is",
  async () => {
    const names = Object.keys(all(everyKind(setup()))).filter((name) => !name.startsWith("repo/"));
    reset();
    for (const name of names) {
      const world = setup();
      const dir = everyKind(world);
      const before = all(dir);
      // What the packed file gets is not what is there when it is compared.
      packRuntime.hasZstd = () => {
        const file = path.join(dir, name);
        const stat = fs.lstatSync(file);
        if (stat.isDirectory()) put(file, "came-meanwhile", "new\n");
        else if (stat.isSymbolicLink()) {
          fs.unlinkSync(file);
          fs.symlinkSync("elsewhere", file);
        } else {
          fs.writeFileSync(file, Buffer.concat([fs.readFileSync(file), Buffer.from("!")]));
        }
        return true;
      };
      const report = await pack(world);
      expect(report.packed, name).toEqual([]);
      expect(Object.keys(all(dir)), name).toEqual(expect.arrayContaining(Object.keys(before)));
      reset();
    }
  },
);

test("Given folders of tools, Then the index has one line for each, without first lines, and a word is found in the notes first", async () => {
  const world = setup();
  everyKind(world);
  for (const n of [1, 2, 3, 4, 5, 6])
    put(scratch(world), `app/node_modules/a/n${n}.md`, "the needle\n");
  put(scratch(world), "zz.log", "the needle\n");
  await pack(world);
  const note = noteOf(world);
  expect(note.notes.map((head) => head.path)).toEqual(
    expect.not.arrayContaining([expect.stringMatching(/node_modules|\.venv|\.cache/u)]),
  );
  expect(note.tools!.count).toBe(3);
  expect(note.tools!.first.map((one) => one.path)).toEqual([
    ".cache",
    "app/node_modules",
    "py/.venv",
  ]);
  expect(note.tools!.first[2]).toEqual({ path: "py/.venv", files: 2, bytes: 24 });
  const { hits } = await findOldNotes("the needle", { env: world.env });
  expect(hits[0].hits[0]).toMatchObject({ path: "zz.log", line: 1 });
  expect(hits[0].hits).toHaveLength(5);
});

test("Given files that have another name outside the folder, as Bun's packages have in its cache, Then what came free does not count them", async () => {
  const world = setup();
  put(scratch(world), "own.bin", Buffer.alloc(3000, 1));
  put(world.root, "cache/a.js", Buffer.alloc(50_000, 2));
  fs.mkdirSync(path.join(scratch(world), "node_modules"));
  fs.linkSync(path.join(world.root, "cache/a.js"), path.join(scratch(world), "node_modules/a.js"));
  fs.linkSync(path.join(scratch(world), "own.bin"), path.join(scratch(world), "twice.bin"));
  const { packed } = await pack(world);
  expect(packed[0].freed).toBe(3000);
  expect(fs.readFileSync(path.join(world.root, "cache/a.js"))).toHaveLength(50_000);
});

test.skipIf(isWindows)(
  "Given a pipe, which no packed file can hold, Then the folder stays whole, with the reason",
  async () => {
    const world = setup();
    put(scratch(world), "a.md");
    execFileSync("mkfifo", [path.join(scratch(world), "pipe")], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
    const { packed, left } = await pack(world);
    expect(packed).toEqual([]);
    expect(left[0].reason).toContain("pipe is a socket, a pipe or a device");
    expect(fs.readdirSync(scratch(world)).toSorted()).toEqual(["a.md", "pipe"]);
  },
);

test.skipIf(isWindows)(
  "Given a folder whose packing is killed each time, Then it is tried once a day after the others, three times, and then only when somebody asks",
  async () => {
    const world = setup();
    put(scratch(world, "large"), "a.bin", Buffer.alloc(100_000, 1));
    put(scratch(world, "small"), "a.md");
    const auto = (days: number) =>
      packOldNotes(world.main, {
        env: world.env,
        automatic: true,
        now: Date.now() + days * DAY,
      }).then(({ packed, left }) => ({
        packed: packed.map(({ name }) => name),
        left: left.map(({ reason }) => reason),
      }));
    const core = path.resolve(import.meta.dir, "../../packages/workit-core/src");
    const script = path.join(world.root, "killed.ts");
    const killed = (days: number) => {
      fs.writeFileSync(
        script,
        `import { packOldNotes } from ${JSON.stringify(`${core}/core/old-notes.ts`)};
import { packRuntime } from ${JSON.stringify(`${core}/store/pack.ts`)};
import { cwdProbe } from ${JSON.stringify(`${core}/core/cleanup.ts`)};
cwdProbe.list = () => [];
packRuntime.hasZstd = () => process.kill(process.pid, "SIGKILL");
await packOldNotes(${JSON.stringify(world.main)}, { automatic: true, now: Date.now() + ${days * DAY} });`,
      );
      return spawnSync(process.execPath, [script], {
        cwd: world.root,
        env: world.env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      }).signal;
    };
    expect(killed(8)).toBe("SIGKILL");
    // The one that it was stopped in does not keep the others from their turn.
    expect(await auto(8.1)).toEqual({ packed: ["proj/small"], left: [] });
    expect(killed(9.2)).toBe("SIGKILL");
    expect(killed(10.3)).toBe("SIGKILL");
    // Said once, with the command; then it is left in peace.
    expect(await auto(11.4)).toEqual({
      packed: [],
      left: [expect.stringContaining("workit gc --scratch --apply packs it")],
    });
    expect(await auto(12.5)).toEqual({ packed: [], left: [] });
    expect(fs.existsSync(scratch(world, "large"))).toBe(true);
    expect((await pack(world, 13)).packed).toEqual([
      expect.objectContaining({ name: "proj/large" }),
    ]);
  },
);

test("Given dependencies that git tracks, Then they are packed and the clone is as it was", async () => {
  const world = setup();
  const repo = path.join(scratch(world), "repo");
  git(world.root, "clone", "-q", world.bare, path.join(world.root, "clone"));
  fs.mkdirSync(scratch(world), { recursive: true });
  fs.renameSync(path.join(world.root, "clone"), repo);
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  put(repo, "node_modules/.package-lock.json", "{}");
  put(repo, "node_modules/patched/index.js", "a patch of ours\n");
  git(repo, "add", "-f", "node_modules");
  const sha = commit(repo, "mine.txt");
  put(repo, "not-committed.txt");
  await pack(world);
  expect(fs.existsSync(repo)).toBe(false);
  await back(world);
  // A clone comes back with its commits and with what was in no commit.
  expect(git(repo, "rev-parse", "HEAD")).toBe(sha);
  expect(git(repo, "status", "--short")).toBe("?? not-committed.txt");
  expect(textIn(repo, "node_modules/patched/index.js")).toBe("a patch of ours\n");
});

test("Given a folder with nothing but empty ones in it, Then it goes and leaves no index", async () => {
  const world = setup();
  fs.mkdirSync(path.join(scratch(world), "deep"), { recursive: true });
  writeScratchOwner(scratch(world), { session: "lead-1" });
  await pack(world);
  sweepScratch(world.main, { apply: true, env: world.env, now: Date.now() + 8 * DAY });
  expect(fs.existsSync(scratch(world))).toBe(false);
  expect(readOldNotes(world.env).notes).toEqual([]);
});

test("Given a worktree of a repository outside, or a repository with a worktree outside, Then the folder stays, with the reason", async () => {
  const world = setup();
  const nested = path.join(scratch(world), "wt");
  put(scratch(world), "a.md");
  git(world.main, "worktree", "add", "-q", "--detach", nested, "main");
  const sha = commit(nested, "only.txt");
  const own = path.join(scratch(world, "y"), "repo");
  git(world.root, "clone", "-q", world.bare, own);
  git(own, "worktree", "add", "-q", "--detach", path.join(world.root, "outside"));
  const bare = path.join(scratch(world, "bare"), "b.git");
  git(world.root, "clone", "-q", "--bare", world.bare, bare);
  git(bare, "worktree", "add", "-q", "--detach", path.join(world.root, "outside-bare"), "main");
  // One that is whole in the folder is packed with it.
  const whole = path.join(scratch(world, "z"), "repo");
  git(world.root, "clone", "-q", world.bare, whole);
  git(whole, "worktree", "add", "-q", "--detach", path.join(scratch(world, "z"), "beside"));
  const { left, packed } = await pack(world);
  expect(packed).toEqual([expect.objectContaining({ name: "proj/z" })]);
  expect(left.map((one) => path.basename(one.path)).toSorted()).toEqual(["bare", "x", "y"]);
  for (const { reason } of left)
    expect(reason).toMatch(/is a git worktree tied to|has a git worktree at/u);
  expect(git(nested, "cat-file", "-t", sha)).toBe("commit");
});

test("Given a .git file whose repository is gone, Then the folder is packed and the index says so, but not where a disk may only not be connected", async () => {
  const world = setup();
  const gone = path.join(world.root, "deleted", ".git", "worktrees", "wt");
  const elsewhere = path.join(path.parse(world.root).root, "no-such-disk", "repo", ".git");
  put(scratch(world), "a.md", "a\n");
  put(scratch(world), "wt/.git", `gitdir: ${gone}\n`);
  put(scratch(world, "disk"), "wt/.git", `gitdir: ${elsewhere}\n`);
  const own = path.join(scratch(world, "own"), "repo");
  git(world.root, "clone", "-q", world.bare, own);
  put(own, ".git/worktrees/w/gitdir", `${path.join(elsewhere, "..", "w", ".git")}\n`);
  // A link in the temp folder leads to that disk, so its place is there.
  const names = ["x"];
  if (!isWindows) {
    fs.symlinkSync(path.dirname(elsewhere), path.join(world.root, "mounted"));
    put(scratch(world, "linked"), "wt/.git", `gitdir: ${path.join(world.root, "mounted", "b")}\n`);
  }
  const { packed, left } = await pack(world);
  expect(packed.map(({ name }) => name)).toEqual(names.map((name) => `proj/${name}`));
  expect(left).toHaveLength(isWindows ? 2 : 3);
  for (const { reason } of left) expect(reason).toContain("may be on a disk that is not connected");
  expect(noteOf(world).goneGit).toEqual({
    count: 1,
    first: [{ path: "wt/.git", target: gone }],
  });
  await back(world);
  expect(textIn(scratch(world), "wt/.git")).toBe(`gitdir: ${gone}\n`);
});

test("Given slices that are called like a draft or like another's packed file, Then none is deleted or written over", async () => {
  const world = setup();
  const root = oldNotesRoot(world.env);
  const names = ["workit-draft-notes", ".draft-pack-notes", "x.notes", "x.tar", "x.tar.notes"];
  put(scratch(world), "a.md", "a\n");
  put(scratch(world), "run.log", "log\n");
  await pack(world);
  for (const name of names) put(scratch(world, name), "precious.md", `${name}\n`);
  await pack(world);
  const old = new Date(Date.now() - 3 * DAY);
  for (const note of readOldNotes(world.env).notes) fs.utimesSync(packedFile(root, note), old, old);
  await dropScripts(root, noteOf(world), Date.now());
  put(scratch(world, "later"), "b.md");
  await pack(world);
  for (const name of names) {
    expect(await back(world, name)).toMatchObject({ path: scratch(world, name) });
    expect(textIn(scratch(world, name), "precious.md")).toBe(`${name}\n`);
  }
});

test("Given a file in the place of the packed one, Then it is never replaced", async () => {
  const world = setup();
  const root = oldNotesRoot(world.env);
  put(scratch(world), "a.md", "a\n");
  put(scratch(world), "run.log", "log\n");
  const theirs = path.join(root, "proj", "x.tar.zst");
  fs.linkSync = (from, to) => {
    if (to === theirs) fs.writeFileSync(theirs, "theirs");
    linkSync(from, to);
  };
  expect((await pack(world)).left[0].reason).toContain("EEXIST");
  expect(fs.readFileSync(theirs, "utf8")).toBe("theirs");
  expect(textIn(scratch(world), "a.md")).toBe("a\n");

  Object.assign(fs, { linkSync });
  rmSync(theirs);
  await pack(world);
  const small = path.join(root, "proj", "x.tar.notes.zst");
  fs.writeFileSync(small, "theirs");
  await expect(dropScripts(root, noteOf(world), Date.now())).rejects.toThrow("EEXIST");
  expect(fs.readFileSync(small, "utf8")).toBe("theirs");
  await back(world);
  expect(filesOf(scratch(world))).toEqual(["a.md", "run.log"]);
});

test("Given names that begin with two dots, Then they come back", async () => {
  const world = setup();
  put(scratch(world), "..plan.md", "a plan\n");
  put(scratch(world), "..old/b.md", "b\n");
  await pack(world);
  expect(await back(world)).toMatchObject({ path: scratch(world) });
  expect(filesOf(scratch(world))).toEqual(["..old/b.md", "..plan.md"]);
});

test.skipIf(isWindows)(
  "Given a removal that stopped half way, When the folder is moved away and brought back, Then the next run does not take it again",
  async () => {
    const world = setup();
    put(scratch(world), "a.md");
    put(scratch(world), "late/b.md");
    const late = path.join(scratch(world), "late", "new.md");
    fs.linkSync = (from, to) => {
      linkSync(from, to);
      if (String(to).endsWith(".tar.zst")) fs.writeFileSync(late, "new\n");
    };
    expect((await pack(world)).left[0].reason).toContain("still there in part");
    expect(noteOf(world).clearing).toBe(true);
    fs.renameSync(scratch(world), path.join(world.root, "away"));
    await back(world);
    expect(await pack(world, 0)).toMatchObject({ packed: [], left: [] });
    expect(filesOf(scratch(world))).toEqual(["a.md", "late/b.md"]);
  },
);

test("Given a file that gets other words of the same length while it is packed, Then the packed file is thrown away and the folder stays", async () => {
  const world = setup();
  const file = path.join(scratch(world), "a.md");
  put(scratch(world), "a.md", "one\n");
  fs.promises.open = async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const { sync } = handle;
    // Everything was read by then, so only the comparison can see it.
    if (args[1] === "wx")
      handle.sync = async () => {
        fs.writeFileSync(file, "two\n");
        await sync.call(handle);
      };
    return handle;
  };
  expect((await pack(world)).left[0].reason).toContain("a.md changed while it was packed");
  expect(readOldNotes(world.env)).toEqual({ notes: [], strays: [] });
  expect(fs.readFileSync(file, "utf8")).toBe("two\n");
});

for (const [what, change] of [
  [
    "another file of its size and time",
    (file: string) => {
      const { atime, mtime } = fs.statSync(file);
      fs.writeFileSync(`${file}.new`, "two\n");
      fs.utimesSync(`${file}.new`, atime, mtime);
      fs.renameSync(`${file}.new`, file);
    },
  ],
  ["other words of its length", (file: string) => fs.writeFileSync(file, "two\n")],
] as const)
  test(`Given ${what} after the comparison, Then that one is not deleted`, async () => {
    const world = setup();
    const file = path.join(scratch(world), "a.md");
    put(scratch(world), "a.md", "one\n");
    const old = new Date(Date.now() - 20 * DAY);
    fs.utimesSync(file, old, old);
    fs.linkSync = (from, to) => {
      linkSync(from, to);
      if (String(to).endsWith(".tar.zst")) change(file);
    };
    expect((await pack(world)).left[0].reason).toContain("a.md changed after it was packed");
    expect(fs.readFileSync(file, "utf8")).toBe("two\n");
  });

/** Packed notes that ended, unused for 420 days, and named to the person 9 days ago. */
const due = async (world: World, names: string[], what: "age" | "size" = "age") => {
  const day = (ago: number) => new Date(Date.now() - ago * DAY).toISOString();
  for (const name of names) {
    put(scratch(world, name), "a.md", `${name}\n`);
    put(scratch(world, name), "run.log", "log\n");
  }
  await pack(world);
  for (const name of names)
    updateNote(oldNotesRoot(world.env), `proj/${name}`, () => ({
      ended: day(500),
      used: day(what === "age" ? 420 : 20),
      packedAt: day(what === "age" ? 420 : 20),
      notice: { what, at: day(10), seen: day(9) },
    }));
  return () =>
    expireOldNotes({ env: world.env, actor, toldAt: null, tell: () => true, scriptsBytes: 0 });
};

test("Given notes that are used while the expiry is at work, Then they stay", async () => {
  const world = setup();
  const root = oldNotesRoot(world.env);
  const expire = await due(world, ["a", "b"]);
  fs.rmSync = (file, options) => {
    if (String(file).endsWith("a.tar.zst")) markUsed(root, "proj/b", Date.now());
    rmSync(file, options);
  };
  expect(await expire()).toEqual({ deleted: ["proj/a"], dropped: [] });
  expect(await back(world, "b")).toMatchObject({ path: scratch(world, "b") });
});

test("Given notes that are used while their scripts are taken out, Then they keep them", async () => {
  const world = setup();
  const root = oldNotesRoot(world.env);
  const expire = await due(world, ["a"], "size");
  fs.createWriteStream = (...args) => {
    markUsed(root, "proj/a", Date.now());
    return createWriteStream(...args);
  };
  expect(await expire()).toEqual({ deleted: [], dropped: [] });
  expect(fs.readdirSync(path.join(root, "proj")).toSorted()).toEqual(["a.json", "a.tar.zst"]);
  await back(world, "a");
  expect(filesOf(scratch(world, "a"))).toEqual(["a.md", "run.log"]);
});

test("Given a restore that has begun, When the expiry runs, Then both leave the notes whole", async () => {
  const world = setup();
  const expire = await due(world, ["a"]);
  const [restored, expired] = await Promise.all([back(world, "a"), expire()]);
  expect(restored).toMatchObject({ path: scratch(world, "a") });
  expect(expired).toEqual({ deleted: [], dropped: [] });
  expect(noteOf(world, "a")).toBeDefined();
});

test("Given a list that used all notes at once, Then over the limit the one that was packed first goes first", async () => {
  const world = setup();
  const expire = await due(world, ["a", "b"], "size");
  const root = oldNotesRoot(world.env);
  updateNote(root, "proj/a", () => ({ packedAt: new Date(Date.now() + 9 * DAY).toISOString() }));
  for (const name of ["proj/a", "proj/b"])
    updateNote(root, name, ({ used }) => ({ used: used.slice(0, 11) + "00:00:00.000Z" }));
  expect((await expire()).dropped).toEqual(["proj/b", "proj/a"]);
});

test("Given patches among the notes, When the size limit takes the scripts, Then the patches stay", async () => {
  const world = setup();
  for (const name of ["fix.patch", "fix.diff", "run.log"]) put(scratch(world), name);
  await pack(world);
  await dropScripts(oldNotesRoot(world.env), noteOf(world), Date.now());
  await back(world);
  expect(filesOf(scratch(world))).toEqual(["fix.diff", "fix.patch"]);
});

test.skipIf(isWindows)(
  "Given a run that is killed at each step while it takes the scripts out, Then the notes come back every time",
  async () => {
    const source = (file: string) =>
      JSON.stringify(path.resolve(import.meta.dir, "../../packages/workit-core/src/core", file));
    let step = 0;
    for (; ; step += 1) {
      const world = setup();
      put(scratch(world), "a.md", "a\n");
      put(scratch(world), "run.log", "log\n");
      await pack(world);
      const file = path.join(world.root, "killed.ts");
      fs.writeFileSync(
        file,
        `import fs from "node:fs";
import { dropScripts } from ${source("old-notes-pack.ts")};
import { readOldNotes } from ${source("old-notes-store.ts")};
let left = ${step};
for (const name of ["linkSync", "renameSync", "rmSync", "writeFileSync", "fsyncSync", "createWriteStream"]) {
  const real = fs[name];
  fs[name] = (...args) => { if (left-- === 0) process.kill(process.pid, "SIGKILL"); return real(...args); };
}
await dropScripts(${JSON.stringify(oldNotesRoot(world.env))}, readOldNotes(process.env).notes[0], Date.now());`,
      );
      const child = spawn(process.execPath, [file], {
        env: world.env,
        stdio: ["ignore", "ignore", "inherit"],
      });
      const died = await new Promise((done) =>
        child.on("close", (code, signal) => done(signal ?? code)),
      );
      // Cut short or not, it can be done again.
      if (noteOf(world).parts[1])
        await dropScripts(oldNotesRoot(world.env), noteOf(world), Date.now());
      await back(world);
      expect(filesOf(scratch(world)), `step ${step}`).toEqual(["a.md"]);
      if (died === 0) break;
      expect(died, `step ${step}`).toBe("SIGKILL");
    }
    expect(step).toBeGreaterThan(5);
  },
  spawnHeavyTimeout() * 2,
);

test("Given a session whose process runs, Then its folder stays however idle it is, and goes once the process is gone", async () => {
  const world = setup();
  const dir = path.join(world.state, "scratch", "sessions", "ses-1");
  put(dir, "a.md");
  writeScratchOwner(dir, { session: "ses-1" });
  const marker = (pid: number, days: number) =>
    put(
      path.join(world.state, "live-sessions"),
      "ses-1.json",
      JSON.stringify({
        version: 1,
        session: "ses-1",
        leads: [],
        host: "claude_code",
        pid,
        pidStart: null,
        machine: os.hostname(),
        checkout: world.main,
        heartbeatAt: new Date(Date.now() + days * DAY).toISOString(),
        endedAt: new Date(Date.now() + days * DAY).toISOString(),
      }),
    );
  marker(process.pid, 0);
  expect(await pack(world, 25)).toMatchObject({ packed: [] });
  expect(fs.existsSync(dir)).toBe(true);
  const gone = Number(
    execFileSync(process.execPath, ["-e", "console.log(process.pid)"], {
      timeout: 30_000,
    }),
  );
  marker(gone, 0);
  await pack(world, 25);
  expect(fs.existsSync(dir)).toBe(false);
});

/** An OpenCode session's folder, and the time that the host's own store has for it. */
const onOpencode = (world: World, id: string) => {
  const env = { ...world.env, XDG_DATA_HOME: path.join(world.root, "data") };
  const file = path.join(env.XDG_DATA_HOME, "opencode", "opencode.db");
  put(path.join(world.state, "scratch", "sessions", id), "a.md");
  writeScratchOwner(path.join(world.state, "scratch", "sessions", id), { session: id });
  return {
    dir: path.join(world.state, "scratch", "sessions", id),
    file,
    hostSays: (at: number) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const db = new Database(file);
      db.run("CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER)");
      db.run("INSERT OR REPLACE INTO session_v2 VALUES (?, ?)", [id, at]);
      db.close();
    },
    /** What the sweep does in so many days; the process of the server runs on. */
    in: (days: number) =>
      packOldNotes(world.main, { env, now: Date.now() + days * DAY }).then(({ packed }) =>
        packed.map(({ name }) => name),
      ),
  };
};
const serverMarker = (world: World, session: string, host: string, pid: number, days: number) =>
  put(
    path.join(world.state, "live-sessions"),
    `${session}.json`,
    JSON.stringify({
      version: 1,
      session,
      leads: [],
      host,
      pid,
      pidStart: null,
      machine: os.hostname(),
      checkout: path.join(world.root, session),
      heartbeatAt: new Date(Date.now() + days * DAY).toISOString(),
    }),
  );

test("Given a session of OpenCode, whose server runs on, Then its folder waits until 14 days after the session's own last work", async () => {
  const world = setup();
  const session = onOpencode(world, "ses_1");
  serverMarker(world, "ses_1", "opencode", process.pid, 0);
  expect(await session.in(13)).toEqual([]);
  // The host saw it later than Workit did.
  session.hostSays(Date.now() + 5 * DAY);
  expect(await session.in(18)).toEqual([]);
  expect(await session.in(20)).toEqual(["sessions/ses_1"]);
  expect(readOldNotes(world.env).notes[0].session).toBe("ses_1");
});

test("Given a session of OpenCode of which nothing says when it was last at work, or a store that cannot be read, Then its folder stays", async () => {
  const world = setup();
  const session = onOpencode(world, "ses_1");
  expect(await session.in(300)).toEqual([]);
  serverMarker(world, "ses_1", "opencode", process.pid, 0);
  put(path.dirname(session.file), path.basename(session.file), "no database");
  expect(await session.in(300)).toEqual([]);
  fs.rmSync(session.file);
  expect(await session.in(300)).toEqual(["sessions/ses_1"]);
});

test("Given two sessions of Codex in one process, Then it proves nothing for either; one alone in its process keeps its folder", async () => {
  const world = setup();
  const folder = (id: string) => {
    put(scratch(world, id), "a.md");
    writeScratchOwner(scratch(world, id), { session: id });
  };
  for (const id of ["one", "two", "alone"]) folder(id);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    for (const id of ["one", "two"]) serverMarker(world, id, "codex_cli", process.pid, 0);
    serverMarker(world, "alone", "codex_cli", child.pid!, 0);
    expect((await pack(world, 13)).packed).toEqual([]);
    expect(
      (await pack(world, 15)).packed
        .map(({ name }) => name)
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(["proj/one", "proj/two"]);
  } finally {
    child.kill("SIGKILL");
  }
});

test("Given a session that comes back, Then one line names its packed folders with the command, until they are back; what it had ended itself is not named", async () => {
  const world = setup();
  for (const name of ["x", "y", "theirs", "ended"]) put(scratch(world, name), "a.md", `${name}\n`);
  for (const name of ["x", "y"]) writeScratchOwner(scratch(world, name), { session: "lead-9" });
  writeScratchOwner(scratch(world, "theirs"), { session: "lead-7" });
  writeScratchOwner(scratch(world, "ended"), { session: "lead-9" });
  const origin = { from: scratch(world, "ended"), repo: null, branch: null, landed: false };
  handOver(origin.from, "proj", origin, world.env);
  await pack(world);
  expect(readOldNotes(world.env).notes).toHaveLength(4);
  const both = packedOfSession("lead-9", world.env)!;
  expect(both.split("\n")).toHaveLength(1);
  expect(both).toContain("2 scratch folders of this session");
  expect(both).toContain("workit gc --restore <name>");
  expect(both).not.toMatch(/theirs|ended/u);
  await back(world, "y");
  // An agent that made the folder anew, and put nothing in, still hears it, and the command works.
  fs.mkdirSync(scratch(world), { recursive: true });
  const one = packedOfSession("lead-9:agent-1", world.env)!;
  expect(one).toContain(scratch(world));
  const [, name] = /workit gc --restore (\S+)$/u.exec(one)!;
  expect(await restoreOldNotes(name, { env: world.env })).toMatchObject({ path: scratch(world) });
  expect(textIn(scratch(world), "a.md")).toBe("x\n");
  expect(packedOfSession("lead-9", world.env)).toBeNull();
});

test("Given a folder in the place that holds something, When notes are brought back, Then nothing of it is touched", async () => {
  const world = setup();
  put(scratch(world), "a.md", "old\n");
  await pack(world);
  put(scratch(world), "a.md", "new\n");
  writeScratchOwner(scratch(world), { session: "lead-1" });
  expect(await back(world)).toEqual({ error: expect.stringContaining("is there already") });
  expect(filesOf(scratch(world))).toEqual([".workit-owner.json", "a.md"]);
  expect(textIn(scratch(world), "a.md")).toBe("new\n");
});

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

test("Given a secret in a note, Then no index, list or search shows it, also one of an index that has it, and the packed file keeps it", async () => {
  const world = setup();
  put(scratch(world), "token.md", `the login is ${TOKEN}\n`);
  await pack(world);
  const index = path.join(oldNotesRoot(world.env), "proj", "x.json");
  expect(fs.readFileSync(index, "utf8")).not.toContain(TOKEN);
  updateNote(oldNotesRoot(world.env), "proj/x", () => ({
    notes: [{ path: "token.md", lines: [`the login is ${TOKEN}`] }],
  }));
  const shown = [
    listOldNotes(world.env).notes,
    await findOldNotes("the login", { env: world.env }),
    await findOldNotes("the login", { env: world.env, all: true }),
  ];
  for (const one of shown) {
    expect(JSON.stringify(one)).toContain("the login is");
    expect(JSON.stringify(one)).not.toContain(TOKEN);
  }
  await back(world);
  expect(textIn(scratch(world), "token.md")).toContain(TOKEN);
});

test("Given a runtime without zstd, When notes are brought back, Then one line says what to do", async () => {
  const world = setup();
  put(scratch(world), "a.md");
  await pack(world);
  packRuntime.hasZstd = () => false;
  expect(await back(world)).toEqual({
    error:
      "proj/x did not come back: this runtime has no zstd: use Node 24, or open the file with tar -xf",
  });
});

// macOS refuses to make such a link.
test.skipIf(process.platform !== "linux")(
  "Given a link whose target is no UTF-8, Then the folder stays",
  async () => {
    const world = setup();
    put(scratch(world), "a.md");
    const target = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
    fs.symlinkSync(target, path.join(scratch(world), "l"));
    const { left } = await pack(world);
    expect(left[0].reason).toContain("cannot read where the link");
    expect(fs.readlinkSync(path.join(scratch(world), "l"), { encoding: "buffer" })).toEqual(target);
  },
);
