import "@/test/shared/state-isolation";
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sweepBranches, type BranchForge } from "@/packages/workit-core/src/core/cleanup";
import { storeRoot } from "@/packages/workit-core/src/ledger";
import type { Io } from "@/packages/workit-cli/src/output";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import { gcDeps, run as gc } from "@/packages/workit-cli/src/verbs/gc";
import { replayRunner, type Call } from "@/test/shared/helpers/forge-replay";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { removeDir } from "@/test/shared/helpers/remove-dir";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

// #1248: `workit gc --branches` handles 30+ branches cleanly without hitting
// the stale resolve-phase time budget, and persists a resumable cursor when
// a huge repository hits the sweep budget so `--continue` (or the next run)
// picks up right where it stopped.

setDefaultTimeout(spawnHeavyTimeout());

let home: ConfigHome;
const originalGcDeps = { ...gcDeps };
const originalForgeDeps = { ...forgeDeps };

beforeAll(() => {
  home = useConfigHome("wk-gcbr-resume-config-");
});
afterAll(() => home.restore());

const roots: string[] = [];
afterEach(() => {
  Object.assign(gcDeps, originalGcDeps);
  Object.assign(forgeDeps, originalForgeDeps);
  for (const root of roots.splice(0)) removeDir(root);
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 }).trim();

const commit = (cwd: string, file: string, text = `${file}\n`) => {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `change ${file}`);
};

const setup = () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "wk-gcbr-resume-")));
  roots.push(root);
  const main = path.join(root, "proj");
  execFileSync("git", ["init", "-q", "-b", "main", main], { timeout: 10_000 });
  git(main, "config", "user.email", "t@t");
  git(main, "config", "user.name", "t");
  git(main, "config", "commit.gpgsign", "false");
  commit(main, "base.txt");
  return { root, main };
};

const runCli = async (argv: string[], cwd: string) => {
  let stdout = "";
  const io: Io = {
    cwd,
    json: argv.includes("--json"),
    env: { ...process.env, PATH: process.env.PATH ?? "", WORKIT_SESSION_ID: "lead-resume" },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await gc(argv.slice(1), io);
  return { code, stdout };
};

const listReply =
  (nodes: (head: string) => unknown[]) =>
  (call: Call): string =>
    JSON.stringify({
      data: {
        repo: Object.fromEntries(
          Object.entries(call.vars)
            .filter(([key]) => /^h\d+$/u.test(key))
            .map(([key, head]) => [
              `b${key.slice(1)}`,
              { pageInfo: { hasNextPage: false }, nodes: nodes(head) },
            ]),
        ),
      },
    });

test("Given 32 local branches and a clock that advances past FORGE_BUDGET_MS after resolveForge, When gc --branches runs, Then all 32 branches are checked in one GraphQL call with zero time-budget errors", async () => {
  const { main } = setup();
  const mergedTips = new Map<string, string>();
  for (let i = 0; i < 32; i += 1) {
    const name = `feature/b${String(i).padStart(2, "0")}`;
    git(main, "switch", "-q", "-c", name, "main");
    commit(main, `f${i}.txt`, `content ${i}\n`);
    const tip = git(main, "rev-parse", "HEAD");
    git(main, "switch", "-q", "main");
    if (i < 16) {
      mergedTips.set(name, tip);
      git(main, "merge", "-q", "--squash", name);
      git(main, "commit", "-q", "-m", `squash ${name}`);
    }
  }
  git(main, "remote", "add", "origin", "https://github.com/acme/repo.git");
  git(main, "update-ref", "refs/remotes/origin/main", "main");

  // Simulate local work taking > 15s between resolveForge and listBranchPrs:
  // previously this expired resolved.data.limits.deadline and failed with
  // "not attempted: the command's time budget ran out".
  let fakeNow = Date.now();
  let calls = 0;
  forgeDeps.now = () => {
    calls += 1;
    if (calls > 2) fakeNow += 20_000;
    return fakeNow;
  };
  const runner = replayRunner({
    "GET repos/acme/repo": JSON.stringify({ id: 7, fork: false }),
    "graphql find": listReply((head) => {
      const tip = mergedTips.get(head);
      return tip
        ? [{ number: 100, state: "MERGED", base: "main", headSha: tip, owner: { login: "acme" } }]
        : [];
    }),
  });
  forgeDeps.runner = runner;

  const result = await runCli(["gc", "--branches", "--json"], main);
  expect(result.code, result.stdout).toBe(0);
  const data = JSON.parse(result.stdout).data;
  expect(data.forgeSkipped).toBeNull();
  expect(data.deletable).toHaveLength(16);
  expect(data.kept).toHaveLength(16);
  expect(data.remaining).toBe(0);
  expect(result.stdout).not.toContain("time budget ran out");
  const graphqlCalls = runner.calls.filter((call) => call.endpoint === "graphql");
  expect(graphqlCalls).toHaveLength(1);
});

test("Given 8 branches and an artificially tiny time budget, When sweepBranches runs repeatedly with --continue, Then each run picks up right where the previous run stopped and clears the cursor on completion", () => {
  const { main } = setup();
  const names: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const name = `feature/r${String(i).padStart(2, "0")}`;
    names.push(name);
    git(main, "switch", "-q", "-c", name, "main");
    commit(main, `r${i}.txt`, `r${i}\n`);
    git(main, "switch", "-q", "main");
    if (i % 2 === 0) {
      git(main, "merge", "-q", "--no-ff", name, "-m", `merge ${name}`);
    }
  }

  const actor = { host: "cli", session: "lead-resume", agentId: null };
  const store = storeRoot(main);
  if (!store.ok) throw new Error(store.error);
  const cursorFile = path.join(store.value.root, "gc-branches-cursor.json");

  // Fake clock advances 1000 ms per check; budget 2500 ms allows ~3 branches per pass.
  let tick = Date.now();
  const fakeClock = () => {
    tick += 1_000;
    return tick;
  };
  const baseNow = tick + 2 * 86_400_000;
  const seen: string[] = [];
  const passes: number[] = [];

  for (let guard = 0; guard < 10; guard += 1) {
    const pass = sweepBranches(main, {
      apply: false,
      actor,
      forge: null,
      now: baseNow,
      continue: guard > 0,
      budgetMs: 2_500,
      clock: fakeClock,
    });
    const checkedNow = [...pass.deletable.map((d) => d.name), ...pass.kept.map((k) => k.name)];
    passes.push(checkedNow.length);
    seen.push(...checkedNow);
    if ((pass.remaining ?? 0) === 0) {
      expect(pass.stoppedAt).toBeNull();
      expect(existsSync(cursorFile)).toBe(false);
      break;
    }
    expect(pass.stoppedAt).toBeTruthy();
    expect(pass.notes.some((n) => n.includes("--continue"))).toBe(true);
    expect(existsSync(cursorFile)).toBe(true);
  }

  expect(passes.length).toBeGreaterThan(1);
  expect(seen.toSorted()).toEqual(names.toSorted());
  // No branch was checked twice.
  expect(new Set(seen).size).toBe(names.length);
});

