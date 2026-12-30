// A keep that is recorded while a sweep or a purge runs (see cleanup-claim.test.ts):
// it holds, or it says that it came too late.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  purgeTrash,
  restoreTrash,
  trashEntries,
  underKeeps,
} from "@/packages/workit-core/src/core/cleanup";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import {
  branchOnly,
  claimsLeft,
  comesBack,
  GIT_RUN,
  gitHook,
  holders,
  job,
  midway,
  readyFor,
  runScript,
  SOURCE,
  start,
  swept,
  trash,
} from "./cleanup-claim-world";
import { actor, git, gitDir, reset, setup, slice, sweep, type World } from "./cleanup-world";

// A case here starts up to ten processes one after another: 15.6 s on a loaded runner.
setDefaultTimeout(spawnHeavyTimeout() * 3);
afterEach(reset);

const LEDGER = path.resolve(import.meta.dir, "../../packages/workit-core/src/ledger.ts");

/** The script that records a keep of `value` in a process of its own, as another session does. */
const keepNow = (world: World, value: string) => {
  const file = path.join(world.root, "keep.ts");
  writeFileSync(
    file,
    `import { recordDecision } from ${JSON.stringify(LEDGER)};
const row = recordDecision(
  { cwd: ${JSON.stringify(world.main)}, actor: ${JSON.stringify(actor)}, branch: null },
  { what: "keep it", why: "the user: keep it", keep: [${JSON.stringify(value)}] },
);
if (!row.ok) throw new Error(row.error);
`,
  );
  return file;
};

/** x and y are in the trash, x the older one. */
const twoSwept = () => {
  const world = setup();
  const [x, y] = ["x", "y"].map((name) => {
    const item = slice(world, name);
    git(world.main, "fetch", "-q", "origin");
    expect(sweep(world).removed).toEqual([item.dir]);
    return item;
  });
  return { world, x, y };
};

for (const kind of ["worktree", "branch"] as const)
  test(`Given a purge of two entries held in the first one, When a ${kind} keep of the second is recorded meanwhile, Then the second stays, with its backup, and names the decision`, () => {
    const { world, x, y } = twoSwept();
    const value = kind === "branch" ? `branch:${y.branch}` : `worktree:${y.dir}`;
    const { prelude, hit } = gitHook(
      world,
      "worktree remove",
      "before",
      runScript(keepNow(world, value)),
    );
    const run = start(world, job(world, x, "purge", prelude));
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(hit)).toBe(true);
    expect(JSON.parse(run.stdout)).toMatchObject({
      purged: [{ name: "x" }],
      branches: [{ name: "feature/x" }],
      kept: [
        { name: "y", reason: expect.stringMatching(/^decision \S+ keeps it$/u) },
        { name: "feature/y" },
      ],
    });
    expect(restoreTrash(world.main, "y")).toMatchObject({ path: y.dir, branch: y.branch });
    expect(readFileSync(path.join(y.dir, "y.txt"), "utf8")).toBe("y.txt\n");
  });

test("Given a purge of two branch backups held in the first one, When the second branch is kept meanwhile, Then its backup stays", () => {
  const { world, x } = twoSwept();
  // The worktrees go first, so only the backups are left to purge.
  for (const name of ["x", "y"])
    git(world.main, "worktree", "remove", "--force", "--force", trash(world).replace(/x$/u, name));
  const { prelude, hit } = gitHook(
    world,
    "update-ref -d refs/workit/trash",
    "before",
    runScript(keepNow(world, "branch:feature/y")),
  );
  const run = start(world, job(world, x, "purge", prelude));
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(run.stdout)).toMatchObject({
    branches: [{ name: "feature/x" }],
    kept: [{ name: "feature/y", reason: expect.stringMatching(/^decision \S+ keeps it$/u) }],
  });
  expect(restoreTrash(world.main, "feature/y")).toMatchObject({ branch: "feature/y" });
});

for (const value of ["worktree", "branch"] as const)
  test(`Given a sweep of two worktrees held in the first one, When a ${value} keep of the second is recorded meanwhile, Then it stays in its place on its branch`, () => {
    const world = setup();
    const [x, y] = ["x", "y"].map((name) => slice(world, name));
    git(world.main, "fetch", "-q", "origin");
    const { prelude, hit } = gitHook(
      world,
      "worktree move",
      "before",
      runScript(keepNow(world, value === "branch" ? `branch:${y.branch}` : `worktree:${y.dir}`)),
    );
    const run = start(world, job(world, x, "sweep", prelude));
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(hit)).toBe(true);
    const out = JSON.parse(run.stdout);
    expect(out.removed).toEqual([x.dir]);
    expect(out.notes).toEqual([expect.stringMatching(/^kept y: decision \S+ keeps it$/u)]);
    expect(git(y.dir, "status", "--porcelain", "--branch")).toBe("## feature/y");
  });

