// One trash entry whose purge was cut short, whose files are half gone or whose
// name another one wants (see cleanup-claim.test.ts), and what a restore says then.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
import {
  managedWorktreeRoot,
  purgeTrash,
  restoreTrash,
  trashEntries,
} from "@/packages/workit-core/src/core/cleanup";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  comesBack,
  GIT_RUN,
  gitHook,
  job,
  midway,
  runScript,
  SOURCE,
  start,
  swept,
  trash,
} from "./cleanup-claim-world";
import {
  added,
  commit,
  git,
  gitDir,
  land,
  put,
  reset,
  setup,
  slice,
  sweep,
  type Slice,
  type World,
} from "./cleanup-world";

// A case here starts up to ten processes one after another: 15.6 s on a loaded runner.
setDefaultTimeout(spawnHeavyTimeout() * 3);
afterEach(reset);

test("Given a purge that has begun to delete, When a restore runs right then, Then it is refused and the purge ends", () => {
  const world = setup();
  const item = swept(world);
  const log = path.join(world.root, "restore.log");
  const restore = job(world, item, "restore");
  const run = start(
    world,
    job(
      world,
      item,
      "purge",
      midway(
        `fs.writeFileSync(${JSON.stringify(log)}, spawnSync(process.execPath, [${JSON.stringify(restore)}], { encoding: "utf8", timeout: 60_000 }).stdout);`,
      ),
    ),
  );
  expect(JSON.parse(run.stdout)).toMatchObject({ purged: [{ name: "x" }], kept: [] });
  expect(JSON.parse(readFileSync(log, "utf8"))).toEqual({
    error: expect.stringMatching(
      /^cannot restore x: another cleanup, purge or restore is working/u,
    ),
  });
  expect(existsSync(item.dir)).toBe(false);
  expect(trashEntries(world.main)).toEqual([]);
});

for (const torn of [["workit-claim"], ["workit-claim", "workit-claim-torn"]])
  test(`Given ${torn.join(" and ")} that nobody can read, left by a crash, When a restore runs, Then it ends, restores, and leaves no claim`, () => {
    const world = setup();
    const item = swept(world);
    const admin = gitDir(trash(world));
    const then = new Date(Date.now() - 60_000);
    for (const name of torn) {
      writeFileSync(path.join(admin, name), "{ torn");
      utimesSync(path.join(admin, name), then, then);
    }
    // In a process of its own: an endless walk is a failure here, not a hung suite.
    const run = spawnSync(process.execPath, [job(world, item, "restore")], {
      cwd: world.root,
      env: { ...world.env, PATH: process.env.PATH ?? "" },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ path: item.dir, branch: "feature/x" });
    const left = readdirSync(admin).filter((name) => name.startsWith("workit-claim"));
    expect(left.filter((name) => name !== "workit-claim-torn")).toEqual([]);
  });

test("Given a purge killed after the first file it deleted, Then a restore says that the tree is not whole and names the commit, and the next purge finishes it, however young", () => {
  const world = setup();
  const item = swept(world);
  const run = start(
    world,
    job(world, item, "purge", midway(`process.kill(process.pid, "SIGKILL");`)),
  );
  // Windows reports a kill as an exit code, not as a signal.
  expect(run.status).not.toBe(0);
  expect(existsSync(path.join(trash(world), "x.txt"))).toBe(false);
  expect(restoreTrash(world.main, "x")).toEqual({
    error: `the purge of x was cut short, so its files are not whole; its commit is ${item.head} (git branch <name> ${item.head})`,
  });
  expect(purgeTrash(world.main, 14, world.env)).toMatchObject({
    purged: [{ name: "x" }],
    kept: [],
  });
  expect(existsSync(trash(world))).toBe(false);
  expect(restoreTrash(world.main, "feature/x")).toMatchObject({ branch: "feature/x" });
});

test("Given a claim that a dead process left, and one more that took over and died, Then six restores at once: one gets the worktree, no claim is left", async () => {
  const world = setup();
  const item = swept(world);
  const admin = path.join(world.main, ".git", "worktrees", "x");
  const dead = (nonce: string) =>
    JSON.stringify({ pid: 2 ** 30, processStart: "1", host: owner.host, nonce });
  // This machine's host string, from a claim that a killed purge leaves.
  start(world, job(world, item, "purge", midway(`process.kill(process.pid, "SIGKILL");`)));
  const owner = JSON.parse(readFileSync(path.join(admin, "workit-claim"), "utf8"));
  put(
    admin,
    "workit-trashed.json",
    readFileSync(path.join(admin, "workit-trashed.json"), "utf8").replace("true", "false"),
  );
  git(trash(world), "checkout", "-q", "HEAD", "--", "x.txt");
  writeFileSync(path.join(admin, "workit-claim"), dead("one"));
  writeFileSync(path.join(admin, "workit-claim-one"), dead("two"));
  const file = job(world, item, "restore");
  const out = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const child = Bun.spawn([process.execPath, file], { cwd: world.root, env: world.env });
      return JSON.parse(await new Response(child.stdout).text()) as { path?: string };
    }),
  );
  expect(out.filter((one) => one.path)).toHaveLength(1);
  comesBack(world, item);
});

