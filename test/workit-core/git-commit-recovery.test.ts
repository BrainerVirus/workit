// What a killed `workit git commit` leaves behind: another commit changes none
// of it and says how to get it back, whatever state the folder is in, and
// `gc --unstaged` puts it back only while no commit runs in that worktree.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { commitTurn, hideUnstaged, stillRuns } from "@/packages/workit-core/src/git/hide-unstaged";
import { sweepUnstagedBackups } from "@/packages/workit-core/src/git/unstaged-backups";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { makeRemoteRepo, type RemoteRepo } from "@/test/shared/helpers/git-remote";

setDefaultTimeout(60_000);

const CLI = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
const HIDE_UNSTAGED = pathToFileURL(
  path.resolve(import.meta.dir, "../../packages/workit-core/src/git/hide-unstaged.ts"),
).href;
let configHome: ConfigHome;
beforeAll(() => {
  configHome = useConfigHome("wk-git-recovery-");
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
});
afterAll(() => configHome.restore());

const repos: RemoteRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.cleanup();
});

const BASE = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n";
const STAGED = BASE.replace("a\n", "A\n");
const ORIGINAL = STAGED.replace("j\n", "J\n");

const partly = (hook = "true") => {
  const repo = makeRemoteRepo();
  repos.push(repo);
  repo.git("config", "core.autocrlf", "false");
  repo.write("f.txt", BASE);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "chore: f");
  repo.git("checkout", "-q", "-b", "feature/x");
  const hookFile = path.join(repo.root, "hooks", "pre-commit");
  writeFileSync(hookFile, `#!/bin/sh\nset -e\n${hook}\n`);
  chmodSync(hookFile, 0o755);
  repo.write("f.txt", STAGED);
  repo.git("add", "f.txt");
  repo.write("f.txt", ORIGINAL);
  const store = path.join(realpathSync.native(repo.cwd), ".git", "workit");
  return { ...repo, store, text: () => readFileSync(path.join(repo.cwd, "f.txt"), "utf8") };
};

const deadPid = () => spawnSync(process.execPath, ["-e", ""], { timeout: 30_000 }).pid;

/** f.txt hidden by a commit that then died; its folder. */
const killed = (repo: { cwd: string; store: string }) => {
  const hidden = hideUnstaged(repo.cwd, ["f.txt"]);
  if ("error" in hidden) throw new Error(hidden.error);
  const name = readdirSync(repo.store).find((entry) => entry.startsWith("unstaged-"))!;
  const dir = path.join(repo.store, name.replace(/^unstaged-\d+/u, `unstaged-${deadPid()}`));
  renameSync(path.join(repo.store, name), dir);
  return dir;
};

const cli = (cwd: string, ...argv: string[]) => {
  const child = spawn(process.execPath, [CLI, ...argv], {
    cwd,
    env: { ...process.env, PATH: process.env.PATH, WORKIT_SESSION_ID: "" },
  });
  let said = "";
  child.stdout.on("data", (chunk) => (said += chunk));
  child.stderr.on("data", (chunk) => (said += chunk));
  return new Promise<{ code: number | null; said: string }>((resolve) =>
    child.once("close", (code) => resolve({ code, said })),
  );
};

const until = async (file: string) => {
  const deadline = Date.now() + 30_000;
  while (!existsSync(file) && Date.now() < deadline) await Bun.sleep(20);
  expect(existsSync(file)).toBe(true);
};

