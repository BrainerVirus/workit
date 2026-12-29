// docs/specs/events-db.md: the CLI writes one run row to `<state>/workit.db`
// after main() returns, drains the hook-denial spool, and records check
// usage; numbers and keyed hashes only, best effort.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main, recordRunEvent } from "@/packages/workit-cli/src/main";
import { emit, ok, type Io } from "@/packages/workit-cli/src/output";
import { VERBS } from "@/packages/workit-cli/src/verbs/registry";
import { DENY_SPOOL_FILE } from "@/packages/workit-core/src/hooks/deny-spool";
import {
  CODE_IDS,
  REASON_IDS,
  SUBCOMMAND_IDS,
  VERB_IDS,
  VERDICT_IDS,
} from "@/packages/workit-core/src/store/events/enums";
import { EVENTS_DB } from "@/packages/workit-core/src/store/events/store";
import { useConfigHome, type ConfigHome } from "../shared/grant-home";
import { makeRemoteRepo, type RemoteRepo } from "../shared/helpers/git-remote";
import { spawnHeavyTimeout } from "../shared/timeouts";

setDefaultTimeout(spawnHeavyTimeout() * 2);

const BUN = process.execPath;
const MAIN = path.resolve(import.meta.dir, "../../packages/workit-cli/src/main.ts");
const CANARY = "WORKIT-CANARY-7f3a9c";

const dirs: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
let configHome: ConfigHome;
const repos: RemoteRepo[] = [];
beforeAll(() => {
  configHome = useConfigHome("wk-events-config-");
});
afterAll(() => {
  configHome.restore();
  for (const repo of repos.splice(0)) repo.cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const envFor = (state: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKIT_SESSION_ID: "s-events",
    WORKIT_WORKSPACE_ROOT: "",
    WORKIT_STATE_DIR: state,
    WORKIT_CONFIG_DIR: temp("wk-events-cfg-"),
    WORKIT_LEASE: "",
    ...extra,
  };
  for (const key of ["CLAUDECODE", "OPENCODE", "OPENCODE_SESSION_ID"]) delete env[key];
  return env;
};

/** The real CLI process: its import.meta.main block is what writes workit.db. */
const cli = (argv: string[], env: NodeJS.ProcessEnv, withMain = true) =>
  new Promise<{ code: number | null; stdout: string; stderr: string; ms: number }>((resolve) => {
    const began = performance.now();
    const child = spawn(BUN, withMain ? [MAIN, ...argv] : argv, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => void (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => void (stderr += String(chunk)));
    const killer = setTimeout(() => child.kill("SIGKILL"), spawnHeavyTimeout());
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr, ms: performance.now() - began });
    });
  });

const rows = (state: string, sql: string) => {
  const db = new Database(path.join(state, EVENTS_DB), { safeIntegers: true });
  try {
    return db.query(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
};

const keyedHash = (state: string, value: string): bigint => {
  const [salt] = rows(state, "SELECT value FROM meta WHERE key = 'hash_salt'") as {
    value: string;
  }[];
  return createHmac("sha256", Buffer.from(salt.value, "hex"))
    .update(value)
    .digest()
    .readBigInt64BE(0);
};

const n = (value: number) => BigInt(value);

test("Given every verb and subcommand the registry routes, When they map to ids, Then each has its own id, not none or other", () => {
  const missing = VERBS.flatMap((entry) => [
    ...((VERB_IDS as readonly string[]).indexOf(entry.name) < 2 ? [entry.name] : []),
    ...(entry.subcommands ?? [])
      .filter((sub) => (SUBCOMMAND_IDS as readonly string[]).indexOf(sub.name) < 2)
      .map((sub) => `${entry.name} ${sub.name}`),
  ]);
  expect(missing).toEqual([]);
});

test("Given a fresh state dir and a spooled hook denial, When `workit grant show --json` runs, Then workit.db holds its run row and the denial, the spool is gone, and threads.db is not created", async () => {
  const state = temp("wk-events-state-");
  writeFileSync(path.join(state, DENY_SPOOL_FILE), "1765000000000 1 13\n");
  const result = await cli(
    ["grant", "show", "--json", "--cwd", temp("wk-events-cwd-")],
    envFor(state),
  );
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, code: "ok" });
  expect(rows(state, "SELECT verb, sub, code, reason, handoff, exit FROM runs")).toEqual([
    {
      verb: n(VERB_IDS.indexOf("grant")),
      sub: n(SUBCOMMAND_IDS.indexOf("show")),
      code: n(CODE_IDS.indexOf("ok")),
      reason: 0n,
      handoff: 0n,
      exit: 0n,
    },
  ]);
  expect(rows(state, "SELECT at, host, rule FROM hook_denials")).toEqual([
    { at: 1_765_000_000_000n, host: 1n, rule: 13n },
  ]);
  expect(existsSync(path.join(state, DENY_SPOOL_FILE))).toBe(false);
  expect(existsSync(path.join(state, "threads.db"))).toBe(false);
});

