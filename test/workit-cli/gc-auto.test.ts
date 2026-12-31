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
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { cwdProbe } from "@/packages/workit-core/src/core/cleanup";
import { runAutoGc } from "@/packages/workit-core/src/core/cleanup-auto";
import {
  SCRATCH_ATTENTION_BYTES,
  writeScratchOwner,
} from "@/packages/workit-core/src/core/cleanup-scratch";
import { LAUNCHER_MARKER, ownedLauncherPath } from "@/packages/workit-core/src/core/cli-locate";
import { endLiveSession, claimLiveSession } from "@/packages/workit-core/src/core/live-session";
import {
  AUTO_GC_INTERVAL_MS,
  autoGcDeps,
  autoGcNoticeFile,
  autoGcStamp,
  claimStampLock,
  gcStateDir,
  takeAutoGcNotice,
  triggerAutoGc,
  writeAutoGcNotice,
} from "@/packages/workit-core/src/hooks/auto-gc";
import { claudeCodeAdapter, dispatchHook } from "@/packages/workit-core/src/hooks/index";
import type { SpawnRequest } from "@/packages/workit-core/src/hooks/teardown";
import { worktreesDir } from "@/packages/workit-core/src/core/workit-paths.mjs";
import type { Io } from "@/packages/workit-cli/src/output";
import { run as gc } from "@/packages/workit-cli/src/verbs/gc";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { removeDir } from "@/test/shared/helpers/remove-dir";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";
import { fixture } from "@/test/workit-core/hooks/hook-fixtures";

// #1248: `workit gc --auto` runs safe automatic cleanup at most once per 10 min,
// stays silent when nothing happened, writes a single pending-notice line when
// something cleaned or needs review, and is triggered detached & fail-open from
// hooks without blocking or pinning checkouts.

setDefaultTimeout(spawnHeavyTimeout());

let home: ConfigHome;
const savedAutoDeps = { ...autoGcDeps };
const savedProbe = cwdProbe.list;
const savedEnv = {
  WORKIT_STATE_DIR: process.env.WORKIT_STATE_DIR,
  WORKIT_INSTALL_ROOT: process.env.WORKIT_INSTALL_ROOT,
};

beforeAll(() => {
  home = useConfigHome("wk-gcauto-config-");
});
afterAll(() => home.restore());

const roots: string[] = [];
const temp = (prefix: string) => {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
};

let clock = Date.now();
let spawned: SpawnRequest[] = [];
let stateDirPath = "";
let launcherPath = "";

beforeEach(() => {
  clock = Date.now();
  spawned = [];
  stateDirPath = temp("wk-gcauto-state-");
  process.env.WORKIT_STATE_DIR = stateDirPath;
  const install = temp("wk-gcauto-install-");
  mkdirSync(path.join(install, "bin"), { recursive: true });
  process.env.WORKIT_INSTALL_ROOT = install;
  launcherPath = ownedLauncherPath(process.env);
  writeFileSync(
    launcherPath,
    process.platform === "win32"
      ? `@echo off\r\nrem ${LAUNCHER_MARKER}\r\nexit /b 0\r\n`
      : `#!/bin/sh\n# ${LAUNCHER_MARKER}\nexit 0\n`,
  );
  chmodSync(launcherPath, 0o755);
  autoGcDeps.now = () => clock;
  autoGcDeps.spawn = (req) => {
    spawned.push(req);
    return true;
  };
});

