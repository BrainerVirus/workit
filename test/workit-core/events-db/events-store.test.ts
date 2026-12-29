// docs/specs/events-db.md: Workit's own events in `<state>/workit.db`, the
// hook-denial spool, and the check child's usage.
import { afterAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs, {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCheckCommand } from "@/packages/workit-core/src/checks";
import {
  DENY_HOSTS,
  DENY_SPOOL_DIR,
  DENY_SPOOL_FILE,
  denyRuleId,
  denySpoolDir,
  spoolDenial,
} from "@/packages/workit-core/src/hooks/deny-spool";
import {
  handoffSpoolDir,
  isHandoffText,
  spoolHandoffs,
} from "@/packages/workit-core/src/hooks/handoff-spool";
import {
  CODE_IDS,
  REASON_IDS,
  SUBCOMMAND_IDS,
  VERB_IDS,
  VERDICT_IDS,
  idOf,
} from "@/packages/workit-core/src/store/events/enums";
import {
  drainHandoffSpool,
  recordRun,
  repoOf,
  type RunEvent,
} from "@/packages/workit-core/src/store/events/record";
import { EVENTS_DB, openEventsStore } from "@/packages/workit-core/src/store/events/store";

setDefaultTimeout(30_000);

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const event = (cwd: string, extra: Partial<RunEvent> = {}): RunEvent => ({
  at: 1_765_000_000_000,
  durationMs: 12,
  verb: "grant",
  sub: "show",
  code: "ok",
  reason: null,
  exit: 0,
  cwd,
  ...extra,
});

const read = (state: string, sql: string) => {
  const db = new Database(path.join(state, EVENTS_DB));
  try {
    return db.query(sql).all() as Record<string, number | bigint | string | null>[];
  } finally {
    db.close();
  }
};

test("Given a fresh state dir, When a run is recorded, Then workit.db holds it as integers and the schema has no TEXT column outside meta and the CLI state table", () => {
  const state = tempDir("wk-events-");
  expect(recordRun(event(state), { WORKIT_STATE_DIR: state })).toBe(true);
  expect(
    read(state, "SELECT verb, sub, code, reason, handoff, exit, duration_ms FROM runs"),
  ).toEqual([
    {
      verb: VERB_IDS.indexOf("grant"),
      sub: SUBCOMMAND_IDS.indexOf("show"),
      code: CODE_IDS.indexOf("ok"),
      reason: 0,
      handoff: 0,
      exit: 0,
      duration_ms: 12,
    },
  ]);
  expect(existsSync(path.join(state, "threads.db"))).toBe(false);
  if (process.platform !== "win32")
    expect(Bun.file(path.join(state, EVENTS_DB)).size).toBeGreaterThan(0);
  const tables = read(state, "SELECT name FROM sqlite_master WHERE type = 'table'").map(
    (row) => row.name as string,
  );
  const text = tables.flatMap((table) =>
    read(state, `PRAGMA table_info(${table})`)
      .filter((column) => !["INTEGER", "REAL"].includes(String(column.type)))
      .map((column) => `${table}.${column.name}`),
  );
  // CLI state (docs/specs/events-db.md#cli-state): a session's failing verb and exit text.
  expect(text).toEqual(["meta.key", "meta.value", "last_failures.verb", "last_failures.text"]);
});

const metaOf = (state: string) =>
  Object.fromEntries(
    read(state, "SELECT key, value FROM meta WHERE key LIKE '%_version'").map((row) => [
      row.key,
      row.value,
    ]),
  );

test("Given workit.db at v1 as 2.44 wrote it (no compat_version), When this build opens it, Then it migrates to v4 with compat_version 1, since v2-v4 are additive", () => {
  const state = tempDir("wk-events-compat-");
  openEventsStore({ env: { WORKIT_STATE_DIR: state } }).close();
  expect(metaOf(state)).toEqual({ schema_version: "4", compat_version: "1" });
  const db = new Database(path.join(state, EVENTS_DB));
  db.exec("DROP TABLE agent_handoffs");
  db.exec("DELETE FROM meta WHERE key = 'handoffs_since'");
  db.exec("DROP INDEX hook_denials_dedup_key");
  db.exec("ALTER TABLE hook_denials DROP COLUMN dedup_key");
  db.exec("DROP TABLE last_failures");
  db.exec("DELETE FROM meta WHERE key = 'compat_version'");
  db.exec("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
  db.close();

  openEventsStore({ env: { WORKIT_STATE_DIR: state } }).close();
  expect(metaOf(state)).toEqual({ schema_version: "4", compat_version: "1" });
});

test("Given workit.db at a newer schema v5 whose compat_version is 1, When a run is recorded, Then it lands and schema_version stays 5", () => {
  const state = tempDir("wk-events-newer-");
  openEventsStore({ env: { WORKIT_STATE_DIR: state } }).close();
  const db = new Database(path.join(state, EVENTS_DB));
  db.exec("CREATE TABLE future (n INTEGER) STRICT");
  db.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
  db.close();

  expect(recordRun(event(state), { WORKIT_STATE_DIR: state })).toBe(true);
  expect(read(state, "SELECT count(*) AS n FROM runs")).toEqual([{ n: 1 }]);
  expect(metaOf(state)).toEqual({ schema_version: "5", compat_version: "1" });
});

test("Given unknown tokens, When they map to ids, Then each is the list's other id and never text", () => {
  expect(idOf(VERB_IDS, "no-such-verb")).toBe(1);
  expect(idOf(REASON_IDS, "WORKIT-CANARY-7f3a9c")).toBe(1);
  expect(idOf(CODE_IDS, null)).toBe(0);
  expect(idOf(VERDICT_IDS, "verified")).toBe(VERDICT_IDS.indexOf("verified"));
});

test("Given a refusal whose reason only the user can clear, When it is recorded, Then the hand-off flag is 1, and 0 for any other reason", () => {
  const state = tempDir("wk-events-handoff-");
  const env = { WORKIT_STATE_DIR: state };
  recordRun(event(state, { code: "blocked", reason: "grant_required", exit: 3 }), env);
  recordRun(event(state, { code: "blocked", reason: "ci_red", exit: 3 }), env);
  expect(read(state, "SELECT reason, handoff FROM runs ORDER BY id")).toEqual([
    { reason: REASON_IDS.indexOf("grant_required"), handoff: 1 },
    { reason: REASON_IDS.indexOf("ci_red"), handoff: 0 },
  ]);
});

test("Given a checkout and a worktree of one repository, When runs are recorded there, Then both carry the same keyed repo hash and their own branch hash", () => {
  const state = tempDir("wk-events-repo-");
  const root = tempDir("wk-events-checkout-");
  mkdirSync(path.join(root, ".git", "worktrees", "wt"), { recursive: true });
  writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  const worktree = path.join(tempDir("wk-events-wt-"), "wt");
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  const linked = path.join(root, ".git", "worktrees", "wt");
  writeFileSync(path.join(worktree, ".git"), `gitdir: ${linked}\n`);
  writeFileSync(path.join(linked, "commondir"), "../..\n");
  writeFileSync(path.join(linked, "HEAD"), "ref: refs/heads/feature/x\n");

  expect(repoOf(path.join(worktree, "src"))).toEqual({
    repo: path.join(root, ".git"),
    branch: "feature/x",
  });
  expect(repoOf(root)).toEqual({ repo: path.join(root, ".git"), branch: "main" });
  const env = { WORKIT_STATE_DIR: state };
  recordRun(event(root), env);
  recordRun(event(path.join(worktree, "src")), env);
  const db = new Database(path.join(state, EVENTS_DB), { safeIntegers: true });
  try {
    const salt = db.query("SELECT value FROM meta WHERE key = 'hash_salt'").get() as {
      value: string;
    };
    const hash = (value: string) =>
      createHmac("sha256", Buffer.from(salt.value, "hex")).update(value).digest().readBigInt64BE(0);
    expect(db.query("SELECT repo, branch FROM runs ORDER BY id").all()).toEqual([
      { repo: hash(path.join(root, ".git")), branch: hash("main") },
      { repo: hash(path.join(root, ".git")), branch: hash("feature/x") },
    ]);
  } finally {
    db.close();
  }
});

test("Given another connection holds workit.db's write lock, When a run is recorded, Then it gives up and writes nothing (the CLI test bounds the time a verb loses)", () => {
  const state = tempDir("wk-events-busy-");
  const env = { WORKIT_STATE_DIR: state };
  expect(recordRun(event(state), env)).toBe(true);
  const holder = new Database(path.join(state, EVENTS_DB));
  holder.exec("BEGIN IMMEDIATE");
  try {
    expect(recordRun(event(state), env)).toBe(false);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
  expect(read(state, "SELECT count(*) AS n FROM runs")).toEqual([{ n: 1 }]);
});

// Each host's PreToolUse payload for `command`.
const PAYLOADS: [string, (cwd: string, command: string) => unknown][] = [
  [
    "claude_code",
    (cwd, command) => ({
      hook_event_name: "PreToolUse",
      session_id: "session-1",
      cwd,
      transcript_path: null,
      permission_mode: "default",
      tool_name: "Bash",
      tool_input: { command },
      tool_use_id: "toolu_1",
    }),
  ],
  [
    "codex_cli",
    (cwd, command) => ({
      session_id: "session-1",
      cwd,
      model: "test",
      permission_mode: "default",
      transcript_path: null,
      hook_event_name: "PreToolUse",
      turn_id: "turn-1",
      tool_use_id: "tool-1",
      tool_name: "bash",
      tool_input: { command },
    }),
  ],
];

const DENIED = "cd /tmp && workit pr status || git push";

const REPO = path.resolve(import.meta.dir, "../../..");
const CLAUDE = path.join(REPO, "packages/workit-claude-code");
const CODEX = path.join(REPO, "packages/workit-codex");
/** The host package built into a temp dir, laid out as its hooks.json runs it. */
const installed = (source: string, parts: string[]): string => {
  const dir = tempDir("wk-events-installed-");
  for (const part of ["package.json", ...parts])
    cpSync(path.join(source, part), path.join(dir, part), { recursive: true });
  const built = spawnSync(process.execPath, [path.join(source, "scripts/build.ts"), dir], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  expect(built.status, built.stderr).toBe(0);
  return dir;
};
/** What each host runs: from this checkout (a local pin) and from an installed package. */
const HOST_ENTRIES: Record<string, Record<"source" | "installed", () => string[]>> = {
  claude_code: {
    source: () => ["node", path.join(CLAUDE, "bin/workit-hook.mjs")],
    installed: () => ["node", path.join(installed(CLAUDE, ["bin"]), "bin/workit-hook.mjs")],
  },
  codex_cli: {
    source: () => [process.execPath, path.join(CODEX, "hooks/launcher.ts")],
    installed: () => ["node", path.join(installed(CODEX, []), "dist/workit-hook.js")],
  },
};
const spoolLines = (state: string): string[] => {
  const dir = path.join(state, DENY_SPOOL_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith(".") && name.endsWith(".jsonl"))
    .toSorted()
    .flatMap((name) => readFileSync(path.join(dir, name), "utf8").split("\n").filter(Boolean));
};

test.each(
  PAYLOADS.flatMap(([host, payload]) =>
    (["source", "installed"] as const).map((layout) => [host, layout, payload] as const),
  ),
)(
  "Given the real %s hook entry (%s), When the host pipes it a payload it denies, Then one numeric spool line is appended; an allow appends nothing",
  (host, layout, payload) => {
    const state = tempDir("wk-events-spool-");
    const cwd = tempDir("wk-events-spool-cwd-");
    const [bin, ...args] = HOST_ENTRIES[host][layout]();
    const hook = (command: string): string => {
      const run = spawnSync(bin, args, {
        cwd,
        env: { ...process.env, WORKIT_STATE_DIR: state },
        input: JSON.stringify(payload(cwd, command)),
        encoding: "utf8",
        timeout: 20_000,
      });
      expect(run.status, run.stderr).toBe(0);
      return run.stdout;
    };

    hook("git status");
    expect(spoolLines(state)).toEqual([]);

    const before = Date.now();
    expect(hook(DENIED)).toContain("Run one workit verb per call");
    const lines = spoolLines(state);
    expect(lines).toHaveLength(1);
    const [at, hostId, rule] = lines[0].split(" ").map(Number);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(hostId).toBe((DENY_HOSTS as readonly string[]).indexOf(host));
    expect(rule).toBe(denyRuleId("Run one workit verb per call"));
    expect(rule).toBeGreaterThan(0);
    expect(lines[0]).toMatch(/^\d+ \d+ \d+$/u);
  },
);

test("Given a script that imports dispatchHook and feeds it payloads each host would deny, When it runs, Then it gets the denials and the state dir holds no spool line and no hook-run stamp", () => {
  const state = tempDir("wk-events-probe-state-");
  const cwd = tempDir("wk-events-probe-");
  const script = path.join(cwd, "probe.ts");
  const hooks = path.join(REPO, "packages/workit-core/src/hooks/index.ts");
  writeFileSync(
    script,
    `import { claudeCodeAdapter, codexAdapter, dispatchHook } from ${JSON.stringify(hooks)};
const [claude, codex] = ${JSON.stringify(PAYLOADS.map(([, payload]) => payload(cwd, DENIED)))};
for (const env of [{}, process.env])
  for (const out of [dispatchHook(claudeCodeAdapter, claude, env), dispatchHook(codexAdapter, codex, env)])
    console.log(JSON.stringify(out.json));
`,
  );
  const run = spawnSync(process.execPath, [script], {
    cwd,
    env: { ...process.env, WORKIT_STATE_DIR: state },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
  });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout.match(/Run one workit verb per call/gu)).toHaveLength(4);
  expect(spoolLines(state)).toEqual([]);
  expect(existsSync(path.join(state, "hook-runs"))).toBe(false);
});

test("Given spooled hook denials, When the next run is recorded, Then they move into workit.db and the spool is gone; a failed write leaves them for the run after", () => {
  const state = tempDir("wk-events-drain-");
  const env = { WORKIT_STATE_DIR: state };
  const spool = path.join(state, DENY_SPOOL_FILE);
  expect(recordRun(event(state), env)).toBe(true);

  writeFileSync(spool, "1765000000001 1 12\n1765000000002 5 3\nnot a line\n");
  const holder = new Database(path.join(state, EVENTS_DB));
  holder.exec("BEGIN IMMEDIATE");
  try {
    expect(recordRun(event(state), env)).toBe(false);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
  expect(readFileSync(spool, "utf8")).toContain("1765000000002 5 3");

  expect(recordRun(event(state), env)).toBe(true);
  expect(existsSync(spool)).toBe(false);
  expect(read(state, "SELECT at, host, rule FROM hook_denials ORDER BY at")).toEqual([
    { at: 1_765_000_000_001, host: 1, rule: 12 },
    { at: 1_765_000_000_002, host: 5, rule: 3 },
  ]);
  expect(readdirSync(state).filter((name) => name.startsWith(DENY_SPOOL_FILE))).toEqual([]);
});

/** A pid no process holds: a child that already ended. */
const deadPid = (): number => {
  const child = spawnSync(process.execPath, ["-e", ""], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20_000,
  });
  return child.pid;
};

test("Given a spool a run took and was killed before committing (its pid is gone), When the next run is recorded, Then its lines land in hook_denials once and the file is gone; a live taker's file is left alone", () => {
  const state = tempDir("wk-events-orphan-");
  const env = { WORKIT_STATE_DIR: state };
  expect(recordRun(event(state), env)).toBe(true);
  const dead = path.join(state, `${DENY_SPOOL_FILE}.${deadPid()}`);
  const live = path.join(state, `${DENY_SPOOL_FILE}.${process.ppid}`);
  writeFileSync(dead, "1765000000011 1 4\n1765000000012 2 5\n");
  writeFileSync(live, "1765000000021 1 6\n");
  writeFileSync(path.join(state, DENY_SPOOL_FILE), "1765000000031 3 7\n");

  expect(recordRun(event(state), env)).toBe(true);
  expect(recordRun(event(state), env)).toBe(true);
  expect(read(state, "SELECT at, host, rule FROM hook_denials ORDER BY at")).toEqual([
    { at: 1_765_000_000_011, host: 1, rule: 4 },
    { at: 1_765_000_000_012, host: 2, rule: 5 },
    { at: 1_765_000_000_031, host: 3, rule: 7 },
  ]);
  expect(readdirSync(state).filter((name) => name.startsWith(DENY_SPOOL_FILE))).toEqual([
    path.basename(live),
  ]);
  expect(readFileSync(live, "utf8")).toBe("1765000000021 1 6\n");
});

test("Given a committed drain whose taken spool cannot be removed, When the drain ends, Then the file is left empty and a later run adds nothing from it", () => {
  const state = tempDir("wk-events-stuck-");
  const env = { WORKIT_STATE_DIR: state };
  expect(recordRun(event(state), env)).toBe(true);
  writeFileSync(path.join(state, DENY_SPOOL_FILE), "1765000000041 1 8\n");
  const rm = fs.rmSync;
  const stuck = spyOn(fs, "rmSync").mockImplementation((file, options) => {
    if (String(file).includes(`${DENY_SPOOL_FILE}.`)) throw new Error("EBUSY: cannot remove");
    rm(file, options);
  });
  try {
    expect(recordRun(event(state), env)).toBe(true);
  } finally {
    stuck.mockRestore();
  }
  const left = readdirSync(state).filter((name) => name.startsWith(DENY_SPOOL_FILE));
  expect(left).toHaveLength(1);
  expect(readFileSync(path.join(state, left[0] ?? ""), "utf8")).toBe("");

  expect(recordRun(event(state), env)).toBe(true);
  expect(read(state, "SELECT at, host, rule FROM hook_denials")).toEqual([
    { at: 1_765_000_000_041, host: 1, rule: 8 },
  ]);
});

test.skipIf(process.platform !== "linux")(
  "Given a check command that works for a while, When it ends, Then its run carries CPU ms and peak RSS of its process tree and leaves its usage for the event write",
  async () => {
    // Works by CPU time, not by the clock: a loaded runner gives a process less of it.
    const script =
      "const keep = Buffer.alloc(64 * 1024 * 1024, 1); let n = 0; while (process.cpuUsage().user < 600_000) n += keep[n % keep.length]; console.log(n > 0);";
    const slot = Symbol.for("workit.checkUsage");
    (globalThis as Record<symbol, unknown>)[slot] = [];
    const run = await runCheckCommand([process.execPath, "-e", script], {
      cwd: tempDir("wk-events-check-"),
    });
    expect(run.exitCode).toBe(0);
    expect(run.cpuMs).toBeGreaterThanOrEqual(300);
    expect(run.maxRssKb).toBeGreaterThanOrEqual(64 * 1024);
    expect((globalThis as Record<symbol, unknown>)[slot]).toEqual([
      {
        name: null,
        exitCode: 0,
        durationMs: run.durationMs,
        cpuMs: run.cpuMs,
        maxRssKb: run.maxRssKb,
      },
    ]);
    (globalThis as Record<symbol, unknown>)[slot] = [];
  },
);

test("Given a caller passing a partial env with no WORKIT_STATE_DIR but its own HOME, When a deny is spooled, Then the line lands in this process's state dir, never under that HOME", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "wk-spool-home-"));
  const state = mkdtempSync(path.join(os.tmpdir(), "wk-spool-state-"));
  const saved = process.env.WORKIT_STATE_DIR;
  process.env.WORKIT_STATE_DIR = state;
  try {
    spoolDenial("claude_code", "workit exit-pipe: piping", { HOME: home });
    spoolDenial("claude_code", "workit exit-pipe: piping", {});
    expect(spoolLines(state)).toHaveLength(2);
    expect(existsSync(path.join(home, ".local", "state", "workit", DENY_SPOOL_DIR))).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.WORKIT_STATE_DIR;
    else process.env.WORKIT_STATE_DIR = saved;
    rmSync(home, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

test("Given per-burst O_EXCL spool files, When COMMIT fails (SQLITE_BUSY) or a crash skips unlink after COMMIT, Then zero denials are dropped and zero duplicates land", () => {
  const state = tempDir("wk-events-burst-crash-");
  const env = { WORKIT_STATE_DIR: state };
  expect(recordRun(event(state), env)).toBe(true);

  spoolDenial("claude_code", "workit exit-pipe: piping", env, 1_765_000_001_001);
  spoolDenial("opencode", "branch_policy_denied: main", env, 1_765_000_001_002);
  const dir = denySpoolDir(env);
  const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  expect(files).toHaveLength(2);
  if (process.platform !== "win32")
    for (const name of files) expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);

  // 1. SQLITE_BUSY before COMMIT: burst files remain untouched on disk.
  const holder = new Database(path.join(state, EVENTS_DB));
  holder.exec("BEGIN IMMEDIATE");
  try {
    expect(recordRun(event(state), env)).toBe(false);
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
  expect(readdirSync(dir).filter((name) => name.endsWith(".jsonl"))).toHaveLength(2);

  // 2. Crash after COMMIT before unlink: files remain on disk after run 1, then
  //    run 2 re-reads them and INSERT OR IGNORE inserts 0 duplicates and unlinks them.
  const realRm = fs.rmSync;
  const failUnlink = spyOn(fs, "rmSync").mockImplementation((target, options) => {
    if (String(target).startsWith(dir) && String(target).endsWith(".jsonl"))
      throw new Error("simulated crash before unlink");
    realRm(target, options);
  });
  try {
    expect(recordRun(event(state), env)).toBe(true);
  } finally {
    failUnlink.mockRestore();
  }
  expect(readdirSync(dir).filter((name) => name.endsWith(".jsonl"))).toHaveLength(2);
  expect(read(state, "SELECT at, host, rule FROM hook_denials ORDER BY at")).toEqual([
    {
      at: 1_765_000_001_001,
      host: DENY_HOSTS.indexOf("claude_code"),
      rule: denyRuleId("workit exit-pipe: piping"),
    },
    {
      at: 1_765_000_001_002,
      host: DENY_HOSTS.indexOf("opencode"),
      rule: denyRuleId("branch_policy_denied: main"),
    },
  ]);

  // Run 2 drains again: INSERT OR IGNORE produces 0 duplicates and removes the files.
  expect(recordRun(event(state), env)).toBe(true);
  expect(readdirSync(dir).filter((name) => name.endsWith(".jsonl"))).toEqual([]);
  expect(read(state, "SELECT at, host, rule FROM hook_denials ORDER BY at")).toEqual([
    {
      at: 1_765_000_001_001,
      host: DENY_HOSTS.indexOf("claude_code"),
      rule: denyRuleId("workit exit-pipe: piping"),
    },
    {
      at: 1_765_000_001_002,
      host: DENY_HOSTS.indexOf("opencode"),
      rule: denyRuleId("branch_policy_denied: main"),
    },
  ]);
});

test("Given concurrent spool writers and drainers across child processes, When all finish and a final drain runs, Then every denial lands exactly once with no leftover spool files", async () => {
  const state = tempDir("wk-events-burst-race-");
  const env = { WORKIT_STATE_DIR: state };
  expect(recordRun(event(state), env)).toBe(true);

  const spoolMod = path.join(REPO, "packages/workit-core/src/hooks/deny-spool.ts");
  const recordMod = path.join(REPO, "packages/workit-core/src/store/events/record.ts");
  const script = `
import { spoolDenial } from ${JSON.stringify(spoolMod)};
import { recordRun } from ${JSON.stringify(recordMod)};
const [role, dir, baseTs, count] = process.argv.slice(2);
const env = { WORKIT_STATE_DIR: dir };
if (role === "writer") {
  for (let i = 0; i < Number(count); i++) {
    spoolDenial("claude_code", "workit exit-pipe: piping", env, Number(baseTs) + i);
  }
} else {
  for (let i = 0; i < Number(count); i++) {
    recordRun({ at: Number(baseTs) + i, durationMs: 1, verb: "grant", sub: "show", code: "ok", reason: null, exit: 0, cwd: dir }, env);
  }
}
`;
  const workerFile = path.join(state, "race-worker.ts");
  writeFileSync(workerFile, script);

  const spawnWorker = (args: string[]) =>
    new Promise<number>((resolve, reject) => {
      const proc = Bun.spawn([process.execPath, workerFile, ...args], {
        env: { ...process.env, PATH: process.env.PATH ?? "", WORKIT_STATE_DIR: state },
        stdout: "ignore",
        stderr: "pipe",
      });
      proc.exited.then(resolve, reject);
    });

  const perWriter = 25;
  const codes = await Promise.all([
    spawnWorker(["writer", state, "1765000100000", String(perWriter)]),
    spawnWorker(["writer", state, "1765000200000", String(perWriter)]),
    spawnWorker(["drainer", state, "1765000300000", "15"]),
    spawnWorker(["drainer", state, "1765000400000", "15"]),
  ]);
  expect(codes).toEqual([0, 0, 0, 0]);

  // Final drain sweeps any burst files written after the last racing drainer finished.
  expect(recordRun(event(state), env)).toBe(true);
  const remaining = existsSync(denySpoolDir(env))
    ? readdirSync(denySpoolDir(env)).filter((name) => name.endsWith(".jsonl"))
    : [];
  expect(remaining).toEqual([]);
  const rows = read(state, "SELECT at FROM hook_denials ORDER BY at");
  expect(rows).toHaveLength(perWriter * 2);
  expect(new Set(rows.map((r) => r.at)).size).toBe(perWriter * 2);
});

test("Given spooled OpenCode hand-offs including duplicate plugin deliveries and a crash before unlink, When drained into workit.db, Then each unique event lands once and neither raw session ids nor text appear on disk", () => {
  const state = tempDir("wk-events-handoff-spool-");
  const env = { WORKIT_STATE_DIR: state };
  const secretSession = "ses-WORKIT-CANARY-7f3a9c";
  expect(isHandoffText("Please run `workit grant set x merge=true` in your own terminal.")).toBe(
    true,
  );
  expect(isHandoffText("All tests passed.")).toBe(false);
  expect(isHandoffText("<workit-note>please run this</workit-note>")).toBe(false);

  // Two plugin instances spool the same event, plus a second distinct event.
  spoolHandoffs("opencode", secretSession, [{ at: 1_765_000_010_000, key: "msg:m1:0" }], env);
  spoolHandoffs("opencode", secretSession, [{ at: 1_765_000_010_000, key: "msg:m1:0" }], env);
  spoolHandoffs("opencode", secretSession, [{ at: 1_765_000_020_000, key: "msg:m2:0" }], env);

  const dir = handoffSpoolDir(env);
  const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  expect(files).toHaveLength(3);
  for (const name of files)
    expect(readFileSync(path.join(dir, name), "utf8")).not.toContain("WORKIT-CANARY-7f3a9c");

  // Simulate crash before unlink on the first drain, then re-drain cleanly.
  const store = openEventsStore({ env });
  try {
    const realRm = fs.rmSync;
    const failUnlink = spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target).startsWith(dir) && String(target).endsWith(".jsonl"))
        throw new Error("simulated crash before unlink");
      realRm(target, options);
    });
    try {
      drainHandoffSpool(store, env);
    } finally {
      failUnlink.mockRestore();
    }
    expect(readdirSync(dir).filter((name) => name.endsWith(".jsonl"))).toHaveLength(3);
    drainHandoffSpool(store, env);
    expect(readdirSync(dir).filter((name) => name.endsWith(".jsonl"))).toEqual([]);
  } finally {
    store.close();
  }

  expect(read(state, "SELECT at, host FROM agent_handoffs ORDER BY at")).toEqual([
    { at: 1_765_000_010_000, host: DENY_HOSTS.indexOf("opencode") },
    { at: 1_765_000_020_000, host: DENY_HOSTS.indexOf("opencode") },
  ]);
  expect(readFileSync(path.join(state, EVENTS_DB)).includes("WORKIT-CANARY-7f3a9c")).toBe(false);
});