test("Given a verb that calls process.exit inside main, When the process exits, Then exactly one run row is written with that exit code", async () => {
  // #1061: the run row used to be written only after main() returned.
  const state = temp("wk-events-exit-");
  const preload = path.join(temp("wk-events-preload-"), "exit-verb.ts");
  const registry = path.resolve(import.meta.dir, "../../packages/workit-cli/src/verbs/registry.ts");
  writeFileSync(
    preload,
    `import { VERBS } from ${JSON.stringify(registry)};
const grant = VERBS.find((entry) => entry.name === "grant");
if (!grant) throw new Error("no grant verb");
grant.load = async () => ({ run: async () => process.exit(5) });
`,
  );
  const result = await cli(
    ["--preload", preload, MAIN, "grant", "show", "--json", "--cwd", temp("wk-events-cwd-")],
    envFor(state),
    false,
  );
  expect(result.code).toBe(5);
  expect(rows(state, "SELECT verb, sub, exit FROM runs")).toEqual([
    { verb: n(VERB_IDS.indexOf("grant")), sub: n(SUBCOMMAND_IDS.indexOf("show")), exit: 5n },
  ]);
});

test("Given a push refused with data.reason grant_required, When its run is recorded, Then the row carries grant_required and the hand-off flag", async () => {
  writeFileSync(
    path.join(configHome.configDir, "config.json"),
    JSON.stringify({ branchPolicy: { preset: "github-flow" } }),
  );
  const repo = makeRemoteRepo();
  repos.push(repo);
  writeFileSync(
    path.join(configHome.configDir, "workspaces.json"),
    JSON.stringify({
      workspaces: [
        {
          name: "w",
          glob: `${repo.root.replaceAll("\\", "/")}/**`,
          vcs: { provider: "github" },
          autonomy: { push: false },
        },
      ],
    }),
  );
  repo.git("switch", "-q", "-c", "feature/a");
  repo.write("a.txt", "a\n");
  repo.git("add", "a.txt");
  repo.git("commit", "-q", "-m", "feat: a");
  let stdout = "";
  const io: Partial<Io> = {
    cwd: repo.cwd,
    env: { ...process.env, WORKIT_SESSION_ID: "s-events" },
    stdout: (text) => void (stdout += text),
    stderr: () => {},
  };
  const argv = ["git", "push", "--json"];
  const code = await main(argv, io);
  expect(code).toBe(3);
  expect(JSON.parse(stdout)).toMatchObject({ code: "blocked", data: { reason: "grant_required" } });

  const state = temp("wk-events-handoff-");
  const recorded = await recordRunEvent(argv, code, {
    at: Date.now(),
    durationMs: 5,
    cwd: repo.cwd,
    env: { WORKIT_STATE_DIR: state },
  });
  expect(recorded).toBe(true);
  expect(rows(state, "SELECT verb, sub, code, reason, handoff, exit FROM runs")).toEqual([
    {
      verb: n(VERB_IDS.indexOf("git")),
      sub: n(SUBCOMMAND_IDS.indexOf("push")),
      code: n(CODE_IDS.indexOf("blocked")),
      reason: n(REASON_IDS.indexOf("grant_required")),
      handoff: 1n,
      exit: 3n,
    },
  ]);
});

test("Given a recorded verdict, When its run is recorded, Then a verdict row carries its result id", async () => {
  emit(
    { json: true, cwd: "/", env: {}, stdout: () => {}, stderr: () => {} },
    ok({ result: "tests-verified" }),
  );
  const state = temp("wk-events-verdict-");
  const cwd = temp("wk-events-verdict-cwd-");
  await recordRunEvent(["ledger", "verdict", "tests-verified", "--kind", "x"], 0, {
    at: Date.now(),
    durationMs: 5,
    cwd,
    env: { WORKIT_STATE_DIR: state },
  });
  expect(rows(state, "SELECT result FROM verdicts")).toEqual([
    { result: n(VERDICT_IDS.indexOf("tests-verified")) },
  ]);
});

test("Given argv, env and an error carrying a canary and a repo path, When the runs are recorded, Then neither appears in the bytes of workit.db, -wal or -shm", async () => {
  const state = temp("wk-events-canary-state-");
  const repo = path.join(temp("wk-events-canary-"), `repo-${CANARY}`);
  mkdirSync(repo);
  spawnSync("git", ["init", "-q", "-b", `feature/${CANARY}`], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: spawnHeavyTimeout(),
  });
  const env = envFor(state, { WORKIT_CANARY_SECRET: CANARY });
  const unknown = await cli([CANARY, "--cwd", repo], env);
  expect(unknown.stderr).toContain(CANARY);
  await cli(["grant", "show", "--json", "--cwd", repo, `--note=${CANARY}`], env);
  await cli(
    ["check", "--name", CANARY, "--cwd", repo, "--", BUN, "-e", `console.log("${CANARY}")`],
    env,
  );
  expect(rows(state, "SELECT count(*) AS n FROM runs")).toEqual([{ n: 3n }]);
  expect(rows(state, "SELECT count(*) AS n FROM checks")).toEqual([{ n: 1n }]);
  // Keep a connection open so SQLite leaves -wal and -shm in place for the read.
  const open = new Database(path.join(state, EVENTS_DB));
  try {
    open.query("SELECT count(*) FROM runs").get();
    const files = [EVENTS_DB, `${EVENTS_DB}-wal`, `${EVENTS_DB}-shm`]
      .map((name) => path.join(state, name))
      .filter((file) => existsSync(file));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const bytes = readFileSync(file).toString("latin1");
      for (const needle of [CANARY, repo, path.basename(path.dirname(repo)), "feature/"])
        expect({ file, found: bytes.includes(needle) }).toEqual({ file, found: false });
    }
  } finally {
    open.close();
  }
});