test("Given a killed commit's folder and another commit hiding the same file, When a third commit and gc --unstaged --apply run, Then neither writes the file and the third names the folder", async () => {
  // A formatter job that restages: what is on disk at the end is committed.
  const repo = partly(
    "git diff --cached --name-only | grep -qx f.txt || exit 0\ntouch ../runs\nwhile [ ! -e ../go ]; do sleep 0.05; done\ngit add f.txt",
  );
  const dir = killed(repo);
  repo.write("f.txt", STAGED.replace("h\n", "H\n"));
  const live = cli(repo.cwd, "git", "commit", "-m", "feat: b", "--", "f.txt");
  await until(path.join(repo.root, "runs"));

  repo.write("g.txt", "g\n");
  const third = await cli(repo.cwd, "git", "commit", "-m", "feat: c", "--", "g.txt");
  const thirdText = repo.text();
  const swept = sweepUnstagedBackups(repo.cwd, { apply: true });
  const sweptText = repo.text();
  writeFileSync(path.join(repo.root, "go"), "");
  await live;

  expect(third.code, third.said).toBe(0);
  expect(third.said).toContain(dir);
  expect(third.said).toContain("workit gc --unstaged --apply");
  expect(thirdText).toBe(STAGED);
  expect(sweptText).toBe(STAGED);
  expect(swept.backups.map((backup) => backup.action)).toEqual(["kept", "kept"]);
  // Its own hidden change is back (git refuses it: the third commit moved HEAD).
  expect(repo.text()).toBe(STAGED.replace("h\n", "H\n"));
  expect(readFileSync(path.join(dir, "0"), "utf8")).toBe(ORIGINAL);
});

test("Given a commit of whole files that runs in one worktree, When gc --unstaged --apply runs, Then that worktree is left alone and the others are restored", async () => {
  const repo = partly(
    "git diff --cached --name-only | grep -qx g.txt || exit 0\ntouch ../runs\nwhile [ ! -e ../go ]; do sleep 0.05; done",
  );
  const other = path.join(repo.root, "other");
  repo.git("worktree", "add", "-q", "-b", "feature/y", other);
  writeFileSync(path.join(other, "f.txt"), STAGED);
  spawnSync("git", ["add", "f.txt"], { cwd: other, timeout: 20_000 });
  writeFileSync(path.join(other, "f.txt"), ORIGINAL);
  killed(repo);
  killed({
    cwd: other,
    store: path.join(repo.store, "..", "worktrees", "other", "workit"),
  });
  repo.write("g.txt", "g\n");
  const live = cli(repo.cwd, "git", "commit", "-m", "feat: g", "--", "g.txt");
  await until(path.join(repo.root, "runs"));

  sweepUnstagedBackups(repo.cwd, { apply: true });
  const during = repo.text();
  const elsewhere = readFileSync(path.join(other, "f.txt"), "utf8");
  writeFileSync(path.join(repo.root, "go"), "");
  expect((await live).code).toBe(0);

  expect(during).toBe(STAGED);
  expect(elsewhere).toBe(ORIGINAL);
  sweepUnstagedBackups(repo.cwd, { apply: true });
  expect(repo.text()).toBe(ORIGINAL);
});

test("Given a gc --unstaged that is putting files back, When a commit starts, Then it waits until that one is done", async () => {
  const repo = partly();
  mkdirSync(repo.store, { recursive: true });
  // This process is the one that restores.
  const turn = path.join(repo.store, `restoring-${process.pid}-${Date.now()}`);
  writeFileSync(turn, "");
  const waiting = cli(repo.cwd, "git", "commit", "-m", "feat: x", "--", "f.txt");
  expect(await Promise.race([waiting.then(() => "done"), Bun.sleep(3_000)])).toBeUndefined();
  rmSync(turn);
  const result = await waiting;
  expect(result.code, result.said).toBe(0);
  expect(repo.text()).toBe(ORIGINAL);
});

const BROKEN: Record<string, (dir: string) => void> = {
  "only its manifest and committed/ left": (dir) => {
    rmSync(path.join(dir, "0"));
    rmSync(path.join(dir, "staged"), { recursive: true });
    mkdirSync(path.join(dir, "committed"));
  },
  "nothing in it": (dir) => {
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
  },
  "a damaged manifest": (dir) => writeFileSync(path.join(dir, "files.json"), "{"),
  "a manifest of nothing": (dir) =>
    writeFileSync(path.join(dir, "files.json"), '{"version":1,"top":"/","files":[null]}'),
  "a folder where a copy was": (dir) => {
    rmSync(path.join(dir, "0"));
    mkdirSync(path.join(dir, "0"));
  },
};

