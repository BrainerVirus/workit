import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkEvidence,
  localCheckRows,
} from "@/packages/workit-core/src/core/policy/check-evidence";
import { readLedger } from "@/packages/workit-core/src/ledger";

// A queued check names the tree it ran on, not the one from before its wait.
// Real `workit check` processes against a lease this test process holds.

setDefaultTimeout(60_000);

const BUN = process.execPath;
const MAIN = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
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

const until = async (what: string, done: () => boolean) => {
  const limit = Date.now() + 30_000;
  while (!done()) {
    if (Date.now() > limit) throw new Error(`timed out waiting until ${what}`);
    await Bun.sleep(20);
  }
};

/**
 * A committed repo whose `test` check appends the a.txt it reads to `seen`
 * (outside the repo), then runs `then`.
 */
const setup = (thenIn: string | ((outside: string) => string) = "") => {
  const root = temp("wk-queued-tree-");
  const outside = temp("wk-queued-tree-out-");
  const then = typeof thenIn === "string" ? thenIn : thenIn(outside);
  const seenFile = path.join(outside, "seen");
  const configure = (tag: string) =>
    writeFileSync(
      path.join(root, ".workit", "checks.json"),
      JSON.stringify({
        checks: {
          test: [
            BUN,
            "-e",
            `const fs=require("fs");fs.appendFileSync(${JSON.stringify(seenFile)},${JSON.stringify(tag)}+fs.readFileSync("a.txt","utf8"));${then}`,
          ],
        },
      }),
    );
  git(root, "init", "-q", "-b", "feature/queued");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Workit Test");
  git(root, "config", "commit.gpgsign", "false");
  mkdirSync(path.join(root, ".workit"));
  configure("");
  writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  const state = temp("wk-queued-tree-state-");
  const config = temp("wk-queued-tree-config-");
  writeFileSync(
    path.join(config, "workspaces.json"),
    JSON.stringify({
      workspaces: [{ name: "here", glob: "**", resources: { scope: false, pressure: false } }],
    }),
  );
  const slot = path.join(state, "leases", "slot-0.json");
  const hold = () => {
    mkdirSync(path.dirname(slot), { recursive: true });
    writeFileSync(
      slot,
      JSON.stringify({
        id: "00000000-0000-4000-8000-0000000000e1",
        pid: process.pid,
        processStart: null,
        bootId: null,
        check: "test",
        cwd: "/elsewhere",
        session: "s-other",
        startedAt: new Date().toISOString(),
        scope: null,
      }),
    );
  };
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: temp("wk-queued-tree-home-"),
    WORKIT_SESSION_ID: "s-queued",
    WORKIT_WORKSPACE_ROOT: "",
    WORKIT_STATE_DIR: state,
    WORKIT_CONFIG_DIR: config,
    WORKIT_LEASE: "",
  };
  for (const key of ["CLAUDECODE", "OPENCODE", "OPENCODE_SESSION_ID"]) delete env[key];
  const start = () => {
    const child = spawn(BUN, [MAIN, "check", "test", "--cwd", root], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(child);
    let stderr = "";
    child.stderr.on("data", (chunk) => void (stderr += String(chunk)));
    const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
    return {
      ended,
      stderr: () => stderr,
      queued: () =>
        until("the check queues", () => stderr.includes("waiting for the heavy-check lease")),
    };
  };
  return {
    root,
    env,
    outside,
    configure,
    hold,
    held: () => existsSync(slot),
    free: () => rmSync(slot, { force: true }),
    start,
    seen: () => (existsSync(seenFile) ? readFileSync(seenFile, "utf8") : ""),
    commit: (text: string) => {
      writeFileSync(path.join(root, "a.txt"), text);
      git(root, "commit", "-qam", "edit");
    },
    rows: () => {
      const read = readLedger(root);
      if (!read.ok) throw new Error(read.error);
      return read.value.rows.filter((row) => row.type === "check");
    },
  };
};

const headOf = (root: string) => git(root, "rev-parse", "HEAD");
/** What a full-lane gate says of `test` on `head`. */
const gate = (repo: ReturnType<typeof setup>, head: string) =>
  checkEvidence({
    lane: "full",
    head,
    configured: ["test"],
    local: localCheckRows(repo.rows()),
    ci: [],
  }).needed[0]?.status;