afterEach(() => {
  Object.assign(autoGcDeps, savedAutoDeps);
  cwdProbe.list = savedProbe;
  if (savedEnv.WORKIT_STATE_DIR === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = savedEnv.WORKIT_STATE_DIR;
  if (savedEnv.WORKIT_INSTALL_ROOT === undefined) delete process.env.WORKIT_INSTALL_ROOT;
  else process.env.WORKIT_INSTALL_ROOT = savedEnv.WORKIT_INSTALL_ROOT;
  for (const dir of roots.splice(0)) removeDir(dir);
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 }).trim();

const commit = (cwd: string, file: string, content: string) => {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", `add ${file}`);
};

const setupRepo = () => {
  const root = temp("wk-gcauto-repo-");
  const main = path.join(root, "proj");
  execFileSync("git", ["init", "-q", "-b", "main", main], { timeout: 10_000 });
  git(main, "config", "user.email", "t@t");
  git(main, "config", "user.name", "t");
  git(main, "config", "commit.gpgsign", "false");
  commit(main, "a.txt", "base\n");
  return { root, main };
};

const runCli = async (argv: string[], cwd: string, extraEnv: Record<string, string> = {}) => {
  let stdout = "";
  let stderr = "";
  const io: Io = {
    cwd,
    json: argv.includes("--json"),
    env: {
      ...process.env,
      PATH: process.env.PATH ?? "",
      WORKIT_STATE_DIR: stateDirPath,
      WORKIT_SESSION_ID: "lead-auto",
      ...extraEnv,
    },
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  };
  const code = await gc(argv.slice(1), io);
  return { code, stdout, stderr };
};

test("Given nothing to clean, When workit gc --auto runs twice within 10 minutes, Then first run is silent with no notice and second is rate-limited; --force bypasses", async () => {
  const { main } = setupRepo();
  const env = { ...process.env, PATH: process.env.PATH ?? "", WORKIT_STATE_DIR: stateDirPath };
  const actor = { host: "cli", session: "lead-auto", agentId: null };

  const first = runAutoGc(main, { actor, env, now: clock });
  expect(first.ran).toBe(true);
  expect(first.skipped).toBeNull();
  expect(first.summary).toBeNull();
  expect(existsSync(autoGcNoticeFile(env))).toBe(false);
  expect(existsSync(autoGcStamp(env))).toBe(true);

  const second = runAutoGc(main, { actor, env, now: clock + AUTO_GC_INTERVAL_MS - 1 });
  expect(second.ran).toBe(false);
  expect(second.skipped).toBe("rate_limited");
  expect(second.summary).toBeNull();

  const forced = runAutoGc(main, {
    actor,
    env,
    now: clock + 1_000,
    force: true,
  });
  expect(forced.ran).toBe(true);
  expect(forced.skipped).toBeNull();

  // After 10 minutes it runs again without --force.
  const later = runAutoGc(main, { actor, env, now: clock + AUTO_GC_INTERVAL_MS + 2_000 });
  expect(later.ran).toBe(true);

  // CLI text mode is completely silent when nothing happened.
  const cli = await runCli(["gc", "--auto", "--force"], main);
  expect(cli.code).toBe(0);
  expect(cli.stdout).toBe("");
});

test("Given a merged worktree, expired marker, ended scratch, PLUS uncommitted worktree, KEEP scratch, and unknown scratch, When gc --auto runs, Then only safe items go and one notice line is written", async () => {
  const { main } = setupRepo();
  const env = { ...process.env, PATH: process.env.PATH ?? "", WORKIT_STATE_DIR: stateDirPath };
  const actor = { host: "cli", session: "lead-auto", agentId: null };

  // 1. Merged clean managed worktree (should be trashed).
  git(main, "switch", "-q", "-c", "feature/done");
  commit(main, "done.txt", "done\n");
  git(main, "switch", "-q", "main");
  git(main, "merge", "-q", "--no-ff", "feature/done", "-m", "merge done");
  const doneWt = path.join(worktreesDir(env), "proj", "done");
  mkdirSync(path.dirname(doneWt), { recursive: true });
  git(main, "worktree", "add", "-q", doneWt, "feature/done");

  // 2. Uncommitted managed worktree (MUST stay).
  git(main, "switch", "-q", "-c", "feature/wip");
  commit(main, "wip.txt", "wip\n");
  git(main, "switch", "-q", "main");
  const wipWt = path.join(worktreesDir(env), "proj", "wip");
  git(main, "worktree", "add", "-q", wipWt, "feature/wip");
  writeFileSync(path.join(wipWt, "dirty.txt"), "uncommitted\n");

  // 3. Expired stale-plugin marker (>7 days old, should be pruned).
  const oldMarker = path.join(stateDirPath, "stale-plugin", "old.json");
  mkdirSync(path.dirname(oldMarker), { recursive: true });
  writeFileSync(oldMarker, "{}");
  const oldTime = new Date(clock - 10 * 86_400_000);
  utimesSync(oldMarker, oldTime, oldTime);

  // 4. Ended-session owned scratch dir with content (past idleMs, MUST stay and be counted).
  const endedScratch = path.join(stateDirPath, "scratch", "sessions", "sess-ended");
  mkdirSync(endedScratch, { recursive: true });
  const endedTarget = path.join(endedScratch, "target.bin");
  writeFileSync(endedTarget, "build output");
  // Over what the notice mentions; no block of it is written.
  truncateSync(endedTarget, SCRATCH_ATTENTION_BYTES);
  writeScratchOwner(endedScratch, { session: "sess-ended", now: clock - 3_600_000 });
  const oldScratchTime = new Date(clock - 3_600_000);
  utimesSync(endedTarget, oldScratchTime, oldScratchTime);
  utimesSync(path.join(endedScratch, ".workit-owner.json"), oldScratchTime, oldScratchTime);
  utimesSync(endedScratch, oldScratchTime, oldScratchTime);
  claimLiveSession(
    main,
    { host: "opencode", session: "sess-ended", leads: ["sess-ended"], pid: () => null },
    { now: new Date(clock - 3_600_000) },
  );
  endLiveSession("sess-ended", { state: stateDirPath, now: new Date(clock - 3_500_000) });

  // 5. KEEP-marked ended-session scratch dir (MUST stay).
  const keepScratch = path.join(stateDirPath, "scratch", "sessions", "sess-keep");
  mkdirSync(keepScratch, { recursive: true });
  writeFileSync(path.join(keepScratch, "KEEP"), "handoff artifact");
  writeScratchOwner(keepScratch, { session: "sess-ended", now: clock - 3_600_000 });

  // 6. Unknown-owner scratch dir (MUST stay).
  const unknownScratch = path.join(stateDirPath, "scratch", "proj", "mystery");
  mkdirSync(unknownScratch, { recursive: true });
  writeFileSync(path.join(unknownScratch, "artifact.o"), "unknown");

  const report = runAutoGc(main, { actor, env, now: clock, force: true });
  expect(report.ran).toBe(true);
  expect(report.counts.worktreesTrashed).toBe(1);
  expect(report.counts.markersRemoved).toBeGreaterThanOrEqual(1);
  expect(report.counts.scratchRemoved).toBe(0);
  expect(report.summary).toContain("Workit auto-cleanup:");
  expect(report.summary).toContain("trashed 1 merged worktree");
  expect(report.summary).toContain("2 scratch dirs that no cleanup removes unasked");
  expect(report.summary).not.toMatch(/trashed \d+ scratch dir/u);

  // Safety invariants verified on disk:
  expect(existsSync(doneWt)).toBe(false);
  expect(existsSync(wipWt)).toBe(true);
  expect(existsSync(path.join(wipWt, "dirty.txt"))).toBe(true);
  expect(existsSync(endedTarget)).toBe(true);
  expect(existsSync(keepScratch)).toBe(true);
  expect(existsSync(unknownScratch)).toBe(true);

  // Pending notice was written and surfaces ONCE on SessionStart, then clears.
  expect(existsSync(autoGcNoticeFile(env))).toBe(true);
  const firstStart = dispatchHook(
    claudeCodeAdapter,
    fixture("claude-code", "session-start-compact", main),
    {},
  );
  expect(JSON.stringify(firstStart.json)).toContain("Workit auto-cleanup:");
  expect(existsSync(autoGcNoticeFile(env))).toBe(false);

  const secondStart = dispatchHook(
    claudeCodeAdapter,
    fixture("claude-code", "session-start-compact", main),
    {},
  );
  expect(JSON.stringify(secondStart.json)).not.toContain("Workit auto-cleanup:");
});

// `workit requests` of 5.0.1 kept the person's own words, a folder per repository (docs/agents/file-locations.md).
const DAY = 86_400_000;
const ITEM = "4b1f0c9d27ae";
const SHUT = "c03e58a1f6d2";
const wordsFolder = (name: string, files: Record<string, [days: number, text: string]>) => {
  const dir = path.join(stateDirPath, "requests", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [file, [days, text]] of Object.entries(files)) {
    writeFileSync(path.join(dir, file), text, { mode: 0o600 });
    const at = new Date(clock - days * DAY);
    utimesSync(path.join(dir, file), at, at);
  }
  const at = new Date(clock - Math.min(...Object.values(files).map(([days]) => days)) * DAY);
  utimesSync(dir, at, at);
  return dir;
};
const saidIn = (message: string) =>
  JSON.stringify([{ message, kind: "asked", words: "add an export to the list", title: "Export" }]);

test("Given folders of words that 5.0.1 kept, untouched for months, When a session starts in another repository and its automatic cleanup runs, Then every open request stays with the messages it names, and only what is past its 14 days goes", async () => {
  const { main } = setupRepo();
  const store = path.join(stateDirPath, "gone", ".git", "workit");
  const kept = wordsFolder("shop-api-0123456789ab", {
    store: [80, store],
    "9ac41be07d35.txt": [80, "add an export to the list"],
    [`${ITEM}.open`]: [80, saidIn("9ac41be07d35")],
    "e1270f8bb964.txt": [15, "thanks"],
    "58d3a6c0f41e.txt": [13, "and now the tests"],
    [`${SHUT}.closed`]: [15, saidIn("e1270f8bb964")],
    "claude_code.unread": [40, "limit"],
  });
  // One that cannot be read says nothing of its messages: they stay with it.
  const torn = wordsFolder("web-ba9876543210", {
    store: [80, store],
    "2f7be4419c08.txt": [80, "make it blue"],
    [`${ITEM}.open`]: [80, '[{"message":'],
  });
  const over = wordsFolder("old-00112233aabb", {
    store: [80, store],
    "b6605d1ea397.txt": [15, "thanks"],
    [`${SHUT}.closed`]: [15, saidIn("b6605d1ea397")],
  });
  dispatchHook(claudeCodeAdapter, fixture("claude-code", "session-start-compact", main), {});
  expect(spawned.map(({ args }) => args.slice(-2))).toEqual([["gc", "--auto"]]);
  const run = await runCli(["gc", "--auto"], gcStateDir(process.env), {
    WORKIT_AUTO_GC_CWD: String(spawned[0].env.WORKIT_AUTO_GC_CWD),
  });
  expect(run.code).toBe(0);

  for (const file of [
    path.join(kept, `${ITEM}.open`),
    path.join(kept, "9ac41be07d35.txt"),
    path.join(torn, `${ITEM}.open`),
    path.join(torn, "2f7be4419c08.txt"),
  ])
    expect(existsSync(file), path.relative(stateDirPath, file)).toBe(true);
  expect(existsSync(kept) ? readdirSync(kept).toSorted() : []).toEqual(
    [`${ITEM}.open`, "58d3a6c0f41e.txt", "9ac41be07d35.txt", "store"].toSorted(),
  );
  expect(existsSync(torn) ? readdirSync(torn).toSorted() : []).toEqual(
    [`${ITEM}.open`, "2f7be4419c08.txt", "store"].toSorted(),
  );
  expect(existsSync(over)).toBe(false);
});

test("Given SessionStart and Stop hooks, Then triggerAutoGc spawns detached workit gc --auto at most once per 10 minutes in state dir and fails open", () => {
  const { main } = setupRepo();
  expect(triggerAutoGc(main)).toBe(true);
  expect(spawned).toHaveLength(1);
  expect(spawned[0].command).toBe(launcherPath);
  expect(spawned[0].args.slice(-2)).toEqual(["gc", "--auto"]);
  expect(spawned[0].cwd).toBe(gcStateDir(process.env));
  expect(spawned[0].env.WORKIT_AUTO_GC_CWD).toBe(main);
  expect(spawned[0].log).toBeNull();

  // Within 10 minutes: rate-limited, no second spawn.
  clock += AUTO_GC_INTERVAL_MS - 1;
  expect(triggerAutoGc(main)).toBe(false);
  expect(spawned).toHaveLength(1);

  // After 10 minutes: spawns again.
  clock += 1;
  expect(triggerAutoGc(main)).toBe(true);
  expect(spawned).toHaveLength(2);

  // Fail-open when spawn throws.
  clock += AUTO_GC_INTERVAL_MS;
  autoGcDeps.spawn = () => {
    throw new Error("spawn failed");
  };
  expect(triggerAutoGc(main)).toBe(false);

  // WORKIT_AUTO_GC=0 disables triggerAutoGc completely.
  autoGcDeps.spawn = (req) => {
    spawned.push(req);
    return true;
  };
  clock += AUTO_GC_INTERVAL_MS;
  expect(triggerAutoGc(main, { ...process.env, WORKIT_AUTO_GC: "0" })).toBe(false);
  expect(spawned).toHaveLength(2);

  // A freshly created 0-byte claim lock file is not stolen as stale.
  const emptyLock = path.join(gcStateDir(process.env), "empty.claim");
  mkdirSync(path.dirname(emptyLock), { recursive: true });
  writeFileSync(emptyLock, "");
  expect(claimStampLock(emptyLock, Date.now())).toBe(false);

  // takeAutoGcNotice is atomic and one-shot.
  writeAutoGcNotice("Workit auto-cleanup: pruned 2 expired markers.", process.env, clock);
  expect(takeAutoGcNotice(process.env)).toBe("Workit auto-cleanup: pruned 2 expired markers.");
  expect(takeAutoGcNotice(process.env)).toBeNull();
});

test("Given runAutoGc invoked from inside a clean merged managed worktree on macOS/Windows (cwdProbe null), Then the current worktree is never trashed while a merged sibling is", () => {
  const { main } = setupRepo();
  const env = { ...process.env, PATH: process.env.PATH ?? "", WORKIT_STATE_DIR: stateDirPath };
  const actor = { host: "cli", session: "lead-auto", agentId: null };
  cwdProbe.list = () => null;

  for (const slug of ["current-wt", "sibling-wt"]) {
    git(main, "switch", "-q", "-c", `feature/${slug}`);
    commit(main, `${slug}.txt`, `${slug}\n`);
    git(main, "switch", "-q", "main");
    git(main, "merge", "-q", "--no-ff", `feature/${slug}`, "-m", `merge ${slug}`);
  }
  const currentWt = path.join(worktreesDir(env), "proj", "current-wt");
  const siblingWt = path.join(worktreesDir(env), "proj", "sibling-wt");
  mkdirSync(path.dirname(currentWt), { recursive: true });
  git(main, "worktree", "add", "-q", currentWt, "feature/current-wt");
  git(main, "worktree", "add", "-q", siblingWt, "feature/sibling-wt");

  const report = runAutoGc(currentWt, { actor, env, now: clock, force: true });
  expect(report.ran).toBe(true);
  expect(report.counts.reposChecked).toBe(1);
  expect(report.counts.worktreesTrashed).toBe(1);
  // Active linked worktree MUST stay intact; only its sibling is trashed.
  expect(existsSync(currentWt)).toBe(true);
  expect(existsSync(siblingWt)).toBe(false);
});

test("Given an unknown flag on workit gc --auto, Then it exits 2 and changes nothing", async () => {
  const { main } = setupRepo();
  const result = await runCli(["gc", "--auto", "--apply", "--json"], main);
  expect(result.code).toBe(2);
  expect(JSON.parse(result.stdout).error).toContain("unknown argument --apply");
});

test("Given workspace cleanup keep, When gc --auto runs, Then merged worktrees in that workspace are preserved", () => {
  const root = temp("wk-gcauto-keepws-");
  const main = path.join(root, "kept-repo");
  execFileSync("git", ["init", "-q", "-b", "main", main], { timeout: 10_000 });
  git(main, "config", "user.email", "t@t");
  git(main, "config", "user.name", "t");
  git(main, "config", "commit.gpgsign", "false");
  commit(main, "a.txt", "base\n");
  git(main, "switch", "-q", "-c", "feature/keepme");
  commit(main, "k.txt", "k\n");
  git(main, "switch", "-q", "main");
  git(main, "merge", "-q", "--no-ff", "feature/keepme", "-m", "merge keepme");

  const env = { ...process.env, PATH: process.env.PATH ?? "", WORKIT_STATE_DIR: stateDirPath };
  const wt = path.join(worktreesDir(env), "kept-repo", "keepme");
  mkdirSync(path.dirname(wt), { recursive: true });
  git(main, "worktree", "add", "-q", wt, "feature/keepme");

  writeFileSync(
    path.join(home.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [{ name: "kept", glob: `${root.replaceAll("\\", "/")}/**`, cleanup: "keep" }],
    }),
  );
  try {
    const report = runAutoGc(main, {
      actor: { host: "cli", session: "lead-auto", agentId: null },
      env,
      now: clock,
      force: true,
    });
    expect(report.counts.worktreesTrashed).toBe(0);
    expect(existsSync(wt)).toBe(true);
  } finally {
    writeFileSync(path.join(home.configDir, "workspaces.json"), JSON.stringify({ workspaces: [] }));
  }
});
