// `workit fanout worktree create` and `release` killed part way, failing part
// way, or run twice at once. Real git repositories and real CLI processes that
// are really killed: a create stopped at any step is finished by the next
// create or release, and a release that stopped goes on where it was. What
// Workit did not make is never touched. The package manager is a fake `bun`.
import "@/test/shared/state-isolation";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { removeDir } from "../shared/helpers/remove-dir";
import { spawnHeavyTimeout, windowsScaled } from "../shared/timeouts";

const MAIN = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
const posix = process.platform !== "win32";
const root = process.getuid?.() === 0;
const SLOW = spawnHeavyTimeout();
setDefaultTimeout(SLOW);

let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-worktree-crash-config-");
});
afterAll(() => configHome.restore());

const dirs: string[] = [];
const children: ChildProcess[] = [];
/** Where each hanging install writes its pid. */
const installs: string[] = [];
const previousState = process.env.WORKIT_STATE_DIR;
beforeEach(() => {
  process.env.WORKIT_STATE_DIR = tempDir("wk-crash-state-");
});
afterEach(() => {
  for (const child of children.splice(0)) killGroup(child);
  // The fake package manager leads a group of its own, so it outlives those.
  for (const file of installs.splice(0))
    if (existsSync(file))
      try {
        process.kill(Number(readFileSync(file, "utf8")), "SIGKILL");
      } catch {
        // It ended.
      }
  process.env.WORKIT_STATE_DIR = previousState;
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const tempDir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

const git = (cwd: string, ...args: string[]): string => {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: windowsScaled(30_000),
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const script = (file: string, body: string): void => {
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
};

type World = {
  cwd: string;
  /** Where slice a's worktree goes. */
  wt: string;
  bin: string;
  hooks: string;
  /** Files the fake programs write, and read to know whether to hang. */
  marks: string;
  /** Plan the slice (again) on this branch. */
  plan: (branch: string) => Promise<void>;
  env: NodeJS.ProcessEnv;
};

/**
 * A repo with a bun.lock, a directory `d` and a one-slice plan. The fake `bun`
 * installs leftpad, or (while `<marks>/hang-install` exists) writes half of it,
 * says so in `<marks>/installing` and hangs.
 */
const world = async (): Promise<World> => {
  const base = tempDir("wk-worktree-crash-");
  const [cwd, bin, hooks, marks] = ["app", "bin", "hooks", "marks"].map((name) => {
    const dir = path.join(base, name);
    mkdirSync(dir);
    return dir;
  });
  script(
    path.join(bin, "bun"),
    `mkdir -p node_modules/leftpad
if [ -e "${marks}/hang-install" ]; then
  echo half > node_modules/leftpad/half; echo $$ > "${marks}/installing"; exec sleep 60
fi
echo '{"name":"leftpad","version":"1.0.0"}' > node_modules/leftpad/package.json`,
  );
  git(cwd, "init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
    // Windows would check the files out with CRLF.
    ["core.autocrlf", "false"],
    ["core.hooksPath", hooks],
  ])
    git(cwd, "config", key, value);
  writeFileSync(path.join(cwd, ".gitignore"), "node_modules/\n");
  writeFileSync(path.join(cwd, "bun.lock"), '{ "lockfileVersion": 1, "packages": {} }\n');
  mkdirSync(path.join(cwd, "d"));
  writeFileSync(path.join(cwd, "d", "file.txt"), "tracked\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "chore: base");
  const file = path.join(base, "plan.json");
  const plan = async (branch: string) => {
    writeFileSync(
      file,
      JSON.stringify({
        name: "wave",
        trunk: "main",
        slices: [
          {
            id: "a",
            branch,
            worktree: path.join(base, "trees", "a"),
            tier: "standard",
            reason: "parallel",
            scope: ["a.ts"],
            goal: "ship a",
            acceptance: ["Given the app, When a runs, Then it works"],
            verify: ["workit check test"],
            forbidden: ["no edits outside SCOPE"],
          },
        ],
      }),
    );
    const planned = await run(made, ["fanout", "plan", file, "--json"]);
    expect(planned.code, planned.text).toBe(0);
  };
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    WORKIT_SESSION_ID: "lead-1",
  };
  const made: World = { cwd, wt: path.join(base, "trees", "a"), bin, hooks, marks, plan, env };
  await plan("feature/a");
  return made;
};

const run = async (at: World, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd: at.cwd,
    env: at.env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, text: stderr + stdout, json: () => JSON.parse(stdout) };
};
const create = (at: World) => run(at, ["fanout", "worktree", "create", "a", "--json"]);
const release = (at: World, ...more: string[]) =>
  run(at, ["fanout", "worktree", "release", "a", ...more, "--json"]);

const ok = async (result: ReturnType<typeof run>, step = 0) => {
  const { code, text } = await result;
  expect(code, `step ${step}: ${text}`).toBe(0);
};

/**
 * The CLI in a process of its own (a group leader, as a host's shell starts
 * it). With `dieAt`, it is killed with SIGKILL just before its nth change to
 * the filesystem (the lock files of `stacks/` left out) on a path that holds `part`.
 */
const cli = (at: World, argv: string[], dieAt = 0, part = ""): ChildProcess => {
  const file = path.join(at.marks, "cli.ts");
  writeFileSync(
    file,
    `import fs from "node:fs";
import { main } from ${JSON.stringify(MAIN)};
let left = Number(process.argv[2]);
if (left > 0)
  for (const name of ["renameSync", "linkSync", "rmSync", "rmdirSync", "unlinkSync", "mkdirSync", "writeFileSync", "appendFileSync", "writeSync"]) {
    const real = fs[name];
    fs[name] = (...args) => {
      const paths = args.slice(0, 2).join(" ");
      if (!paths.includes("/stacks") && paths.includes(${JSON.stringify(part)}) && --left === 0) process.kill(process.pid, "SIGKILL");
      return real(...args);
    };
  }
process.exitCode = await main(process.argv.slice(3), {
  cwd: ${JSON.stringify(at.cwd)},
  env: process.env,
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
});
`,
  );
  const child = spawn(process.execPath, [file, String(dieAt), ...argv], {
    cwd: path.resolve(import.meta.dir, "../.."),
    env: at.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  children.push(child);
  return child;
};

const ended = async (child: ChildProcess) => {
  let text = "";
  child.stdout?.on("data", (chunk) => void (text += chunk));
  child.stderr?.on("data", (chunk) => void (text += chunk));
  const [code, signal] = await new Promise<[number | null, string | null]>((resolve) =>
    child.on("close", (...how) => resolve(how)),
  );
  return { code, signal, text };
};

function killGroup(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // It ended.
  }
}

const appears = async (file: string, child: ChildProcess): Promise<void> => {
  while (!existsSync(file)) {
    if (child.exitCode !== null) throw new Error(`exited ${child.exitCode} before ${file}`);
    await Bun.sleep(20);
  }
};

const rows = (at: World, type: string) => {
  const ledger = readLedger(at.cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

/** The slice's worktree is whole: on its branch, clean, installed, and no longer locked. */
const expectMade = (at: World, mode = "new") => {
  expect(git(at.wt, "branch", "--show-current")).toBe("feature/a");
  expect(git(at.wt, "status", "--porcelain")).toBe("");
  expect(readdirSync(path.join(at.wt, "node_modules", "leftpad"))).toEqual(["package.json"]);
  expect(git(at.cwd, "worktree", "list", "--porcelain")).not.toContain("locked");
  expect(rows(at, "fanout.worktree.created").at(-1)).toMatchObject({
    slice: "a",
    mode,
    head: git(at.cwd, "rev-parse", "main"),
    ...(mode === "new" ? { baseSha: git(at.cwd, "rev-parse", "main") } : {}),
    adminToken: expect.stringMatching(/^[0-9a-f]{32}$/),
  });
};

/** A create that starts over finds the branch the killed one had made. */
const startedOver = (step: string): string =>
  step === "git writes the files" || step === "the worktree is added, its branch not made"
    ? "new"
    : "resume";

/** Nothing of the slice's worktree is left, and the branch is kept. */
const expectReleased = (at: World) => {
  const parent = path.dirname(at.wt);
  expect(existsSync(parent) ? readdirSync(parent) : []).toEqual([]);
  expect(git(at.cwd, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
  expect(existsSync(path.join(process.env.WORKIT_STATE_DIR!, "scratch", "app", "a"))).toBe(false);
};

/** Each step a create can be killed in, made to hang there; the file it writes once it does. */
const HANGS: Record<string, (at: World) => string> = {
  "git writes the files": (at) => {
    // A smudge filter: git has no index yet, and half of the files.
    script(
      path.join(at.bin, "slow"),
      `if [ -e "${at.marks}/hang" ]; then echo > "${at.marks}/hung"; exec sleep 60; fi; exec cat`,
    );
    writeFileSync(path.join(at.cwd, ".gitattributes"), "zz.txt filter=slow\n");
    writeFileSync(path.join(at.cwd, "zz.txt"), "last\n");
    git(at.cwd, "config", "filter.slow.smudge", path.join(at.bin, "slow"));
    git(at.cwd, "config", "filter.slow.clean", "cat");
    git(at.cwd, "config", "filter.slow.required", "true");
    git(at.cwd, "add", "-A");
    git(at.cwd, "commit", "-qm", "chore: filter");
    writeFileSync(path.join(at.marks, "hang"), "");
    return path.join(at.marks, "hung");
  },
  "the worktree is added, its branch not made": (at) => {
    script(
      path.join(at.hooks, "post-checkout"),
      `if [ -e "${at.marks}/hang" ]; then echo > "${at.marks}/hung"; exec sleep 60; fi`,
    );
    writeFileSync(path.join(at.marks, "hang"), "");
    return path.join(at.marks, "hung");
  },
  "the branch is made": (at) => {
    script(
      path.join(at.hooks, "post-checkout"),
      `[ "$(git branch --show-current)" = feature/a ] || exit 0
if [ -e "${at.marks}/hang" ]; then echo > "${at.marks}/hung"; exec sleep 60; fi`,
    );
    writeFileSync(path.join(at.marks, "hang"), "");
    return path.join(at.marks, "hung");
  },
  "the dependencies install": (at) => {
    writeFileSync(path.join(at.marks, "hang-install"), "");
    installs.push(path.join(at.marks, "installing"));
    return path.join(at.marks, "installing");
  },
};

/** Kill a create while it hangs in `step`; only the CLI (its children live on), or all of it. */
const killedIn = async (step: string, whole: boolean): Promise<World> => {
  const at = await world();
  await killedCreate(at, step, whole);
  return at;
};

const killedCreate = async (at: World, step: string, whole: boolean): Promise<void> => {
  const hung = HANGS[step](at);
  const child = cli(at, ["fanout", "worktree", "create", "a"]);
  const gone = new Promise((resolve) => child.once("exit", resolve));
  await appears(hung, child);
  if (whole) killGroup(child);
  else child.kill("SIGKILL");
  // Not `close`: the children that live on hold the pipes open.
  await gone;
  rmSync(path.join(at.marks, "hang"), { force: true });
  rmSync(path.join(at.marks, "hang-install"), { force: true });
};

for (const step of Object.keys(HANGS))
  for (const whole of [true, false]) {
    const how = whole ? "with its children" : "alone";
    test.skipIf(!posix)(
      `Given a create killed ${how} while ${step}, When create runs again, Then it finishes the worktree`,
      async () => {
        const at = await killedIn(step, whole);
        const again = await create(at);
        expect(again.code, again.text).toBe(0);
        expect(again.json().data).toMatchObject({ created: true, mode: "new", path: at.wt });
        expectMade(at);
        const released = await release(at);
        expect(released.code, released.text).toBe(0);
        expectReleased(at);
      },
      SLOW,
    );
    test.skipIf(!posix)(
      `Given a create killed ${how} while ${step}, When release runs, Then the worktree goes without --force`,
      async () => {
        const at = await killedIn(step, whole);
        const released = await release(at);
        expect(released.code, released.text).toBe(0);
        expect(released.json().data).toMatchObject({ removed: true });
        expectReleased(at);
      },
      SLOW,
    );
  }

test.skipIf(!posix)(
  "Given a killed create whose install lives on, When create runs again, Then that install is stopped before the new one",
  async () => {
    const at = await killedIn("the dependencies install", true);
    // The package manager leads a group of its own: the kill above missed it.
    const pid = Number(readFileSync(path.join(at.marks, "installing"), "utf8"));
    const again = await create(at);
    expect(again.code, again.text).toBe(0);
    if (process.platform === "linux") expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    else process.kill(pid, "SIGKILL");
  },
  SLOW,
);

for (const step of Object.keys(HANGS))
  test.skipIf(!posix)(
    `Given a create killed while ${step}, in whose worktree someone then wrote a file, When create or release runs, Then both refuse and keep it, and release --force drops it`,
    async () => {
      const at = await killedIn(step, true);
      writeFileSync(path.join(at.wt, "notes.txt"), "mine\n");
      for (const refused of [await create(at), await release(at), await create(at)]) {
        expect(refused.code, refused.text).toBe(3);
        expect(refused.json().error).toContain("has 1 uncommitted change (?? notes.txt)");
        expect(readFileSync(path.join(at.wt, "notes.txt"), "utf8")).toBe("mine\n");
      }
      await ok(release(at, "--force"));
      expectReleased(at);
    },
    SLOW,
  );

/** What someone else puts at the slice's path once they deleted Workit's tree. */
const THEIRS: Record<string, (at: World) => void> = {
  "a clone": (at) => {
    git(at.cwd, "clone", "-q", at.cwd, at.wt);
    writeFileSync(path.join(at.wt, "mine.txt"), "mine\n");
    git(at.wt, "add", "-A");
    git(at.wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "mine");
  },
  "a plain directory": (at) => {
    mkdirSync(at.wt);
    writeFileSync(path.join(at.wt, "mine.txt"), "mine\n");
  },
};
for (const step of ["git writes the files", "the dependencies install"])
  for (const [what, put] of Object.entries(THEIRS))
    test.skipIf(!posix)(
      `Given ${what} at the path of a create killed while ${step}, When create or release runs, even with --force, Then it is kept, and once it is moved away the slice can be made`,
      async () => {
        const at = await killedIn(step, true);
        rmSync(at.wt, { recursive: true });
        put(at);
        const before = readdirSync(at.wt);
        for (const refused of [await create(at), await release(at), await release(at, "--force")]) {
          expect(refused.code, refused.text).toBe(3);
          expect(refused.json().error).toContain(at.wt);
          expect(readdirSync(at.wt)).toEqual(before);
          expect(readFileSync(path.join(at.wt, "mine.txt"), "utf8")).toBe("mine\n");
        }
        renameSync(at.wt, path.join(at.marks, "theirs"));
        await ok(create(at));
        expectMade(at, startedOver(step));
      },
      SLOW,
    );

for (const step of Object.keys(HANGS))
  test.skipIf(!posix)(
    `Given a create killed while ${step}, whose tree someone deleted, When create runs, Then it is made again; When release runs, Then it is closed`,
    async () => {
      const at = await killedIn(step, true);
      rmSync(at.wt, { recursive: true });
      await ok(create(at));
      expectMade(at, startedOver(step));
      await ok(release(at));
      const other = await killedIn(step, true);
      rmSync(other.wt, { recursive: true });
      await ok(release(other));
      expectReleased(other);
      await ok(create(other));
    },
    SLOW,
  );

test.skipIf(!posix)(
  "Given a killed create whose tree someone moved with staged work, When create or release runs, Then git's side of that tree is kept",
  async () => {
    const at = await killedIn("the dependencies install", true);
    const moved = path.join(at.marks, "moved");
    renameSync(at.wt, moved);
    writeFileSync(path.join(moved, "staged.txt"), "mine\n");
    git(moved, "add", "staged.txt");
    for (const refused of [await create(at), await release(at, "--force")]) {
      expect(refused.code, refused.text).toBe(3);
      expect(refused.text).toContain("git worktree repair");
      expect(git(moved, "status", "--porcelain")).toBe("A  staged.txt");
    }
  },
  SLOW,
);

for (const step of ["the worktree is added, its branch not made", "the branch is made"])
  test.skipIf(!posix)(
    `Given a commit made after a create was killed while ${step}, When create or release runs, Then the commit is never orphaned and the refusal names the way out`,
    async () => {
      const at = await killedIn(step, true);
      writeFileSync(path.join(at.wt, "work.txt"), "mine\n");
      git(at.wt, "add", "-A");
      git(at.wt, "commit", "-qm", "feat: work");
      const sha = git(at.wt, "rev-parse", "HEAD");
      const refused = await create(at);
      expect(refused.code, refused.text).toBe(3);
      expect(git(at.wt, "rev-parse", "HEAD")).toBe(sha);
      if (step === "the worktree is added, its branch not made") {
        const kept = await release(at, "--force");
        expect(kept.code, kept.text).toBe(3);
        expect(kept.json().unblock).toContain(`git -C ${at.wt} branch `);
        git(at.wt, "branch", "rescue");
      }
      await ok(release(at));
      expect(git(at.cwd, "for-each-ref", "--contains", sha, "refs/heads")).not.toBe("");
    },
    SLOW,
  );

for (const step of Object.keys(HANGS))
  test.skipIf(!posix)(
    `Given a create killed while ${step}, When the slice is planned on another branch, Then create makes it there`,
    async () => {
      const at = await killedIn(step, true);
      await at.plan("feature/b");
      await ok(create(at));
      expect(git(at.wt, "branch", "--show-current")).toBe("feature/b");
      expect(git(at.wt, "status", "--porcelain")).toBe("");
      await ok(release(at));
      expectReleased(at);
    },
    SLOW,
  );

test.skipIf(!posix)(
  "Given a killed create in a repository that tracks a node_modules, When create runs again, Then the tracked files stay and the tree is clean",
  async () => {
    const at = await world();
    mkdirSync(path.join(at.cwd, "test", "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(at.cwd, "test", "node_modules", "x", "i.js"), "fixture\n");
    git(at.cwd, "add", "-f", "test");
    git(at.cwd, "commit", "-qm", "chore: fixture");
    await killedCreate(at, "the dependencies install", true);
    await ok(create(at));
    expectMade(at);
    expect(existsSync(path.join(at.wt, "test", "node_modules", "x", "i.js"))).toBe(true);
  },
  SLOW,
);

/** Kill a release just before its first change whose path or target holds `part`. */
const killedRelease = async (at: World, part: string) => {
  const end = await ended(cli(at, ["fanout", "worktree", "release", "a"], 1, part));
  expect(end.signal, end.text).toBe("SIGKILL");
};

test.skipIf(process.platform !== "linux")(
  "Given a tracked file whose name is not UTF-8, When released, Then one run removes the tree",
  async () => {
    const at = await world();
    writeFileSync(Buffer.concat([Buffer.from(`${at.cwd}/`), Buffer.from([0xff])]), "tracked\n");
    git(at.cwd, "add", "-A");
    git(at.cwd, "commit", "-qm", "chore: bytes");
    await ok(create(at));
    await ok(release(at));
    expectReleased(at);
  },
  SLOW,
);

test(
  "Given a file written while node_modules is deleted, When released, Then the release stops and keeps it, the next one names it, and --force removes it",
  async () => {
    const at = await world();
    await ok(create(at));
    // Windows cannot run the fake `bun`, so the test makes what an install leaves.
    mkdirSync(path.join(at.wt, "node_modules", "dep"), { recursive: true });
    writeFileSync(path.join(at.wt, "node_modules", "dep", "index.js"), "1;\n");
    const notes = path.join(at.wt, "notes.txt");
    const real = fs.rmSync;
    fs.rmSync = (file, options) => {
      // By name: Windows spells the temp dir in two ways.
      if (path.basename(String(file)) === "node_modules") writeFileSync(notes, "mine\n");
      return real(file, options);
    };
    let failed: Awaited<ReturnType<typeof run>>;
    try {
      failed = await release(at);
    } finally {
      fs.rmSync = real;
    }
    expect(failed.code, failed.text).toBe(1);
    expect(failed.json().error).toContain("notes.txt");
    const blocked = await release(at);
    expect(blocked.code, blocked.text).toBe(3);
    expect(blocked.json().error).toContain("has 1 uncommitted change (?? notes.txt)");
    expect(readFileSync(notes, "utf8")).toBe("mine\n");
    expect(readFileSync(path.join(at.wt, "d", "file.txt"), "utf8")).toBe("tracked\n");
    await ok(release(at, "--force"));
    expectReleased(at);
  },
  SLOW,
);

test("Given a create killed after its last record, before the unlock, When released, Then the first release removes it", async () => {
  const at = await world();
  await ok(create(at));
  const token = rows(at, "fanout.worktree.created").at(-1)?.adminToken;
  const admin = git(at.wt, "rev-parse", "--absolute-git-dir");
  writeFileSync(path.join(admin, "locked"), `workit-creating ${String(token)}\n`);
  await ok(release(at));
  expectReleased(at);
});

for (const how of ["killed", "refused"])
  test.skipIf(!posix || root)(
    `Given a release ${how} before it deletes, When the tree is moved and create or release runs, Then git's side of the moved tree is kept`,
    async () => {
      const at = await world();
      await ok(create(at));
      if (how === "killed") await killedRelease(at, `${at.wt}/`);
      else {
        const server = path.join(at.wt, "d");
        chmodSync(server, 0o500);
        chmodSync(at.wt, 0o500);
        expect((await release(at)).code).toBe(1);
        chmodSync(at.wt, 0o700);
        chmodSync(server, 0o700);
      }
      const moved = path.join(at.marks, "moved");
      git(at.cwd, "worktree", "move", "--force", "--force", at.wt, moved);
      git(moved, "checkout", "-q", "--detach");
      git(moved, "commit", "-q", "--allow-empty", "-m", "feat: detached work");
      const sha = git(moved, "rev-parse", "HEAD");
      writeFileSync(path.join(moved, "staged.txt"), "mine\n");
      git(moved, "add", "staged.txt");
      const released = await release(at, "--force");
      expect(released.code, released.text).toBe(0);
      expect(released.json().data.removed).toBe(false);
      await ok(create(at));
      expect(git(moved, "rev-parse", "HEAD")).toBe(sha);
      expect(git(moved, "status", "--porcelain")).toContain("A  staged.txt");
    },
    SLOW,
  );

test.skipIf(!posix)(
  "Given a release killed in the middle of its delete, When someone writes in the tree, Then release and create refuse; When git's admin dir is another worktree's by then, Then that one is kept",
  async () => {
    const at = await world();
    await ok(create(at));
    await killedRelease(at, path.join(at.wt, "d"));
    writeFileSync(path.join(at.wt, "notes.txt"), "mine\n");
    for (const refused of [await create(at), await release(at)]) {
      expect(refused.code, refused.text).toBe(3);
      expect(readFileSync(path.join(at.wt, "notes.txt"), "utf8")).toBe("mine\n");
    }
    rmSync(path.join(at.wt, "notes.txt"));
    // Up to the last record: tree and admin dir are gone.
    await killedRelease(at, "/scratch/");
    const other = path.join(at.marks, "other", "a");
    git(at.cwd, "worktree", "add", "-q", "-b", "user", other, "main");
    writeFileSync(path.join(other, "staged.txt"), "mine\n");
    git(other, "add", "staged.txt");
    // The inode a new directory may get again, whatever this filesystem does.
    await ok(release(at));
    expect(git(other, "status", "--porcelain")).toBe("A  staged.txt");
    expect(rows(at, "fanout.worktree.released").at(-1)).toMatchObject({ outcome: "removed" });
    expect(existsSync(at.wt)).toBe(false);
  },
  SLOW,
);

test.skipIf(!posix)(
  "Given a killed create whose worktree someone replaced with their own, When create or release --force runs, Then theirs is refused and kept",
  async () => {
    const at = await killedIn("the dependencies install", true);
    git(at.cwd, "worktree", "remove", "--force", "--force", at.wt);
    git(at.cwd, "worktree", "add", "-q", "--detach", at.wt, "main");
    writeFileSync(path.join(at.wt, "notes.txt"), "theirs\n");
    const again = await create(at);
    expect(again.code).toBe(3);
    expect(again.json().error).toContain("did not make for slice a");
    const released = await release(at, "--force");
    expect(released.code).toBe(3);
    expect(released.json().error).toContain("was not made by workit fanout worktree create");
    expect(readFileSync(path.join(at.wt, "notes.txt"), "utf8")).toBe("theirs\n");
  },
  SLOW,
);

test.skipIf(!posix)(
  "Given a create still at work, When the same create or a release runs, Then it says so and changes nothing, and the first one finishes",
  async () => {
    const at = await world();
    const installing = HANGS["the dependencies install"](at);
    const child = cli(at, ["fanout", "worktree", "create", "a"]);
    const first = ended(child);
    await appears(installing, child);
    for (const second of [await create(at), await release(at, "--force")]) {
      expect(second.code, second.text).toBe(4);
      expect(second.json().error).toContain("another workit command is at work on slice a");
    }
    expect(existsSync(path.join(at.wt, "node_modules", "leftpad", "half"))).toBe(true);
    // Its install ends; the fallback finds nothing to link, and the create still finishes.
    process.kill(Number(readFileSync(installing, "utf8")), "SIGKILL");
    const done = await first;
    expect(done.code, done.text).toBe(0);
    expect(rows(at, "fanout.worktree.created")).toHaveLength(1);
  },
  SLOW,
);

test.skipIf(!posix || root)(
  "Given a release that cannot delete a directory, When it can and release runs again, Then it goes on and the slice can be made again",
  async () => {
    const at = await world();
    expect((await create(at)).code).toBe(0);
    chmodSync(path.join(at.wt, "d"), 0o500);
    const failed = await release(at);
    expect(failed.code, failed.text).toBe(1);
    expect(rows(at, "fanout.worktree.released")).toEqual([]);
    const parent = path.dirname(at.wt);
    for (const name of readdirSync(parent)) chmodSync(path.join(parent, name, "d"), 0o700);
    expect(readdirSync(parent)).toEqual(["a"]);
    const again = await release(at);
    expect(again.code, again.text).toBe(0);
    expect(again.json().data).toMatchObject({ removed: true });
    expectReleased(at);
    expect(rows(at, "fanout.worktree.released")).toMatchObject([{ outcome: "removed" }]);
    const made = await create(at);
    expect(made.code, made.text).toBe(0);
    expect(existsSync(path.join(at.wt, "d", "file.txt"))).toBe(true);
  },
  SLOW,
);

test.skipIf(!posix || root)(
  "Given a worktree in a directory that cannot be written, When released, Then nothing of it is deleted, and it can be moved and is then left alone",
  async () => {
    const at = await world();
    await ok(create(at));
    const parent = path.dirname(at.wt);
    chmodSync(parent, 0o500);
    const failed = await release(at);
    chmodSync(parent, 0o700);
    expect(failed.code, failed.text).toBe(1);
    expect(git(at.wt, "status", "--porcelain")).toBe("");
    expect(existsSync(path.join(at.wt, "node_modules", "leftpad", "package.json"))).toBe(true);
    const moved = path.join(at.marks, "moved");
    git(at.cwd, "worktree", "move", at.wt, moved);
    writeFileSync(path.join(moved, "staged.txt"), "mine\n");
    git(moved, "add", "staged.txt");
    await ok(release(at));
    expect(git(moved, "status", "--porcelain")).toBe("A  staged.txt");
  },
  SLOW,
);

test("Given a worktree someone locked, When release fails and it is unlocked, Then release runs again and removes it", async () => {
  const at = await world();
  expect((await create(at)).code).toBe(0);
  git(at.cwd, "worktree", "lock", "--reason", "on a stick", at.wt);
  const failed = await release(at);
  expect(failed.code).not.toBe(0);
  expect(failed.text).toContain("git worktree unlock");
  expect(existsSync(path.join(at.wt, "d", "file.txt"))).toBe(true);
  git(at.cwd, "worktree", "unlock", at.wt);
  const again = await release(at);
  expect(again.code, again.text).toBe(0);
  expectReleased(at);
});

test("Given a worktree with a submodule, When released, Then it is kept without --force and goes with it", async () => {
  const at = await world();
  const sha = git(at.cwd, "rev-parse", "HEAD");
  git(at.cwd, "update-index", "--add", "--cacheinfo", `160000,${sha},sub`);
  git(at.cwd, "commit", "-qm", "chore: sub");
  expect((await create(at)).code).toBe(0);
  const kept = await release(at);
  expect(kept.code).toBe(1);
  expect(kept.json().error).toContain("contains submodules");
  expect(existsSync(path.join(at.wt, "d", "file.txt"))).toBe(true);
  const forced = await release(at, "--force");
  expect(forced.code, forced.text).toBe(0);
  expectReleased(at);
});

/** Kill the command before its 1st, 2nd, ... change to the filesystem, until it gets through. */
const killedAtEachStep = async (
  at: World,
  argv: string[],
  before: () => Promise<void>,
  after: (step: number) => Promise<void>,
) => {
  for (let step = 1; ; step += 1) {
    await before();
    const end = await ended(cli(at, argv, step));
    if (end.signal !== "SIGKILL") {
      expect(end.code, end.text).toBe(0);
      return step - 1;
    }
    await after(step);
  }
};

test.skipIf(!posix)(
  "Given a release killed before any of its changes, When release or create runs, Then it finishes",
  async () => {
    const at = await world();
    const steps = await killedAtEachStep(
      at,
      ["fanout", "worktree", "release", "a"],
      () => ok(create(at)),
      async (step) => {
        // Odd steps: release again. Even ones: create straight after, then release.
        if (step % 2 === 0) {
          await ok(create(at), step);
          expect(git(at.wt, "status", "--porcelain")).toBe("");
        }
        await ok(release(at), step);
        expectReleased(at);
      },
    );
    // The record, the move, the admin dir, the tree, the scratch dir and the result.
    expect(steps).toBeGreaterThanOrEqual(6);
  },
  SLOW * 3,
);

test.skipIf(!posix)(
  "Given a create killed before any of its own changes, When create runs again, Then it finishes the worktree",
  async () => {
    const at = await world();
    const steps = await killedAtEachStep(
      at,
      ["fanout", "worktree", "create", "a"],
      async () => {
        if (existsSync(at.wt)) await ok(release(at));
        git(at.cwd, "branch", "-D", "-q", "--", ...branchesOf(at));
      },
      async (step) => {
        await ok(create(at), step);
        expectMade(at);
      },
    );
    expect(steps).toBeGreaterThanOrEqual(4);
  },
  SLOW * 3,
);

const branchesOf = (at: World): string[] => {
  const found = git(at.cwd, "for-each-ref", "--format=%(refname:short)", "refs/heads/feature");
  if (found) return found.split("\n");
  git(at.cwd, "branch", "feature/none");
  return ["feature/none"];
};

test("Given a detached slice whose branch was deleted at its created head, When release or create runs, Then release refuses naming the loose commit and create warns about it", async () => {
  const at = await world();
  // Create feature/a with an unpushed commit before `create` so `create` runs in resume mode
  // and records `row.head === commit`.
  git(at.cwd, "checkout", "-q", "-b", "feature/a");
  writeFileSync(path.join(at.cwd, "work.txt"), "unpushed\n");
  git(at.cwd, "add", "work.txt");
  git(at.cwd, "commit", "-qm", "feat: unpushed slice work");
  const commit = git(at.cwd, "rev-parse", "HEAD");
  git(at.cwd, "checkout", "-q", "main");

  await ok(create(at));
  git(at.wt, "checkout", "-q", "--detach", commit);
  git(at.cwd, "branch", "-D", "feature/a");

  // Releasing must refuse even though HEAD equals the created row's head.
  const released = await release(at);
  expect(released.code, released.text).toBe(3);
  expect(released.json().error).toContain(`commit ${commit.slice(0, 12)}, which is on no branch`);
  expect(existsSync(path.join(at.wt, "work.txt"))).toBe(true);

  // Even an expiring trash backup ref must not mask a loose commit on no branch/tag/remote.
  const trashRef = `refs/workit/trash/${new Date().toISOString().slice(0, 10).replaceAll("-", "")}/feature/a`;
  git(at.cwd, "update-ref", trashRef, commit);
  const stillRefused = await release(at);
  expect(stillRefused.code, stillRefused.text).toBe(3);
  expect(stillRefused.json().error).toContain(
    `commit ${commit.slice(0, 12)}, which is on no branch`,
  );

  // Re-running create on the existing detached worktree also warns about the loose commit.
  const recreated = await create(at);
  expect(recreated.code, recreated.text).toBe(0);
  expect(recreated.json().data.notes.join("\n")).toContain(
    `commit ${commit.slice(0, 12)}, which is on no branch`,
  );

  // Once a branch holds the commit again, release succeeds.
  git(at.wt, "branch", "feature/a", commit);
  await ok(release(at));
  expectReleased(at);
});