/** Put a `git` first on the checks' PATH that runs `script` (POSIX sh, `$real` is git) before each call. */
const shimGit = (repo: ReturnType<typeof setup>, script: string) => {
  const bin = temp("wk-queued-tree-bin-");
  writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh\nreal='${Bun.which("git")}'\n${script}\nexec "$real" "$@"\n`,
    { mode: 0o755 },
  );
  repo.env.PATH = `${bin}${path.delimiter}${repo.env.PATH}`;
};
/** An empty commit during each read of the tree while `when` holds: HEAD never holds still. */
const movingHead = (when: string) =>
  `if [ "$1" = write-tree ] && ${when}; then env -u GIT_INDEX_FILE "$real" commit -q --allow-empty -m move; fi`;

const treeOf = (root: string) => git(root, "rev-parse", "HEAD^{tree}");

test("Given a check queued for the lease and a commit meanwhile, When it runs, Then its row names the head and tree it ran on and is a clean pass", async () => {
  const repo = setup();
  repo.hold();
  const check = repo.start();
  await check.queued();
  repo.commit("two\n");
  repo.free();
  expect(await check.ended, check.stderr()).toBe(0);

  expect(repo.seen()).toBe("two\n");
  const [row] = repo.rows();
  expect(row).toMatchObject({
    result: "passed",
    head: headOf(repo.root),
    dirty: false,
  });
  expect(String(row.tree)).toContain(treeOf(repo.root));
  expect(row.modifiedWorktree).toBeUndefined();
  expect(check.stderr()).toContain("the worktree changed while check test was queued");
});

test("Given an edit while queued that is undone during the run, When it ends, Then no pass is recorded for the tree that was never tested", async () => {
  const repo = setup(`fs.writeFileSync("a.txt","one\\n");`);
  repo.hold();
  const check = repo.start();
  await check.queued();
  writeFileSync(path.join(repo.root, "a.txt"), "two\n");
  repo.free();
  expect(await check.ended, check.stderr()).toBe(0);

  expect(repo.seen()).toBe("two\n");
  const [row] = repo.rows();
  expect(String(row.tree)).not.toContain(treeOf(repo.root));
  expect(row).toMatchObject({ dirty: true, modifiedWorktree: true });
});

test("Given the check's command changes while it is queued, When its turn comes, Then the command of that tree runs", async () => {
  const repo = setup();
  repo.hold();
  const check = repo.start();
  await check.queued();
  repo.configure("new:");
  git(repo.root, "commit", "-qam", "config");
  repo.free();
  expect(await check.ended, check.stderr()).toBe(0);
  expect(repo.seen()).toBe("new:one\n");
  expect(repo.rows()[0]).toMatchObject({ configured: true, head: headOf(repo.root) });
});

test("Given an edit while the command runs, When it passes, Then the row says the tree changed and neither a gate nor a later check counts it", async () => {
  // The command holds until the test has edited the tree under it.
  const goIn = (outside: string) => path.join(outside, "go");
  const repo = setup(
    (outside) => `while(!fs.existsSync(${JSON.stringify(goIn(outside))}))Bun.sleepSync(20);`,
  );
  const check = repo.start();
  await until("the command starts", () => repo.seen() !== "");
  const before = headOf(repo.root);
  writeFileSync(path.join(repo.root, "a.txt"), "two\n");
  writeFileSync(goIn(repo.outside), "");
  expect(await check.ended, check.stderr()).toBe(0);

  const rows = repo.rows();
  expect(rows[0]).toMatchObject({ head: before, dirty: true, modifiedWorktree: true });
  expect(rows[0].treeAfter).not.toBe(rows[0].tree);
  expect(check.stderr()).toContain("the worktree changed while check test ran");
  expect(localCheckRows(rows).filter((row) => row.passed && !row.dirty)).toEqual([]);
});

test("Given two identical checks and one lease, When the first passes while the second is queued, Then the second reuses it and nothing runs", async () => {
  const repo = setup();
  repo.hold();
  const checks = [repo.start(), repo.start()];
  await Promise.all(checks.map((check) => check.queued()));
  repo.free();
  for (const check of checks) expect(await check.ended, check.stderr()).toBe(0);

  expect(repo.seen()).toBe("one\n");
  const [ran, reused] = repo.rows();
  expect(reused).toMatchObject({ result: "passed", reusedFrom: ran.id, durationMs: null });
  // The reusing check gave its slot back.
  expect(repo.held()).toBe(false);
});

// The shim is a POSIX shell script.
test.skipIf(process.platform === "win32")(
  "Given a first check slow to record its pass, When the second waits for its lease, Then the lease frees only once the pass can be reused",
  async () => {
    // The command arms the shim: the next `git` call, the first check's look at the tree, stalls.
    const armed = (outside: string) => path.join(outside, "armed");
    const repo = setup((outside) => `fs.writeFileSync(${JSON.stringify(armed(outside))},"");`);
    const flag = armed(repo.outside);
    shimGit(repo, `if mv '${flag}' '${flag}.used' 2>/dev/null; then sleep 3; fi`);
    repo.hold();
    const checks = [repo.start(), repo.start()];
    await Promise.all(checks.map((check) => check.queued()));
    repo.free();
    for (const check of checks) expect(await check.ended, check.stderr()).toBe(0);

    expect(existsSync(`${flag}.used`)).toBe(true);
    expect(repo.seen()).toBe("one\n");
  },
);

test("Given a check that finds the lease free, When it runs, Then its row has no word of a changed tree", async () => {
  const repo = setup();
  const check = repo.start();
  expect(await check.ended, check.stderr()).toBe(0);
  const [row] = repo.rows();
  expect(row).toMatchObject({ result: "passed", dirty: false, head: headOf(repo.root) });
  expect(row).not.toHaveProperty("modifiedWorktree");
  expect(row).not.toHaveProperty("treeAfter");
  expect(check.stderr()).not.toContain("the worktree changed");
});

const posixTest = test.skipIf(process.platform === "win32");

posixTest(
  "Given a commit between the reads of HEAD and of the tree, When the check passes, Then the new head has the pass and the old one has none",
  async () => {
    const repo = setup();
    const old = headOf(repo.root);
    const once = path.join(repo.outside, "once");
    shimGit(
      repo,
      `if [ "$1" = ls-files ] && mkdir '${once}' 2>/dev/null; then echo two > a.txt; env -u GIT_INDEX_FILE "$real" commit -qam edit; fi`,
    );
    const check = repo.start();
    expect(await check.ended, check.stderr()).toBe(0);

    expect(repo.seen()).toBe("two\n");
    expect(headOf(repo.root)).not.toBe(old);
    expect(gate(repo, old)).toBe("missing");
    expect(gate(repo, headOf(repo.root))).toBe("fresh");
  },
);

posixTest(
  "Given a HEAD that never holds still before the command, When the check passes, Then the row is no clean pass",
  async () => {
    const repo = setup();
    shimGit(repo, movingHead(`[ ! -e '${path.join(repo.outside, "seen")}' ]`));
    const check = repo.start();
    expect(await check.ended, check.stderr()).toBe(0);
    const [row] = repo.rows();
    expect(row).toMatchObject({ result: "passed", dirty: true });
    expect(gate(repo, String(row.head))).toBe("missing");
    expect(check.stderr()).toContain("HEAD kept moving");
  },
);

posixTest(
  "Given a HEAD that never holds still after the command, When the check passes, Then the row is no clean pass",
  async () => {
    const repo = setup();
    const old = headOf(repo.root);
    shimGit(repo, movingHead(`[ -e '${path.join(repo.outside, "seen")}' ]`));
    const check = repo.start();
    expect(await check.ended, check.stderr()).toBe(0);
    expect(repo.rows()[0]).toMatchObject({ dirty: true, modifiedWorktree: true, treeAfter: null });
    expect(gate(repo, old)).toBe("missing");
  },
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Given an untracked file that cannot be read, When the check passes, Then it is no clean pass and says why",
  async () => {
    const repo = setup();
    writeFileSync(path.join(repo.root, "secret"), "x", { mode: 0o000 });
    const check = repo.start();
    expect(await check.ended, check.stderr()).toBe(0);
    expect(repo.rows()[0]).toMatchObject({ result: "passed", tree: null, dirty: true });
    expect(gate(repo, headOf(repo.root))).toBe("missing");
    expect(check.stderr()).toContain("git could not read the worktree");
  },
);

test("Given a check that rewrites a tracked file and writes new ones, When it passes, Then it says to commit the first and ignore the others, naming five at most", async () => {
  const repo = setup(
    `fs.writeFileSync("a.txt","fixed\\n");for(let i=0;i<6;i++)fs.writeFileSync("out"+i,"x");`,
  );
  // Dirty before the run and untouched by it: not the check's doing.
  writeFileSync(path.join(repo.root, "mine.txt"), "mine\n");
  const check = repo.start();
  expect(await check.ended, check.stderr()).toBe(0);
  expect(check.stderr()).toContain("commit them: a.txt;");
  expect(check.stderr()).toContain(
    "ignore them in git: out0, out1, out2, out3 (2 more files changed)",
  );
  expect(check.stderr()).not.toContain("mine.txt");
});