for (const [name, damage] of Object.entries(BROKEN))
  test(`Given a killed commit's folder with ${name}, Then commits and gc --unstaged work`, async () => {
    const repo = partly();
    const dir = killed(repo);
    repo.write("f.txt", ORIGINAL);
    damage(dir);
    repo.write("g.txt", "g\n");
    const commit = await cli(repo.cwd, "git", "commit", "-m", "feat: g", "--", "g.txt");
    expect(commit.code, commit.said).toBe(0);
    const swept = await cli(repo.cwd, "gc", "--unstaged", "--apply");
    expect(swept.code, swept.said).toBe(0);
    expect(repo.text()).toBe(ORIGINAL);
  });

test("Given a killed commit, When several gc --unstaged --apply run at once, Then none fails and the file is its original", async () => {
  const repo = partly();
  const dir = killed(repo);
  const runs = await Promise.all(
    Array.from({ length: 5 }, () => cli(repo.cwd, "gc", "--unstaged", "--apply")),
  );
  for (const run of runs) expect(run.code, run.said).toBe(0);
  expect(repo.text()).toBe(ORIGINAL);
  expect(existsSync(dir)).toBe(false);
  expect(readdirSync(repo.store).filter((name) => /^(?:restoring|unstaged)-/u.test(name))).toEqual(
    [],
  );
});

test("Given a newer restore is there too, When one takes its turn, Then its marker stays until that one is gone", async () => {
  const store = path.join(partly().store, "turns");
  mkdirSync(store, { recursive: true });
  const newer = `restoring-${process.pid}-${Date.now() + 20_000}`;
  writeFileSync(path.join(store, newer), "");
  const others = () => readdirSync(store).filter((name) => name !== newer);
  const child = spawn(process.execPath, [
    "-e",
    `const { restoreTurn } = await import(${JSON.stringify(HIDE_UNSTAGED)});
     const turn = restoreTurn(${JSON.stringify(store)});
     process.exit("busy" in turn ? 1 : 0);`,
  ]);
  const ended = new Promise<number | null>((resolve) => child.once("close", resolve));
  const deadline = Date.now() + 8_000;
  while (!others().length && Date.now() < deadline) await Bun.sleep(5);
  const [first] = others();
  const seen = new Set<string>();
  for (let look = 0; look < 60; look++) {
    seen.add(others().join());
    await Bun.sleep(5);
  }
  rmSync(path.join(store, newer));

  expect([...seen]).toEqual([first]);
  expect(await ended).toBe(0);
});

// On Windows the looks are slow by themselves, and five in a row pass the ten seconds.
test.skipIf(process.platform === "win32")(
  "Given looks that take long, When five restores want their turn at once, Then each gets it and never two together",
  async () => {
    const store = path.join(partly().store, "turns");
    mkdirSync(store, { recursive: true });
    const run = () => {
      const child = spawn(process.execPath, [
        "-e",
        `const fs = (await import("node:fs")).default;
         const read = fs.readdirSync;
         fs.readdirSync = (...args) => { const found = read(...args); Bun.sleepSync(60); return found; };
         const { restoreTurn } = await import(${JSON.stringify(HIDE_UNSTAGED)});
         const turn = restoreTurn(${JSON.stringify(store)});
         if ("busy" in turn) process.exit(1);
         fs.mkdirSync(${JSON.stringify(path.join(store, "at-work"))});
         Bun.sleepSync(20);
         fs.rmdirSync(${JSON.stringify(path.join(store, "at-work"))});
         turn.leave();`,
      ]);
      return new Promise<number | null>((resolve) => child.once("close", resolve));
    };
    expect(await Promise.all(Array.from({ length: 5 }, run))).toEqual([0, 0, 0, 0, 0]);
  },
);

