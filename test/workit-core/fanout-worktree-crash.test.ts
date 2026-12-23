// `workit fanout worktree create` and `release` killed part way, failing part
// way, or run twice at once. Real git repositories and real CLI processes that
// are really killed: a create stopped at any step is finished by the next
// create or release, and a release that stopped goes on where it was. What
// Workit did not make is never touched. The package manager is a fake `bun`.
import "@/test/shared/state-isolation";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { readLedger } from "@/packages/workit-core/src/ledger";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";

const MAIN = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
const posix = process.platform !== "win32";
const root = process.getuid?.() === 0;
const SLOW = 120_000;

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
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
    timeout: 30_000,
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
    ["core.hooksPath", hooks],
  ])
    git(cwd, "config", key, value);
  writeFileSync(path.join(cwd, ".gitignore"), "node_modules/\n");
  writeFileSync(path.join(cwd, "bun.lock"), '{ "lockfileVersion": 1, "packages": {} }\n');
  mkdirSync(path.join(cwd, "d"));
  writeFileSync(path.join(cwd, "d", "file.txt"), "tracked\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "chore: base");
  const plan = path.join(base, "plan.json");
  writeFileSync(
    plan,
    JSON.stringify({
      name: "wave",
      trunk: "main",
      slices: [
        {
          id: "a",
          branch: "feature/a",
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
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    WORKIT_SESSION_ID: "lead-1",
  };
  const made: World = { cwd, wt: path.join(base, "trees", "a"), bin, hooks, marks, env };
  const planned = await run(made, ["fanout", "plan", plan, "--json"]);
  expect(planned.code, planned.text).toBe(0);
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

/**
 * The CLI in a process of its own (a group leader, as a host's shell starts
 * it). With `dieAt`, it is killed with SIGKILL just before its nth change to
 * the filesystem (the lock files of `stacks/` left out).
 */
const cli = (at: World, argv: string[], dieAt = 0): ChildProcess => {
  const file = path.join(at.marks, "cli.ts");
  writeFileSync(
    file,
    `import fs from "node:fs";
import { main } from ${JSON.stringify(MAIN)};
let left = Number(process.argv[2]);
if (left > 0)
  for (const name of ["renameSync", "rmSync", "rmdirSync", "unlinkSync", "mkdirSync", "writeFileSync", "appendFileSync", "writeSync"]) {
    const real = fs[name];
    fs[name] = (...args) => {
      if (!String(args[0]).includes("/stacks") && --left === 0) process.kill(process.pid, "SIGKILL");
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

const appears = async (file: string): Promise<void> => {
  while (!existsSync(file)) await Bun.sleep(20);
};

const rows = (at: World, type: string) => {
  const ledger = readLedger(at.cwd);
  if (!ledger.ok) throw new Error(ledger.error);
  return ledger.value.rows.filter((row) => row.type === type);
};

/** The slice's worktree is whole: on its branch, clean, installed, and no longer locked. */
const expectMade = (at: World) => {
  expect(git(at.wt, "branch", "--show-current")).toBe("feature/a");
  expect(git(at.wt, "status", "--porcelain")).toBe("");
  expect(readdirSync(path.join(at.wt, "node_modules", "leftpad"))).toEqual(["package.json"]);
  expect(git(at.cwd, "worktree", "list", "--porcelain")).not.toContain("locked");
  expect(rows(at, "fanout.worktree.created").at(-1)).toMatchObject({
    slice: "a",
    mode: "new",
    baseSha: git(at.cwd, "rev-parse", "main"),
    adminToken: expect.stringMatching(/^[0-9a-f]{32}$/),
  });
};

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
  const hung = HANGS[step](at);
  const child = cli(at, ["fanout", "worktree", "create", "a"]);
  const gone = new Promise((resolve) => child.once("exit", resolve));
  await appears(hung);
  if (whole) killGroup(child);
  else child.kill("SIGKILL");
  // Not `close`: the children that live on hold the pipes open.
  await gone;
  rmSync(path.join(at.marks, "hang"), { force: true });
  rmSync(path.join(at.marks, "hang-install"), { force: true });
  return at;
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

test.skipIf(!posix)(
  "Given a killed create in whose worktree someone then wrote a file, When create or release runs, Then the file is kept",
  async () => {
    const at = await killedIn("the branch is made", true);
    writeFileSync(path.join(at.wt, "notes.txt"), "mine\n");
    const refused = await release(at);
    expect(refused.code).toBe(3);
    expect(refused.json().error).toContain("has 1 uncommitted change (?? notes.txt)");
    const again = await create(at);
    expect(again.code, again.text).toBe(0);
    expect(readFileSync(path.join(at.wt, "notes.txt"), "utf8")).toBe("mine\n");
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
    const first = ended(cli(at, ["fanout", "worktree", "create", "a"]));
    await appears(installing);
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

const ok = async (result: ReturnType<typeof run>, step = 0) => {
  const { code, text } = await result;
  expect(code, `step ${step}: ${text}`).toBe(0);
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
