import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { changelogApply } from "@/packages/workit-core/src/core/changelog";
import { withOwnedLock } from "@/packages/workit-core/src/core/owned-lock";
import { runChangelogRoll } from "@/packages/workit-core/src/core/changelog-roll";

// Two `changelog apply` processes on one file. The first is held between its
// read and its write by a `git` stub (the roll asks git after the read).

setDefaultTimeout(60_000);

const CORE = path.resolve(import.meta.dir, "../../packages/workit-core/src/core");

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The stub is a shell script, which Windows does not run as `git`.
test.skipIf(process.platform === "win32")(
  "Given two changelog writers at once, When the first writes after the second read, Then both entries are in",
  async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-changelog-race-")));
    dirs.push(dir);
    const work = path.join(dir, "work");
    const bin = path.join(dir, "bin");
    mkdirSync(work);
    mkdirSync(bin);
    writeFileSync(path.join(work, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n");
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\n[ "$2" = --is-shallow-repository ] || exit 1\n: > "${dir}/read"\nwhile [ ! -e "${dir}/go" ]; do sleep 0.02; done\nexit 1\n`,
    );
    chmodSync(path.join(bin, "git"), 0o755);
    const script = path.join(dir, "apply.ts");
    writeFileSync(
      script,
      `import { changelogApply } from ${JSON.stringify(path.join(CORE, "changelog.ts"))};
import { setDefaultLockTimeout } from ${JSON.stringify(path.join(CORE, "store-lock.ts"))};
setDefaultLockTimeout(20_000);
const [root, entry] = process.argv.slice(2);
const out = changelogApply({ workspace_root: root, entries: { Fixed: [entry] } });
if (out.error) { console.error(out.error); process.exit(1); }
`,
    );
    const apply = (entry: string, env: NodeJS.ProcessEnv): Promise<number | null> => {
      const child = spawn(process.execPath, [script, work, entry], {
        env,
        stdio: ["ignore", "ignore", "inherit"],
      });
      return new Promise((resolve) => child.on("close", resolve));
    };

    const first = apply("first entry", {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    });
    for (const until = Date.now() + 30_000; !existsSync(path.join(dir, "read"));)
      if (Date.now() > until) throw new Error("the first writer never read the changelog");
      else await Bun.sleep(10);
    const second = apply("second entry", process.env);
    // Without a lock the second one ends here, before the first writes.
    await Promise.race([second, Bun.sleep(1_500)]);
    writeFileSync(path.join(dir, "go"), "");

    expect(await Promise.all([first, second])).toEqual([0, 0]);
    const text = readFileSync(path.join(work, "CHANGELOG.md"), "utf8");
    expect(text).toContain("- first entry\n");
    expect(text).toContain("- second entry\n");
    expect(readdirSync(work)).toEqual(["CHANGELOG.md"]);
  },
);

const git = (cwd: string, ...args: string[]): string => {
  const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  if (run.status !== 0) throw new Error(run.stderr);
  return run.stdout;
};

/** A repository whose changelog a `changelog release` holds between its read and its write. */
const heldRelease = async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-changelog-held-")));
  dirs.push(dir);
  const work = path.join(dir, "work");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  writeFileSync(
    path.join(work, "CHANGELOG.md"),
    "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- shipped entry\n",
  );
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "init");
  const script = path.join(dir, "release.ts");
  writeFileSync(
    script,
    `import { existsSync, writeFileSync } from "node:fs";
import { gitExec, runChangelogRoll } from ${JSON.stringify(path.join(CORE, "changelog-roll.ts"))};
const [cwd, dir] = process.argv.slice(2);
const real = gitExec(cwd);
const exec = (cmd: string, args: string[], input?: string) => {
  writeFileSync(dir + "/read", "");
  while (!existsSync(dir + "/go")) Bun.sleepSync(10);
  return real(cmd, args, input);
};
const run = runChangelogRoll({ cwd, tagPrefix: "v", release: { version: "1.0.0", date: "2026-01-01" }, write: true, exec });
process.exit(run.ok && run.written ? 0 : 1);
`,
  );
  const child = spawn(process.execPath, [script, work, dir], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  children.push(child);
  const done = new Promise<number | null>((resolve) => child.on("close", resolve));
  for (const until = Date.now() + 30_000; !existsSync(path.join(dir, "read")); await Bun.sleep(10))
    if (Date.now() > until) throw new Error("the release never read the changelog");
  return { dir, work, child, done, go: () => writeFileSync(path.join(dir, "go"), "") };
};

const applyTo = (root: string) =>
  changelogApply({ workspace_root: root, entries: { Fixed: ["late entry"] } });

test("Given a changelog release between its read and its write, When an entry is applied, Then it is refused as in progress, and both are in after a retry", async () => {
  const held = await heldRelease();
  expect(applyTo(held.work).error).toContain("in progress");
  expect(runChangelogRoll({ cwd: held.work, write: true })).toMatchObject({
    ok: false,
    code: "busy",
  });
  held.go();
  expect(await held.done).toBe(0);
  expect(applyTo(held.work).error).toBeUndefined();
  const text = readFileSync(path.join(held.work, "CHANGELOG.md"), "utf8");
  expect(text.indexOf("- late entry")).toBeLessThan(text.indexOf("## [1.0.0]"));
  expect(text.indexOf("- shipped entry")).toBeGreaterThan(text.indexOf("## [1.0.0]"));
});

test("Given a held changelog, Then git status shows no lock, and another worktree's changelog is free", async () => {
  const held = await heldRelease();
  expect(git(held.work, "status", "--porcelain")).toBe("");
  const other = path.join(held.dir, "other");
  git(held.work, "worktree", "add", "-q", "-b", "other", other);
  expect(applyTo(other).error).toBeUndefined();
});

test("Given a changelog writer that was killed, When the next one starts, Then it takes the lock over at once", async () => {
  const held = await heldRelease();
  held.child.kill("SIGKILL");
  await held.done;
  // In process the wait is 250 ms, far below any age limit.
  expect(applyTo(held.work).error).toBeUndefined();
  expect(readdirSync(path.join(held.work, ".git", "workit", "locks"))).toEqual([]);
});

// The macOS flake of the test above: the one look that removed the killed writer's
// lock took longer than the 250 ms wait, so the lock was free and still "in progress".
test("Given a killed writer's lock and no time left to wait, When the next one starts, Then removing that lock is followed by taking it", async () => {
  const held = await heldRelease();
  held.child.kill("SIGKILL");
  await held.done;
  const locks = path.join(held.work, ".git", "workit", "locks");
  const [name] = readdirSync(locks);
  expect(withOwnedLock(path.join(locks, name), 0, () => "ran")).toBe("ran");
  expect(readdirSync(locks)).toEqual([]);
});

test("Given a live writer's lock and no time left to wait, Then it is not taken", async () => {
  const held = await heldRelease();
  const locks = path.join(held.work, ".git", "workit", "locks");
  const [name] = readdirSync(locks);
  expect(withOwnedLock(path.join(locks, name), 0, () => "ran")).toBeNull();
  held.go();
  expect(await held.done).toBe(0);
});

// Root and Windows ignore the directory mode.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given a git dir a sandbox keeps read-only, When an entry is applied, Then it is still written",
  () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wk-changelog-ro-")));
    dirs.push(dir);
    git(dir, "init", "-q", "-b", "main");
    chmodSync(path.join(dir, ".git"), 0o555);
    try {
      expect(applyTo(dir).error).toBeUndefined();
    } finally {
      chmodSync(path.join(dir, ".git"), 0o755);
    }
    expect(readFileSync(path.join(dir, "CHANGELOG.md"), "utf8")).toContain("- late entry");
  },
);