test("Given a branch sweep held in its first branch, When the second is kept meanwhile, Then the second stays", () => {
  const world = setup();
  const [x, y] = ["x", "y"].map((name) => slice(world, name));
  git(world.main, "fetch", "-q", "origin");
  for (const { dir } of [x, y]) git(world.main, "worktree", "remove", dir);
  const { prelude, hit } = gitHook(
    world,
    "-d refs/heads/",
    "before",
    runScript(keepNow(world, "branch:feature/y")),
  );
  const run = start(world, job(world, x, "sweep-branch", prelude));
  expect(run.status, run.stderr).toBe(0);
  expect(existsSync(hit)).toBe(true);
  const out = JSON.parse(run.stdout);
  expect(out.deleted).toEqual(["feature/x"]);
  expect(out.notes).toEqual([
    expect.stringMatching(/^could not delete local feature\/y: decision \S+ keeps it$/u),
  ]);
  expect(git(world.main, "rev-parse", "feature/y")).toBe(y.head);
});

for (const when of ["before the sweep", "while it moves another"] as const)
  test(`Given a worktree whose directory is away and that is kept ${when}, Then the sweep does not prune its registration`, () => {
    const world = setup();
    const [x, y] = ["x", "y"].map((name) => slice(world, name));
    git(world.main, "fetch", "-q", "origin");
    renameSync(y.dir, `${y.dir}.away`);
    const keepFile = keepNow(world, `worktree:${y.dir}`);
    const early = when === "before the sweep";
    if (early) expect(start(world, keepFile).status).toBe(0);
    const prelude = early
      ? ""
      : gitHook(world, "worktree move", "before", runScript(keepFile)).prelude;
    const run = start(world, job(world, x, "sweep", prelude));
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).removed).toEqual([x.dir]);
    renameSync(`${y.dir}.away`, y.dir);
    expect(git(y.dir, "status", "--porcelain", "--branch")).toBe("## feature/y");
  });

test("Given a trash over its limit by one entry and a purge that is deleting that one, When a second purge runs right then, Then it does not take the next one for it", () => {
  const { world, x } = twoSwept();
  const old = (name: string, days: number) => {
    const entry = trashEntries(world.main).find((one) => one.name === name);
    const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const file = path.join(gitDir(entry?.path ?? ""), "locked");
    writeFileSync(file, readFileSync(file, "utf8").replace(entry?.at ?? "", at));
    return JSON.parse(readFileSync(path.join(path.dirname(file), "workit-trashed.json"), "utf8"))
      .bytes as number;
  };
  old("x", 3);
  const bytes = old("y", 2);
  const secondFile = job(world, x, "purge", "", "purge-second");
  writeFileSync(
    secondFile,
    readFileSync(secondFile, "utf8").replace(", -1)", `, 14, process.env, { bytes: ${bytes} })`),
  );
  const log = path.join(world.root, "second.log");
  const { prelude, hit } = gitHook(
    world,
    "status --porcelain",
    "before",
    runScript(secondFile, log),
  );
  const firstFile = job(world, x, "purge", prelude, "purge-first");
  writeFileSync(
    firstFile,
    readFileSync(firstFile, "utf8").replace(", -1)", `, 14, process.env, { bytes: ${bytes} })`),
  );
  const run = start(world, firstFile);
  expect(run.status, run.stderr).toBe(0);
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(readFileSync(log, "utf8")).purged).toEqual([]);
  expect(trashEntries(world.main).map((entry) => entry.name)).toEqual(["y"]);
});

for (const kind of ["worktree", "branch"] as const)
  for (const end of ["runs", "was killed"] as const)
    test(`Given a purge that has begun to delete an entry and ${end}, When a ${kind} keep of it is recorded, Then it says that it came too late, names the commit and records nothing`, () => {
      const world = setup();
      const item = swept(world);
      const value = kind === "branch" ? `branch:${item.branch}` : `worktree:${item.dir}`;
      const log = path.join(world.root, "keep.log");
      const file = path.join(world.root, "late.ts");
      writeFileSync(
        file,
        `import { writeFileSync } from "node:fs";
import { underKeeps } from ${JSON.stringify(SOURCE)};
const out = underKeeps(${JSON.stringify(world.main)}, [${JSON.stringify(value)}], () => "recorded", (why) => why);
writeFileSync(${JSON.stringify(log)}, out);
`,
      );
      const late = `spawnSync(process.execPath, [${JSON.stringify(file)}], { timeout: 60_000 });`;
      const kill = `process.kill(process.pid, "SIGKILL");`;
      start(world, job(world, item, "purge", midway(end === "runs" ? late : kill)));
      if (end === "was killed") spawnSync(process.execPath, [file], { timeout: 60_000 });
      expect(readFileSync(log, "utf8")).toBe(
        `${trash(world)}: its deletion has begun; its commit is ${item.head} (git branch <name> ${item.head})`,
      );
    });