test("Given --apply with a tiny budget, When pass 1 pauses and pass 2 resumes with --continue, Then all merged branches are deleted across both passes and unmerged stay", () => {
  const { main } = setup();
  const mergedNames: string[] = [];
  const unmergedNames: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const name = `feature/a${String(i).padStart(2, "0")}`;
    git(main, "switch", "-q", "-c", name, "main");
    commit(main, `a${i}.txt`, `a${i}\n`);
    git(main, "switch", "-q", "main");
    if (i % 2 === 0) {
      mergedNames.push(name);
      git(main, "merge", "-q", "--no-ff", name, "-m", `merge ${name}`);
    } else {
      unmergedNames.push(name);
    }
  }
  const actor = { host: "cli", session: "lead-resume", agentId: null };
  let tick = Date.now();
  const fakeClock = () => (tick += 1_000);
  const baseNow = tick + 2 * 86_400_000;
  const deletedAll: string[] = [];

  for (let guard = 0; guard < 10; guard += 1) {
    const pass = sweepBranches(main, {
      apply: true,
      actor,
      forge: null,
      now: baseNow,
      budgetMs: 2_500,
      clock: fakeClock,
    });
    deletedAll.push(...pass.deleted);
    if ((pass.remaining ?? 0) === 0) break;
  }

  expect(deletedAll.toSorted()).toEqual(mergedNames.toSorted());
  const remaining = git(main, "for-each-ref", "--format=%(refname:short)", "refs/heads")
    .split("\n")
    .toSorted();
  expect(remaining).toEqual(["main", ...unmergedNames].toSorted());
});

test("Given workit gc --branches --continue with no saved cursor, Then it exits 0 and checks from the beginning", async () => {
  const { main } = setup();
  const forge: BranchForge = { listPrs: () => ({ ok: true, data: new Map() }) };
  gcDeps.forge = () => forge;
  const result = await runCli(["gc", "--branches", "--continue"], main);
  expect(result.code, result.stdout).toBe(0);
  expect(result.stdout).toContain("no saved resume point; checking from the beginning");
});