test("Given workit.db is locked by another writer, When a verb runs, Then it exits with its normal code and output within its normal time plus ~100 ms, and writes no row", async () => {
  const state = temp("wk-events-locked-");
  const env = envFor(state);
  const cwd = temp("wk-events-locked-cwd-");
  const argv = ["grant", "show", "--json", "--cwd", cwd];
  await cli(argv, env);
  const free = [await cli(argv, env), await cli(argv, env)];
  const baseline = Math.min(...free.map((run) => run.ms));
  const holder = new Database(path.join(state, EVENTS_DB));
  holder.exec("BEGIN IMMEDIATE");
  const locked: Awaited<ReturnType<typeof cli>>[] = [];
  try {
    for (let nth = 0; nth < 3; nth++) locked.push(await cli(argv, env));
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
  for (const run of locked) {
    expect(run.code).toBe(0);
    expect(run.stdout).toBe(free[0].stdout);
    expect(run.stderr).toBe(free[0].stderr);
  }
  // ~100 ms over the fastest free run. A wait for the lock slows every run, a
  // loaded machine only some, so the fastest locked run is compared.
  expect(Math.min(...locked.map((run) => run.ms)) - baseline).toBeLessThan(400);
  expect(rows(state, "SELECT count(*) AS n FROM runs")).toEqual([{ n: 3n }]);
});

test("Given `workit check <name>` runs a configured check, When it ends, Then a check row holds its duration, CPU ms and max RSS with the name as a keyed hash", async () => {
  const root = temp("wk-events-check-");
  spawnSync("git", ["init", "-q", "-b", "feature/events"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: spawnHeavyTimeout(),
  });
  mkdirSync(path.join(root, ".workit"));
  // Burn CPU time measured by process.cpuUsage() rather than wall time so
  // runner load/preemption cannot leave cpu_ms short of the threshold (#1443).
  const busy = [
    BUN,
    "-e",
    "const keep = Buffer.alloc(64 * 1024 * 1024, 1); const start = process.cpuUsage(); let n = 0; while (true) { for (let i = 0; i < 100_000; i++) n += keep[(n + i) % keep.length]; const u = process.cpuUsage(start); if (u.user + u.system >= 450_000) break; } console.log(n > 0);",
  ];
  writeFileSync(path.join(root, ".workit", "checks.json"), JSON.stringify({ checks: { busy } }));
  const state = temp("wk-events-check-state-");
  const result = await cli(["check", "busy", "--cwd", root], envFor(state));
  expect(result.code).toBe(0);
  const [check] = rows(
    state,
    "SELECT c.name, c.exit, c.duration_ms, c.cpu_ms, c.max_rss_kb, r.verb FROM checks c JOIN runs r ON r.id = c.run",
  ) as {
    name: bigint;
    exit: bigint;
    duration_ms: bigint;
    cpu_ms: bigint | null;
    max_rss_kb: bigint | null;
    verb: bigint;
  }[];
  expect(check.name).toBe(keyedHash(state, "busy"));
  expect(check.exit).toBe(0n);
  expect(check.verb).toBe(n(VERB_IDS.indexOf("check")));
  expect(Number(check.duration_ms)).toBeGreaterThanOrEqual(350);
  if (process.platform === "linux") {
    expect(Number(check.cpu_ms)).toBeGreaterThanOrEqual(300);
    expect(Number(check.max_rss_kb)).toBeGreaterThanOrEqual(64 * 1024);
  }
});

test("Given `workit check <group>` runs two members, When it ends, Then each member has its own check row under its own keyed name", async () => {
  const root = temp("wk-events-group-");
  spawnSync("git", ["init", "-q", "-b", "feature/events"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: spawnHeavyTimeout(),
  });
  mkdirSync(path.join(root, ".workit"));
  const quick = [BUN, "-e", "console.log(1)"];
  writeFileSync(
    path.join(root, ".workit", "checks.json"),
    JSON.stringify({ checks: { one: quick, two: quick }, groups: { pair: ["one", "two"] } }),
  );
  const state = temp("wk-events-group-state-");
  const result = await cli(["check", "pair", "--cwd", root], envFor(state));
  expect(result.code).toBe(0);
  const names = rows(state, "SELECT name FROM checks ORDER BY rowid").map((row) => row.name);
  expect(names).toEqual([keyedHash(state, "one"), keyedHash(state, "two")]);
  expect(rows(state, "SELECT count(*) AS n FROM runs")).toEqual([{ n: 1n }]);
});