/** Merges and trashes a second worktree at the place of `x`, after the first one is in the trash. */
const twice = (world: World) => {
  const { dir } = swept(world);
  git(world.main, "worktree", "add", "-q", "-b", "feature/again", dir, "main");
  const head = commit(dir, "again.txt");
  return { dir, head, branch: "feature/again" } satisfies Slice;
};

/** The command that trashes one worktree in a process of its own; what came out is in `log`. */
const taker = (world: World, item: Slice, prelude = "") => {
  const file = path.join(world.root, `take-${path.basename(item.dir)}.ts`);
  const log = `${file}.log`;
  const args = [world.main, item.dir, item.branch, item.head].map((arg) => JSON.stringify(arg));
  writeFileSync(
    file,
    `import fs, { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { trashWorktree } from ${JSON.stringify(SOURCE)};
import { gitSeam } from ${JSON.stringify(GIT_RUN)};
${prelude}
writeFileSync(${JSON.stringify(log)}, JSON.stringify(trashWorktree(${args.join(", ")})));
`,
  );
  return { file, log, out: () => JSON.parse(readFileSync(log, "utf8")) };
};

for (const match of ["worktree move", "update-ref --no-deref HEAD"])
  for (const when of ["before", "after"] as const)
    for (const held of ["x", "x-2"])
      test(`Given an x in the trash, and a cleanup of ${held} held ${when} its \`git ${match}\`, When another x and a worktree called x-2 are trashed at once, Then both are whole in the trash and both restore`, () => {
        const world = setup();
        const again = twice(world);
        const real = slice(world, "x-2");
        const [first, second] = held === "x" ? [again, real] : [real, again];
        const two = taker(world, second);
        const { prelude, hit } = gitHook(world, match, when, runScript(two.file));
        const one = taker(world, first, prelude);
        expect(start(world, one.file).status).toBe(0);
        expect(existsSync(hit)).toBe(true);
        for (const [item, taken] of [
          [first, one.out()],
          [second, two.out()],
        ]) {
          expect(taken).toMatchObject({ trashed: { from: item.dir } });
          const { name, path: at } = taken.trashed;
          expect(path.dirname(at)).toBe(path.dirname(trash(world)));
          if (item === real) expect(name).toBe("x-2");
          expect(git(at, "status", "--porcelain")).toBe("");
          expect(restoreTrash(world.main, name)).toMatchObject({
            path: item.dir,
            branch: item.branch,
          });
          expect(git(item.dir, "rev-parse", "HEAD")).toBe(item.head);
          expect(git(item.dir, "status", "--porcelain")).toBe("");
        }
      });

test("Given a directory that comes to be at the name a cleanup chose, right before its move, Then the worktree is back in its place, unlocked, and the directory is untouched", () => {
  const world = setup();
  const item = slice(world, "x");
  const { prelude, hit } = gitHook(
    world,
    "worktree move",
    "before",
    `fs.mkdirSync(${JSON.stringify(trash(world))}, { recursive: true }); fs.writeFileSync(${JSON.stringify(path.join(trash(world), "theirs"))}, "");`,
  );
  const { file, out } = taker(world, item, prelude);
  start(world, file);
  expect(existsSync(hit)).toBe(true);
  expect(out()).toEqual({ kept: `${trash(world)} was taken meanwhile` });
  expect(readdirSync(trash(world))).toEqual(["theirs"]);
  expect(trashEntries(world.main)).toEqual([]);
  comesBack(world, item);
});

