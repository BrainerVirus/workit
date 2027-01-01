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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { cwdProbe } from "@/packages/workit-core/src/core/cleanup";
import { sweepScratch, writeScratchOwner } from "@/packages/workit-core/src/core/cleanup-scratch";
import { claimLiveSession, endLiveSession } from "@/packages/workit-core/src/core/live-session";
import { takeAutoGcNotice } from "@/packages/workit-core/src/hooks/auto-gc";
import { oldNotesLine, toldOldNotes } from "@/packages/workit-core/src/hooks/old-notes-told";
import { worktreesDir } from "@/packages/workit-core/src/core/workit-paths.mjs";
import type { Io } from "@/packages/workit-cli/src/output";
import { run as gc } from "@/packages/workit-cli/src/verbs/gc";
import { useConfigHome, type ConfigHome } from "@/test/shared/grant-home";
import { removeDir } from "@/test/shared/helpers/remove-dir";
import { spawnHeavyTimeout } from "@/test/shared/timeouts";

// #1248: `workit gc --scratch [--apply]` lists scratch folders with size, age,
// owner session, and process-use state. --apply packs what nobody used for 7
// days (#1545) and preserves active, KEEP, in-use and existing-worktree folders.

setDefaultTimeout(spawnHeavyTimeout());

let home: ConfigHome;
const savedProbe = cwdProbe.list;
const savedStateDir = process.env.WORKIT_STATE_DIR;

beforeAll(() => {
  home = useConfigHome("wk-gcscratch-config-");
});
afterAll(() => home.restore());

const roots: string[] = [];
const temp = (prefix: string) => {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
};

let stateDirPath = "";

beforeEach(() => {
  stateDirPath = temp("wk-gcscratch-state-");
  process.env.WORKIT_STATE_DIR = stateDirPath;
  cwdProbe.list = () => [];
});

afterEach(() => {
  cwdProbe.list = savedProbe;
  if (savedStateDir === undefined) delete process.env.WORKIT_STATE_DIR;
  else process.env.WORKIT_STATE_DIR = savedStateDir;
  for (const dir of roots.splice(0)) removeDir(dir);
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 }).trim();