test("Given an edit made during the hooks that a formatter job stages, When a later job refuses the commit, Then a copy with the edit is kept and named", async () => {
  const repo = partly(
    "sed 's/^A$/A;/; s/^e$/edited/' f.txt > ../f && cat ../f > f.txt && git add f.txt\nexit 1",
  );
  const result = await cli(repo.cwd, "git", "commit", "-m", "feat: x", "--", "f.txt");
  expect(result.code).toBe(1);
  expect(repo.text()).toBe(ORIGINAL);
  const copy = result.said.match(/\S*refused-\S*f\.txt/u)?.[0];
  expect(copy, result.said).toBeDefined();
  expect(readFileSync(copy!, "utf8")).toBe(
    STAGED.replace("A\n", "A;\n").replace("e\n", "edited\n"),
  );
});

/**
 * `workit git commit -- f.txt` in its own process, killed before call number
 * `at` of the file-system calls `calls` that hide the file and put it back.
 * False once there are fewer calls than that.
 */
const killedAt = (repo: { root: string; cwd: string }, calls: string[], at: number): boolean => {
  const script = path.join(repo.root, "killed.ts");
  writeFileSync(
    script,
    `import fs from "node:fs";
let count = 0;
for (const name of ${JSON.stringify(calls)}) {
  const call = fs[name];
  fs[name] = (...args) => {
    if (String(args[0]).match(/unstaged-|\\.workit-/) || String(args[1]).match(/unstaged-|\\.workit-/))
      if (++count === ${at}) { fs.writeFileSync("../killed", ""); process.kill(process.pid, "SIGKILL"); }
    return call(...args);
  };
}
const { main } = await import(${JSON.stringify(CLI)});
await main(["git", "commit", "-m", "feat: x", "--", "f.txt"], { cwd: process.cwd() });
`,
  );
  spawnSync(process.execPath, [script], {
    cwd: repo.cwd,
    env: { ...process.env, PATH: process.env.PATH, WORKIT_SESSION_ID: "" },
    timeout: 60_000,
  });
  return existsSync(path.join(repo.root, "killed"));
};

test("Given a hook that stages an edit and refuses, When the commit is killed at any step and gc --unstaged --apply runs, Then the edit is on disk and a kept folder names it", () => {
  const edit = STAGED.replace("e\n", "edited\n");
  let named = 0;
  for (let at = 1; ; at += 1) {
    const repo = partly(
      "sed 's/^e$/edited/' f.txt > ../f && cat ../f > f.txt && git add f.txt && rm ../f\nexit 1",
    );
    if (!killedAt(repo, ["renameSync", "linkSync", "rmSync"], at)) break;
    const holding = () =>
      (readdirSync(repo.cwd, { recursive: true }) as string[])
        .map((name) => path.join(repo.cwd, name))
        .filter((file) => statSync(file).isFile() && readFileSync(file, "utf8") === edit);
    // Killed before the hooks ran: there is no edit yet.
    const before = holding().length;
    const [swept] = sweepUnstagedBackups(repo.cwd, { apply: true }).backups;
    if (!before) continue;
    expect(holding().length, `killed before call ${at}: ${swept?.reason}`).toBeGreaterThan(0);
    if (swept?.reason.includes("only copy of")) {
      named += 1;
      expect(swept.reason).toContain(path.join(swept.dir, "committed", "f.txt"));
      const [again] = sweepUnstagedBackups(repo.cwd, { apply: false }).backups;
      expect(again.action).toBe("kept");
    }
  }
  expect(named).toBeGreaterThan(0);
});