test("Given two trash entries of one place, When the second is restored while the restore of the first is about to move it, Then the first stays whole in the trash and the second is untouched", () => {
  const world = setup();
  const again = twice(world);
  const { file, out } = taker(world, again);
  start(world, file);
  const baseRestore = job(world, again, "restore", "", "restore-other");
  const other = path.join(world.root, "other.ts");
  writeFileSync(
    other,
    readFileSync(baseRestore, "utf8").replace('"x")', `${JSON.stringify(out().trashed.name)})`),
  );
  const { prelude, hit } = gitHook(world, "worktree move", "before", runScript(other));
  const held = job(world, again, "restore", prelude, "restore-held");
  const run = start(world, held);
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(run.stdout)).toEqual({
    error: `cannot restore x: ${again.dir} was taken meanwhile`,
  });
  expect(git(again.dir, "status", "--porcelain", "--branch")).toBe("## feature/again");
  expect(git(again.dir, "rev-parse", "HEAD")).toBe(again.head);
  expect(trashEntries(world.main)).toMatchObject([{ name: "x", path: trash(world) }]);
  expect(git(trash(world), "status", "--porcelain")).toBe("");
});

test("Given a purge killed while it deleted, and a second one killed while it writes its record, Then a restore says that the tree is not whole and names the commit, and the next purge finishes it", () => {
  const world = setup();
  const item = swept(world);
  const kill = `process.kill(process.pid, "SIGKILL");`;
  start(world, job(world, item, "purge", midway(kill)));
  const cut = `
const write = fs.writeFileSync;
fs.writeFileSync = (file, text, options) => {
  if (!String(text).includes('"purging"')) return write(file, text, options);
  write(file, String(text).slice(0, 9), options);
  ${kill}
};`;
  expect(start(world, job(world, item, "purge", cut)).status).not.toBe(0);
  expect(restoreTrash(world.main, "x")).toEqual({
    error: `the purge of x was cut short, so its files are not whole; its commit is ${item.head} (git branch <name> ${item.head})`,
  });
  expect(purgeTrash(world.main, 14, world.env)).toMatchObject({ purged: [{ name: "x" }] });
});

/** The note of a restore that finds `names` missing, `total` in all. */
const missingNote = (item: Slice, total: string, names: string) =>
  `${total} missing (${names}); git -C ${process.platform === "win32" ? `'${item.dir}'` : item.dir} checkout-index --all --index --quiet brings back what is missing and changes no other file (it exits 1 when it left an edited file alone). Files that git does not track may be gone too.`;

const RECORD = "workit-trashed.json";
const RECORDS: Record<string, (file: string) => void> = {
  "no record, as 3.2.1 leaves it": (file) => rmSync(file),
  "a record that names no purge": (file) =>
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ purging: false }),
  "a cut record": (file) => writeFileSync(file, '{"dir":12'),
};

for (const [what, record] of Object.entries(RECORDS))
  test(`Given a half-deleted trash entry with ${what}, Then a restore gives it back, first names what is missing, and its command brings back only that`, () => {
    const world = setup();
    const dir = added(world, "x");
    for (const name of ["a", "b", "c", "d", "edited", "hidden"]) put(dir, `${name}.txt`);
    commit(dir, "x.txt");
    const item = land(world, dir, "x");
    git(world.main, "fetch", "-q", "origin");
    expect(sweep(world).removed).toEqual([dir]);
    record(path.join(gitDir(trash(world)), RECORD));
    for (const name of ["a", "b", "c", "d"]) rmSync(path.join(trash(world), `${name}.txt`));
    expect(restoreTrash(world.main, "x")).toEqual({
      path: dir,
      branch: "feature/x",
      missing: 4,
      notes: [missingNote(item, "4 tracked files", "a.txt, b.txt, c.txt, ...")],
    });
    expect(existsSync(path.join(dir, "a.txt"))).toBe(false);
    put(dir, "edited.txt", "mine\n");
    git(dir, "update-index", "--assume-unchanged", "hidden.txt");
    put(dir, "hidden.txt", "mine too\n");
    const back = spawnSync("git", ["-C", dir, "checkout-index", "--all", "--index", "--quiet"], {
      timeout: 30_000,
    });
    expect(back.status).toBe(1);
    expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("x\n");
    expect(git(dir, "status", "--porcelain")).toBe("M edited.txt");
    for (const [name, text] of [
      ["edited", "mine\n"],
      ["hidden", "mine too\n"],
    ])
      expect(readFileSync(path.join(dir, `${name}.txt`), "utf8")).toBe(text);
  });