test("Given a keep that is being recorded, When a purge runs right then, Then it leaves the entry and its backup, and no claim stays", () => {
  const world = setup();
  const item = swept(world);
  const value = [`worktree:${item.dir}`, `branch:${item.branch}`];
  const during = underKeeps(
    world.main,
    value,
    () => purgeTrash(world.main, -1, world.env),
    (why) => {
      throw new Error(why);
    },
  );
  expect(during).toMatchObject({ purged: [], branches: [] });
  expect(claimsLeft(world)).toEqual([]);
  expect(restoreTrash(world.main, "x")).toMatchObject({ path: item.dir, branch: item.branch });
  comesBack(world, item);
});

test("Given a purge killed while it deleted an entry, and its branch and place in use again, Then a keep of those is recorded, one of the old entry is refused, and the next purge ends that", () => {
  const world = setup();
  const item = swept(world);
  start(world, job(world, item, "purge", midway(`process.kill(process.pid, "SIGKILL");`)));
  const keep = (...values: string[]) =>
    underKeeps(
      world.main,
      values,
      () => "recorded",
      (why) => why,
    );
  const begun = expect.stringContaining("its deletion has begun");
  expect(keep(`worktree:${item.dir}`)).toEqual(begun);
  expect(keep(`branch:${item.branch}`)).toEqual(begun);
  git(world.main, "worktree", "add", "-q", "-b", item.branch, item.dir, item.head);
  expect(keep(`worktree:${item.dir}`)).toBe("recorded");
  expect(keep(`branch:${item.branch}`)).toBe("recorded");
  expect(keep(`worktree:${trash(world)}`)).toEqual(begun);
  expect(purgeTrash(world.main, 14, world.env)).toMatchObject({ purged: [{ name: "x" }] });
  expect(keep(`worktree:${item.dir}`, `branch:${item.branch}`)).toBe("recorded");
  expect(git(item.dir, "status", "--porcelain", "--branch")).toBe("## feature/x");
});

test("Given a stack that prunes its merged branch, When the user keeps the branch while the stack still looks at it, Then it stays, the reason names the decision, and no backup is made", () => {
  const { world, item } = branchOnly();
  readyFor(world, item, "stack");
  const { prelude, hit } = gitHook(
    world,
    "worktree list",
    "before",
    runScript(keepNow(world, "branch:feature/x")),
  );
  const run = start(world, job(world, item, "stack", prelude));
  expect(run.status, run.stderr).toBe(0);
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(run.stdout)).toEqual({
    deleted: [],
    kept: [
      {
        branch: "feature/x",
        reason: expect.stringMatching(/^could not delete it: decision \S+ keeps it$/u),
      },
    ],
  });
  expect(holders(world, item)).toEqual(["refs/heads/feature/x"]);
});

/** A process that runs `underKeeps` for `values`, holds it `hold` ms, and writes what came out to a log; `<log>.waits` says that it waits. */
const keeper = (world: World, name: string, values: string[], hold = 0, prelude = "") => {
  const file = path.join(world.root, `${name}.ts`);
  const log = path.join(world.root, `${name}.log`);
  writeFileSync(
    file,
    `import fs, { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { underKeeps } from ${JSON.stringify(SOURCE)};
import { gitSeam } from ${JSON.stringify(GIT_RUN)};
${prelude}
const pause = Atomics.wait;
Atomics.wait = (...args) => {
  writeFileSync(${JSON.stringify(`${log}.waits`)}, "");
  return pause(...args);
};
const out = underKeeps(
  ${JSON.stringify(world.main)},
  ${JSON.stringify(values)},
  () => {
    writeFileSync(${JSON.stringify(`${log}.held`)}, "");
    Bun.sleepSync(${hold});
    return "recorded";
  },
  (why, busy) => (busy ? "busy: " : "late: ") + why,
);
writeFileSync(${JSON.stringify(log)}, out);
`,
  );
  return { file, log };
};