test("Given a commit killed while it swaps the file, When every change is committed, Then that is refused until gc --unstaged --apply has run", async () => {
  let refused = 0;
  for (let at = 1; ; at += 1) {
    const repo = partly();
    if (!killedAt(repo, ["renameSync", "linkSync"], at)) break;
    if (!readdirSync(repo.cwd).some((name) => name.startsWith(".workit-"))) continue;
    refused += 1;
    const head = repo.git("rev-parse", "HEAD");
    const all = ["git", "commit", "--all", "-m", "feat: all"];
    const blocked = await cli(repo.cwd, ...all);
    expect(blocked.code, blocked.said).not.toBe(0);
    expect(blocked.said).toContain("a killed commit left a file moved aside in");
    expect(blocked.said).toContain("workit gc --unstaged --apply");
    expect(repo.git("rev-parse", "HEAD")).toBe(head);

    sweepUnstagedBackups(repo.cwd, { apply: true });
    const done = await cli(repo.cwd, ...all);
    expect(done.code, done.said).toBe(0);
    expect(repo.git("ls-files")).not.toContain(".workit-");
    expect(repo.git("show", "HEAD:f.txt")).toBe(ORIGINAL.trim());
  }
  // Both calls of the swap that hides the file and of the one that puts it back.
  expect(refused).toBe(4);
});

/** A process that started ten minutes after the time the folder has. */
const later = async (run: (pid: number, at: number) => Promise<void> | void) => {
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  try {
    await run(other.pid!, Date.now() - 10 * 60_000);
  } finally {
    other.kill();
  }
};
const STEADY = ["win32", "darwin"].includes(process.platform);

test.if(STEADY)(
  "Given another process got the pid of the killed commit, When the sweep runs, Then the original is put back",
  () =>
    later((pid, at) => {
      const repo = partly();
      const dir = path.join(repo.store, `unstaged-${pid}-${at}`);
      renameSync(killed(repo), dir);
      expect(repo.text()).toBe(STAGED);
      const swept = sweepUnstagedBackups(repo.cwd, { apply: true });
      expect(swept.backups.map(({ action, reason }) => `${action}: ${reason}`)).toEqual([
        "removed: put back f.txt",
      ]);
      expect(repo.text()).toBe(ORIGINAL);
    }),
);

test.if(STEADY)(
  "Given another process got the pid of the killed commit and ends while its start is read, Then the commit does not count as running",
  () => {
    // Windows takes a good part of a second for the answer, longer than this process lives.
    const { pid } = spawn(process.execPath, ["-e", ""]);
    expect(stillRuns(pid!, Date.now() - 10 * 60_000)).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "Given a commit that ends, its folder gone, while the next one asks for its start, Then it is not named as killed",
  () => {
    const repo = partly();
    // Not a child of this process, so its number is free once it is gone.
    const pid = spawnSync("sh", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    }).stdout;
    const dir = path.join(repo.store, `unstaged-${String(pid).trim()}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const bin = path.join(repo.root, "bin");
    mkdirSync(bin);
    const ps = path.join(bin, "ps");
    writeFileSync(ps, `#!/bin/sh\nrm -r '${dir}'\nkill -9 ${String(pid).trim()}\nsleep 0.3\n`);
    chmodSync(ps, 0o755);
    const { PATH } = process.env;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    process.env.PATH = `${bin}:${PATH}`;
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    try {
      const turn = commitTurn(repo.cwd);
      expect(existsSync(dir)).toBe(false);
      expect(turn).toMatchObject({ killed: [] });
      if ("leave" in turn) turn.leave();
    } finally {
      Object.defineProperty(process, "platform", platform);
      process.env.PATH = PATH;
    }
  },
);

test.if(!STEADY)(
  "Given the clock was put ahead while a commit runs, so its process seems to have started after its folder, Then it still counts as running",
  () => later((pid, at) => expect(stillRuns(pid, at)).toBe(true)),
);

test("Given the start of a process cannot be read, Then it counts as running", () =>
  later((pid, at) => {
    const PATH = process.env.PATH;
    // An empty one means the usual folders.
    process.env.PATH = path.join(os.tmpdir(), "nothing-here");
    try {
      expect(stillRuns(pid, at)).toBe(true);
    } finally {
      process.env.PATH = PATH;
    }
  }));