// OS barrier: tests POSIX `sh -c` quoting of `$(...)` and apostrophes; Windows emits PowerShell quoting and has no `/bin/sh`.
test.skipIf(process.platform === "win32")(
  "Given a half-deleted trash entry whose directory name has a space, an apostrophe and a command, When the printed command runs in a shell, Then the files are back and nothing else ran",
  () => {
    const world = setup();
    const name = "a b'c $(touch PWNED)";
    const dir = path.join(managedWorktreeRoot(world.env), "proj", name);
    mkdirSync(path.dirname(dir), { recursive: true });
    git(world.main, "worktree", "add", "-q", "-b", "feature/x", dir, "main");
    commit(dir, "x.txt");
    land(world, dir, "x");
    git(world.main, "fetch", "-q", "origin");
    expect(sweep(world).removed).toEqual([dir]);
    rmSync(path.join(path.dirname(trash(world)), name, "x.txt"));
    const back = restoreTrash(world.main, name);
    if ("error" in back) throw new Error(back.error);
    const command = /; (git -C .+ --quiet) brings back/u.exec(back.notes[0])?.[1] ?? "";
    const cwd = path.join(world.root, "empty");
    mkdirSync(cwd);
    const run = spawnSync("sh", ["-c", command], { cwd, encoding: "utf8", timeout: 30_000 });
    expect(run.status, `${command}: ${run.stderr}`).toBe(0);
    expect(readFileSync(path.join(dir, "x.txt"), "utf8")).toBe("x.txt\n");
    expect(readdirSync(cwd)).toEqual([]);
    expect(git(dir, "status", "--porcelain")).toBe("");
    const all = readdirSync(world.root, { recursive: true, encoding: "utf8" });
    expect(all.filter((file) => path.basename(file) === "PWNED")).toEqual([]);
  },
);

test("Given a cut record and a sparse checkout with a skip-worktree file that the user deleted, Then a restore brings it back without a word", () => {
  const world = setup();
  const dir = added(world, "x");
  for (const file of ["in/a.txt", "out/b.txt", "in/flagged.txt"]) put(dir, file);
  commit(dir, "x.txt");
  land(world, dir, "x");
  git(dir, "sparse-checkout", "set", "in");
  git(dir, "update-index", "--skip-worktree", "in/flagged.txt");
  rmSync(path.join(dir, "in/flagged.txt"));
  expect(existsSync(path.join(dir, "out/b.txt"))).toBe(false);
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([dir]);
  writeFileSync(path.join(gitDir(trash(world)), RECORD), '{"dir":12');
  expect(restoreTrash(world.main, "x")).toEqual({ path: dir, branch: "feature/x", notes: [] });
});

test.skipIf(process.platform !== "linux")(
  "Given a cut record and a file name that is not UTF-8, Then a restore is silent while the file is there and counts it when it is not",
  () => {
    for (const gone of [false, true]) {
      const world = setup();
      const dir = added(world, "x");
      const name = (at: string) =>
        Buffer.concat([Buffer.from(`${at}/caf`), Buffer.from([0xe9]), Buffer.from(".txt")]);
      writeFileSync(name(dir), "x\n");
      commit(dir, "x.txt");
      const item = land(world, dir, "x");
      git(world.main, "fetch", "-q", "origin");
      expect(sweep(world).removed).toEqual([dir]);
      writeFileSync(path.join(gitDir(trash(world)), RECORD), '{"dir":12');
      if (gone) rmSync(name(trash(world)));
      expect(restoreTrash(world.main, "x")).toEqual({
        path: dir,
        branch: "feature/x",
        ...(gone ? { missing: 1 } : {}),
        notes: gone ? [missingNote(item, "1 tracked file", "caf\uFFFD.txt")] : [],
      });
    }
  },
);

test("Given a tracked file that the user deleted, hidden from git, before the cleanup, Then a restore names it and does not bring it back", () => {
  const world = setup();
  const item = slice(world, "x");
  git(item.dir, "update-index", "--assume-unchanged", "x.txt");
  rmSync(path.join(item.dir, "x.txt"));
  git(world.main, "fetch", "-q", "origin");
  expect(sweep(world).removed).toEqual([item.dir]);
  expect(restoreTrash(world.main, "x")).toMatchObject({
    path: item.dir,
    missing: 1,
    notes: [missingNote(item, "1 tracked file", "x.txt")],
  });
  expect(existsSync(path.join(item.dir, "x.txt"))).toBe(false);
});

test("Given a trash entry whose .git file is gone, Then a restore is refused with its commit and moves nothing", () => {
  const world = setup();
  const item = swept(world);
  rmSync(path.join(trash(world), ".git"));
  expect(restoreTrash(world.main, "x")).toEqual({
    error: `${trash(world)} has no .git file, so git cannot restore it; its commit is ${item.head} (git branch <name> ${item.head})`,
  });
  expect(existsSync(item.dir)).toBe(false);
  expect(existsSync(path.join(trash(world), "x.txt"))).toBe(true);
});