for (const [hold, outcome] of [
  [700, /^recorded$/u],
  [30_000, /^busy: .*is working on it \(pid \d+\); try again$/u],
] as const)
  for (const kind of ["worktree", "branch"] as const)
    test(`Given another process that holds the same ${kind} for ${hold} ms and deletes nothing, When a keep comes, Then it is ${hold < 1000 ? "recorded after a short wait" : "refused as busy, not as too late"}`, async () => {
      const world = setup();
      const item = swept(world);
      const value = kind === "branch" ? `branch:${item.branch}` : `worktree:${item.dir}`;
      const first = keeper(world, "first", [value], hold);
      const child = Bun.spawn([process.execPath, first.file], { cwd: world.root, env: world.env });
      try {
        while (!existsSync(`${first.log}.held`)) await Bun.sleep(10);
        const second = keeper(world, "second", [value]);
        spawnSync(process.execPath, [second.file], { env: world.env, timeout: 60_000 });
        expect(readFileSync(second.log, "utf8")).toMatch(outcome);
      } finally {
        child.kill();
        await child.exited;
      }
    });

test("Given two names of one keep that share a claim, Then it is recorded", () => {
  const world = setup();
  const late = (why: string) => why;
  const keep = (...values: string[]) => underKeeps(world.main, values, () => "recorded", late);
  expect(keep("branch:Foo", "branch:foo", "branch:foo")).toBe("recorded");
  expect(claimsLeft(world)).toEqual([]);
});

test("Given somebody who writes in an entry's git dir while git deletes it, When a purge runs, Then the entry is gone with that directory", () => {
  const world = setup();
  const item = swept(world);
  const admin = path.join(world.main, ".git", "worktrees", "x");
  // What git leaves then: the tree and its files gone, the directory not empty, exit 255.
  const { prelude, hit } = gitHook(
    world,
    "worktree remove",
    "after",
    `fs.mkdirSync(${JSON.stringify(admin)}, { recursive: true }); fs.writeFileSync(${JSON.stringify(path.join(admin, "workit-draft-1"))}, ""); return { ...res, status: 255 };`,
  );
  const run = start(world, job(world, item, "purge", prelude));
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(run.stdout)).toMatchObject({ purged: [{ name: "x" }], kept: [] });
  expect(existsSync(admin)).toBe(false);
  expect(git(world.main, "worktree", "list")).not.toContain("trash");
});

test("Given an entry that somebody removed and whose name a new worktree took, When its purge goes on, Then the new worktree and its staged work stay", () => {
  const world = setup();
  const item = swept(world);
  const fresh = path.join(world.root, "fresh", "x");
  const { prelude, hit } = gitHook(
    world,
    "worktree remove",
    "before",
    `spawnSync("git", ["-C", ${JSON.stringify(world.main)}, "worktree", "remove", "--force", "--force", ${JSON.stringify(trash(world))}], { timeout: 60_000 });
      spawnSync("git", ["-C", ${JSON.stringify(world.main)}, "worktree", "add", "-q", "--detach", ${JSON.stringify(fresh)}], { timeout: 60_000 });
      fs.writeFileSync(${JSON.stringify(path.join(fresh, "new.txt"))}, "new\\n");
      spawnSync("git", ["-C", ${JSON.stringify(fresh)}, "add", "new.txt"], { timeout: 60_000 });`,
  );
  const run = start(world, job(world, item, "purge", prelude));
  expect(existsSync(hit)).toBe(true);
  expect(run.status, run.stderr).toBe(0);
  expect(git(fresh, "status", "--porcelain")).toBe("A  new.txt");
  expect(path.resolve(gitDir(fresh))).toBe(path.resolve(world.main, ".git", "worktrees", "x"));
});

test("Given a purge whose git has deleted the claim and the record and not yet the rest, When a keep comes, Then it is too late", () => {
  const world = setup();
  const item = swept(world);
  const admin = path.join(world.main, ".git", "worktrees", "x");
  const { file, log } = keeper(world, "comes", [`worktree:${item.dir}`]);
  const { prelude, hit } = gitHook(
    world,
    "worktree remove",
    "before",
    `fs.rmSync(${JSON.stringify(path.join(admin, "workit-claim"))}, { force: true });
      fs.rmSync(${JSON.stringify(path.join(admin, "workit-trashed.json"))}, { force: true });
      const bg = spawn(process.execPath, [${JSON.stringify(file)}], { cwd: os.tmpdir(), env: { ...process.env, PATH: process.env.PATH ?? "" }, detached: true, stdio: "ignore" });
      bg.unref();
      for (let n = 0; n < 1500 && !fs.existsSync(${JSON.stringify(`${log}.waits`)}) && !fs.existsSync(${JSON.stringify(log)}); n++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`,
  );
  start(world, job(world, item, "purge", prelude));
  expect(existsSync(hit)).toBe(true);
  for (let nth = 0; nth < 500 && !existsSync(log); nth++) Bun.sleepSync(20);
  expect(readFileSync(log, "utf8")).toMatch(/^late: .*its deletion has begun/u);
});