const setupRepo = () => {
  const root = temp("wk-gcscratch-repo-");
  const main = path.join(root, "proj");
  execFileSync("git", ["init", "-q", "-b", "main", main], { timeout: 10_000 });
  git(main, "config", "user.email", "t@t");
  git(main, "config", "user.name", "t");
  git(main, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(main, "a.txt"), "base\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "init");
  return { root, main };
};

const ageDir = (dir: string, msAgo: number, now: number) => {
  const at = new Date(now - msAgo);
  utimesSync(dir, at, at);
};

const runCli = async (argv: string[], cwd: string) => {
  let stdout = "";
  const io: Io = {
    cwd,
    json: argv.includes("--json"),
    env: {
      ...process.env,
      PATH: process.env.PATH ?? "",
      WORKIT_STATE_DIR: stateDirPath,
      WORKIT_SESSION_ID: "caller-session",
    },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const code = await gc(argv.slice(1), io);
  return { code, stdout };
};

test("Given ended-session, active-session, KEEP, in-use, unknown-owner, and checkout scratch folders, When gc --scratch runs, Then dry-run lists size/age/owner/in-use and --apply packs only what is over and unused", async () => {
  const { main } = setupRepo();
  const now = Date.now();
  const unused = 8 * 24 * 3_600_000;
  const env = { ...process.env, PATH: process.env.PATH ?? "", WORKIT_STATE_DIR: stateDirPath };

  // Record an ended session and an active session in live-sessions.
  claimLiveSession(
    main,
    { host: "claude_code", session: "sess-ended", leads: ["sess-ended"], pid: () => null },
    { now: new Date(now - 2 * 3_600_000) },
  );
  endLiveSession("sess-ended", { state: stateDirPath, now: new Date(now - 3_600_000) });

  const otherRepo = temp("wk-gcscratch-other-");
  execFileSync("git", ["init", "-q", "-b", "main", otherRepo], { timeout: 10_000 });
  claimLiveSession(
    otherRepo,
    { host: "claude_code", session: "sess-active", leads: ["sess-active"], pid: () => null },
    { now: new Date(now - 60_000) },
  );

  // 1. Ended-session owned folder under `<state>/scratch/sessions/` (PACKED).
  const endedDir = path.join(stateDirPath, "scratch", "sessions", "sess-ended");
  mkdirSync(endedDir, { recursive: true });
  const endedPayload = path.join(endedDir, "build.bin");
  writeFileSync(endedPayload, Buffer.alloc(64 * 1024));
  writeScratchOwner(endedDir, { session: "sess-ended", now: now - 2 * 3_600_000 });
  ageDir(endedPayload, unused, now);
  ageDir(path.join(endedDir, ".workit-owner.json"), unused, now);
  ageDir(endedDir, unused, now);

  // 2. Active-session owned folder (KEPT).
  const activeDir = path.join(stateDirPath, "scratch", "sessions", "sess-active");
  mkdirSync(activeDir, { recursive: true });
  writeFileSync(path.join(activeDir, "target.bin"), "active build");
  writeScratchOwner(activeDir, { session: "sess-active", now: now - 60_000 });

  // 3. KEEP-marked ended-session folder (KEPT).
  const keepDir = path.join(stateDirPath, "scratch", "sessions", "sess-keep");
  mkdirSync(path.join(keepDir, "nested"), { recursive: true });
  writeFileSync(path.join(keepDir, "nested", "KEEP"), "preserve");
  writeScratchOwner(keepDir, { session: "sess-ended", now: now - 2 * 3_600_000 });

  // 4. Process-in-use ended-session folder (KEPT).
  const inUseDir = path.join(stateDirPath, "scratch", "sessions", "sess-busy");
  mkdirSync(inUseDir, { recursive: true });
  writeFileSync(path.join(inUseDir, "cargo.lock"), "busy");
  writeScratchOwner(inUseDir, { session: "sess-ended", now: now - 2 * 3_600_000 });
  cwdProbe.list = () => [{ pid: 9999, name: "cargo", cwd: inUseDir }];

  // 5. Unknown-owner folder under `<state>/scratch/proj/mystery` (KEPT: used today).
  const unknownDir = path.join(stateDirPath, "scratch", "proj", "mystery");
  mkdirSync(unknownDir, { recursive: true });
  writeFileSync(path.join(unknownDir, "blob.o"), "mystery bytes");

  // 6. Worker scratch whose worktree still exists (KEPT).
  const liveWt = path.join(worktreesDir(env), "proj", "slice-a");
  mkdirSync(liveWt, { recursive: true });
  const liveWtScratch = path.join(stateDirPath, "scratch", "proj", "slice-a");
  mkdirSync(liveWtScratch, { recursive: true });
  writeScratchOwner(liveWtScratch, { session: "sess-ended", now: now - 2 * 3_600_000 });

  // 7. Checkout `.workit-scratch/` subfolders: one owned by ended session (PACKED), one unknown (KEPT).
  const checkoutEnded = path.join(main, ".workit-scratch", "verifier-ended");
  mkdirSync(checkoutEnded, { recursive: true });
  const checkoutProbe = path.join(checkoutEnded, "probe.bin");
  writeFileSync(checkoutProbe, Buffer.alloc(32 * 1024));
  writeScratchOwner(checkoutEnded, { session: "sess-ended", now: now - 2 * 3_600_000 });
  ageDir(checkoutProbe, unused, now);
  ageDir(path.join(checkoutEnded, ".workit-owner.json"), unused, now);
  ageDir(checkoutEnded, unused, now);

  const checkoutUnknown = path.join(main, ".workit-scratch", "manual-notes");
  mkdirSync(checkoutUnknown, { recursive: true });
  writeFileSync(path.join(checkoutUnknown, "notes.txt"), "keep me");

  // Dry run lists everything with size, age, owner, and process-use state, deleting nothing.
  const dryCli = await runCli(["gc", "--scratch"], main);
  expect(dryCli.code, dryCli.stdout).toBe(0);
  expect(dryCli.stdout).toContain("dry run");
  expect(dryCli.stdout).toContain(`would pack ${endedDir}`);
  expect(dryCli.stdout).toContain("owner sess-ended");
  expect(dryCli.stdout).toContain("not in use");
  expect(dryCli.stdout).toContain(`kept ${activeDir}`);
  expect(dryCli.stdout).toContain(`kept ${keepDir}`);
  expect(dryCli.stdout).toContain("holds a KEEP file");
  expect(dryCli.stdout).toContain(`kept ${inUseDir}`);
  expect(dryCli.stdout).toContain("in use");
  expect(dryCli.stdout).toContain(`kept ${unknownDir}`);
  expect(dryCli.stdout).toContain("owner unknown");
  expect(dryCli.stdout).toContain(`kept ${liveWtScratch}`);
  expect(dryCli.stdout).toContain("worktree still exists");
  expect(dryCli.stdout).toContain(`would pack ${checkoutEnded}`);
  expect(dryCli.stdout).toContain(`kept ${checkoutUnknown}`);
  expect(existsSync(endedDir)).toBe(true);
  expect(existsSync(checkoutEnded)).toBe(true);

  // The biggest first.
  const order = [endedDir, checkoutEnded, unknownDir].map((dir) => dryCli.stdout.indexOf(dir));
  expect(order).toEqual(order.toSorted((a, b) => a - b));

  // Apply packs ONLY the two ended-session owned folders.
  const applyCli = await runCli(["gc", "--scratch", "--apply", "--json"], main);
  expect(applyCli.code, applyCli.stdout).toBe(0);
  const data = JSON.parse(applyCli.stdout).data;
  expect(data.removed).toEqual([]);
  expect(data.packing.left).toEqual([]);
  expect(data.packing.packed.map((entry: { path: string }) => entry.path)).toEqual([
    endedDir,
    checkoutEnded,
  ]);

  expect(existsSync(endedDir)).toBe(false);
  expect(existsSync(checkoutEnded)).toBe(false);
  // Every protected folder stays intact:
  expect(existsSync(activeDir)).toBe(true);
  expect(existsSync(keepDir)).toBe(true);
  expect(existsSync(inUseDir)).toBe(true);
  expect(existsSync(unknownDir)).toBe(true);
  expect(existsSync(liveWtScratch)).toBe(true);
  expect(existsSync(checkoutUnknown)).toBe(true);
});

test("Given a recently modified scratch folder whose live-session marker was just marked endedAt by a Stop hook, Then it is kept until idleMs elapses", () => {
  const { main } = setupRepo();
  const now = Date.now();
  const env = { ...process.env, PATH: process.env.PATH ?? "", WORKIT_STATE_DIR: stateDirPath };

  // Simulate a Turn-1 Stop hook setting endedAt on a shared-PID host (pid: null).
  claimLiveSession(
    main,
    { host: "claude_code", session: "sess-turn1", leads: ["sess-turn1"], pid: () => null },
    { now: new Date(now - 30_000) },
  );
  endLiveSession("sess-turn1", { state: stateDirPath, now: new Date(now - 5_000) });

  const scratch = path.join(stateDirPath, "scratch", "sessions", "sess-turn1");
  mkdirSync(scratch, { recursive: true });
  const artifact = path.join(scratch, "target.bin");
  writeFileSync(artifact, "live turn-1 build");
  writeScratchOwner(scratch, { session: "sess-turn1", now: now - 10_000 });

  // Immediately after Turn 1 Stop: MUST be kept!
  const rightAfterStop = sweepScratch(main, {
    apply: true,
    env,
    callerSession: "other-session",
    now,
    idleMs: 15 * 60_000,
  });
  expect(rightAfterStop.removed).toEqual([]);
  expect(rightAfterStop.entries).toHaveLength(1);
  expect(rightAfterStop.entries[0]).toMatchObject({
    action: "keep",
    ownerState: "active",
  });
  expect(existsSync(scratch)).toBe(true);

  // Once both endedAt and folder mtime are older than idleMs its session has ended; its file stays.
  const later = sweepScratch(main, {
    apply: true,
    env,
    callerSession: "other-session",
    now: now + 20 * 60_000,
    idleMs: 15 * 60_000,
  });
  expect(later.entries[0]).toMatchObject({ action: "keep", ownerState: "ended" });
  expect(existsSync(artifact)).toBe(true);
});

test("Given a process enters a scratch folder between initial scan and pre-delete TOCTOU re-check, Then the fresh snapshot keeps it", () => {
  const { main } = setupRepo();
  const now = Date.now();
  const env = { ...process.env, PATH: process.env.PATH ?? "", WORKIT_STATE_DIR: stateDirPath };

  const dir = path.join(stateDirPath, "scratch", "sessions", "sess-race");
  mkdirSync(dir, { recursive: true });
  writeScratchOwner(dir, { session: "sess-race", now: now - 2 * 3_600_000 });
  ageDir(path.join(dir, ".workit-owner.json"), 2 * 3_600_000, now);
  ageDir(dir, 2 * 3_600_000, now);

  let probeCalls = 0;
  cwdProbe.list = () => {
    probeCalls += 1;
    // Initial snapshot sees no process; pre-delete re-check sees a live process enter!
    return probeCalls === 1 ? [] : [{ pid: 4242, name: "cargo", cwd: dir }];
  };

  const report = sweepScratch(main, {
    apply: true,
    env,
    callerSession: "other-session",
    now,
  });
  expect(probeCalls).toBe(2);
  expect(report.removed).toEqual([]);
  expect(report.entries[0]).toMatchObject({ action: "keep", inUse: true });
  expect(existsSync(dir)).toBe(true);
});

test("Given a platform without /proc (cwdProbe.list returns null), Then sweepScratch marks processProbeLimited and reports use unknown", () => {
  const { main } = setupRepo();
  cwdProbe.list = () => null;
  const unknownDir = path.join(stateDirPath, "scratch", "proj", "mac-test");
  mkdirSync(unknownDir, { recursive: true });
  writeFileSync(path.join(unknownDir, "file.txt"), "hello");

  const report = sweepScratch(main, {
    apply: false,
    env: { ...process.env, PATH: process.env.PATH ?? "", WORKIT_STATE_DIR: stateDirPath },
    callerSession: "caller-session",
  });
  expect(report.processProbeLimited).toBe(true);
  expect(report.entries).toHaveLength(1);
  expect(report.entries[0].inUse).toBeNull();
  expect(report.notes.some((n) => n.includes("process-cwd probe unavailable"))).toBe(true);
});

/** A folder of a repository's slice that nobody used for `days`. */
const slept = (name: string, days: number, files: Record<string, string>) => {
  const dir = path.join(stateDirPath, "scratch", "proj", name);
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
    for (const one of [path.join(dir, file), path.dirname(path.join(dir, file))])
      ageDir(one, days * 86_400_000, Date.now());
  }
  ageDir(dir, days * 86_400_000, Date.now());
  return dir;
};

test("Given old notes, When they are packed, listed, searched and restored by command, Then each step names the folder and the next command", async () => {
  const { main } = setupRepo();
  const dir = slept("login-form", 9, {
    "findings.md": "# The lock is never released\n",
    "run.log": "one\nthe needle\n",
    "env/pyvenv.cfg": "home = /usr/bin\n",
  });
  const applied = await runCli(["gc", "--scratch", "--apply"], main);
  expect(applied.stdout).toContain(`packed ${dir} as proj/login-form`);
  expect(applied.stdout).toContain("left out: env, 1 files, 0.0 MB: a tool made it");
  expect(existsSync(dir)).toBe(false);

  const list = await runCli(["gc", "--packed"], main);
  expect(list.stdout).toContain("proj/login-form: packed ");
  expect(list.stdout).toContain("findings.md: # The lock is never released");
  expect(list.stdout).toContain("left out: env, 1 files");
  const found = await runCli(["gc", "--packed", "--find", "needle"], main);
  expect(found.stdout).toContain("run.log:2: the needle");
  expect((await runCli(["gc", "--packed", "--find"], main)).code).toBe(2);

  const back = await runCli(["gc", "--restore", "login-form"], main);
  expect(back.code, back.stdout).toBe(0);
  expect(back.stdout).toContain(`restored ${dir}`);
  expect(readFileSync(path.join(dir, "run.log"), "utf8")).toBe("one\nthe needle\n");
  const again = await runCli(["gc", "--restore", "login-form", "--json"], main);
  expect(JSON.parse(again.stdout)).toMatchObject({
    error: expect.stringContaining("there already"),
  });
});

test("Given notes of unknown work that were used today, Then only a person can end them, and that packs them at once", async () => {
  const { main } = setupRepo();
  const dir = slept("mystery", 0, { "a.md": "whose is this\n" });
  const markers = Object.keys(process.env).filter(
    (name) =>
      /^(?:CLAUDE|CODEX|OPENCODE|ANTIGRAVITY|T3CODE|CURSOR|PI_|GEMINI)/u.test(name) ||
      name === "AGENT" ||
      name === "AI_AGENT",
  );
  const saved = markers.map((name) => [name, process.env[name]] as const);
  for (const name of markers) delete process.env[name];
  try {
    process.env.OPENCODE = "1";
    const agent = await runCli(["gc", "--scratch", "--end", "mystery", "--json"], main);
    expect(agent.code).toBe(3);
    expect(JSON.parse(agent.stdout).unblock).toContain("workit gc --scratch --end mystery");
    expect(existsSync(dir)).toBe(true);
    delete process.env.OPENCODE;
    const person = await runCli(["gc", "--scratch", "--end", "mystery"], main);
    expect(person.stdout).toContain(`packed ${dir} as proj/mystery`);
    expect(existsSync(dir)).toBe(false);
  } finally {
    for (const [name, value] of saved) process.env[name] = value;
  }
});

test("Given old notes, When the automatic cleanup runs, Then it packs them and its one line says how to get them back", async () => {
  const { main } = setupRepo();
  const dir = slept("old", 9, { "a.md": "the findings\n" });
  const fresh = slept("new", 1, { "a.md": "still at work\n" });
  expect((await runCli(["gc", "--auto", "--force"], main)).code).toBe(0);
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  const notice = takeAutoGcNotice({ ...process.env, WORKIT_STATE_DIR: stateDirPath });
  expect(notice).toContain("packed 1 old scratch folder(s)");
  expect(notice).toContain("workit gc --restore <name>");
});

test("Given packed notes that a person ended over 400 days ago, When the automatic cleanup runs, Then it says so, and deletes them only a week after the person saw it", async () => {
  const { main } = setupRepo();
  slept("old", 9, { "a.md": "the findings\n" });
  const env = { ...process.env, WORKIT_STATE_DIR: stateDirPath };
  const auto = async () => (await runCli(["gc", "--auto", "--force"], main)).code;
  expect(await auto()).toBe(0);
  const index = path.join(stateDirPath, "old-notes", "proj", "old.json");
  const day = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const change = (more: object) =>
    writeFileSync(index, JSON.stringify({ ...JSON.parse(readFileSync(index, "utf8")), ...more }));
  change({ used: day(410), ended: day(410) });

  // Unread, it is there after every cleanup.
  expect([await auto(), await auto()]).toEqual([0, 0]);
  // A hook that hands the model its notices is not the person.
  takeAutoGcNotice(env);
  expect(await auto()).toBe(0);
  const line = oldNotesLine(env);
  expect(line.split("the old notes of proj/old")).toHaveLength(2);
  expect(JSON.parse(readFileSync(index, "utf8")).notice.seen).toBeUndefined();
  toldOldNotes(line);
  expect(await auto()).toBe(0);
  expect(oldNotesLine(env)).toBe("");
  const { notice: said } = JSON.parse(readFileSync(index, "utf8"));
  expect(said).toMatchObject({ what: "age", seen: expect.any(String) });
  change({ notice: { ...said, at: day(9), seen: day(8) } });
  expect(await auto()).toBe(0);
  expect(existsSync(index)).toBe(false);
});