test("Given a keep that waits, When the tree goes and git has begun to delete its git dir, Then it is too late", async () => {
  const world = setup();
  const item = swept(world);
  const admin = path.join(world.main, ".git", "worktrees", "x");
  const value = `worktree:${item.dir}`;
  const first = keeper(world, "first", [value], 60_000);
  const holds = Bun.spawn([process.execPath, first.file], { cwd: world.root, env: world.env });
  const second = keeper(world, "second", [value]);
  try {
    while (!existsSync(`${first.log}.held`)) await Bun.sleep(10);
    const waits = Bun.spawn([process.execPath, second.file], { cwd: world.root, env: world.env });
    while (!existsSync(`${second.log}.waits`)) await Bun.sleep(5);
    rmSync(trash(world), { recursive: true, force: true });
    rmSync(path.join(admin, "gitdir"));
    rmSync(path.join(admin, "workit-claim"));
    await waits.exited;
    expect(readFileSync(second.log, "utf8")).toMatch(/^late: .*its deletion has begun/u);
  } finally {
    holds.kill();
    await holds.exited;
  }
});

// OS barrier: Windows NTFS ignores POSIX chmod(0o555) directory write bits, and root bypasses them.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given a claim that somebody holds, When a keep looks at it, Then it writes nothing beside it",
  async () => {
    const world = setup();
    const item = swept(world);
    const admin = path.join(world.main, ".git", "worktrees", "x");
    const value = `worktree:${item.dir}`;
    const first = keeper(world, "first", [value], 30_000);
    const child = Bun.spawn([process.execPath, first.file], { cwd: world.root, env: world.env });
    try {
      while (!existsSync(`${first.log}.held`)) await Bun.sleep(10);
      // A draft would fail here, with another text than that of a claim that is taken.
      chmodSync(admin, 0o555);
      const second = keeper(world, "second", [value]);
      spawnSync(process.execPath, [second.file], { env: world.env, timeout: 60_000 });
      expect(readFileSync(second.log, "utf8")).toMatch(/^busy: .*is working on it/u);
    } finally {
      chmodSync(admin, 0o755);
      child.kill();
      await child.exited;
    }
  },
);

test("Given a purge that still checks an entry, When a keep waits for it and the purge deletes the entry meanwhile, Then the keep came too late", async () => {
  const world = setup();
  const item = swept(world);
  const { file, log } = keeper(world, "waits", [`worktree:${item.dir}`]);
  const { prelude, hit } = gitHook(
    world,
    "status --porcelain",
    "before",
    `const bg = spawn(process.execPath, [${JSON.stringify(file)}], { cwd: os.tmpdir(), env: { ...process.env, PATH: process.env.PATH ?? "" }, detached: true, stdio: "ignore" });
      bg.unref();
      for (let n = 0; n < 1500 && !fs.existsSync(${JSON.stringify(`${log}.waits`)}); n++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`,
  );
  const run = start(world, job(world, item, "purge", prelude));
  expect(existsSync(hit)).toBe(true);
  expect(JSON.parse(run.stdout)).toMatchObject({ purged: [{ name: "x" }] });
  for (let nth = 0; nth < 500 && !existsSync(log); nth++) await Bun.sleep(20);
  expect(readFileSync(log, "utf8")).toBe(
    `late: ${trash(world)}: its deletion has begun; its commit is ${item.head} (git branch <name> ${item.head})`,
  );
});

test("Given a sweep that moves a worktree to the trash while a keep looks it up, Then the keep is recorded and the worktree restores", () => {
  const world = setup();
  const item = slice(world, "x");
  git(world.main, "fetch", "-q", "origin");
  // The keep has listed the worktrees and not read their git dirs yet.
  const { prelude, hit } = gitHook(
    world,
    "rev-parse --git-common-dir",
    "before",
    runScript(job(world, item, "sweep")),
  );
  const { file, log } = keeper(world, "keep", [`worktree:${item.dir}`], 0, prelude);
  start(world, file);
  expect(existsSync(hit)).toBe(true);
  expect(existsSync(trash(world))).toBe(true);
  expect(readFileSync(log, "utf8")).toBe("recorded");
  comesBack(world, item);
});
