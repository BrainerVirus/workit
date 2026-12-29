// End-to-end CLI tests for anonymous cross-machine stats (#1257, docs/specs/stats.md):
// canary privacy export, two-machine conflict-free folder sync + --all merge,
// opt-out env guards, first-sync / schemaVersion confirmation gate, account-verified
// GitHub transport with offline rebuild recovery, and --compare <old> <new>.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "@/packages/workit-cli/src/main";
import { forgeDeps } from "@/packages/workit-cli/src/verbs/forge-common";
import type { ForgeRunner } from "@/packages/workit-core/src/forge/exec";
import {
  CODE_IDS,
  REASON_IDS,
  VERB_IDS,
  VERDICT_IDS,
} from "@/packages/workit-core/src/store/events/enums";
import { hashKey, keyedHash, openEventsStore } from "@/packages/workit-core/src/store/events/store";
import {
  HISTOGRAM_BUCKET_COUNT,
  TELEMETRY_CONSENT_FILE,
  TELEMETRY_METRICS,
  TELEMETRY_OS,
  TELEMETRY_SCHEMA_VERSION,
  validateTelemetryPayload,
  type TelemetryPayload,
  type TelemetryRow,
} from "@/packages/workit-core/src/stats/telemetry";

const dirs: string[] = [];
const savedRunner = forgeDeps.runner;

afterEach(() => {
  forgeDeps.runner = savedRunner;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const temp = (prefix: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const cli = async (cwd: string, env: NodeJS.ProcessEnv, argv: string[]) => {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd,
    env,
    stdout: (text) => void (stdout += text),
    stderr: (text) => void (stderr += text),
  });
  return { code, stdout, stderr };
};

const makeEnv = (root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WORKIT_STATE_DIR: path.join(root, "state"),
    WORKIT_CONFIG_DIR: path.join(root, "config"),
    WORKIT_CLAUDE_PROJECTS_DIR: path.join(root, "projects"),
    WORKIT_CODEX_DIR: path.join(root, "no-codex"),
    WORKIT_OPENCODE_DATA_DIR: path.join(root, "no-opencode"),
    ...extra,
  };
  delete env.WORKIT_CONFIG;
  delete env.WORKIT_TELEMETRY;
  delete env.DO_NOT_TRACK;
  return { ...env, ...extra };
};

const seedMachineData = (
  root: string,
  env: NodeJS.ProcessEnv,
  spec: {
    day: string;
    repoName: string;
    branchName: string;
    model: string;
    checkName: string;
    promptText: string;
    secret: string;
    ticketId: string;
    runs: number;
    checkMs: number;
    ledgerCheckMs: number;
    prNumber: number;
    mergeSha: string;
  },
) => {
  const clone = path.join(root, spec.repoName);
  const ledgerDir = path.join(clone, ".git", "workit", "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  writeFileSync(
    path.join(ledgerDir, "ledger.jsonl"),
    [
      JSON.stringify({
        at: `${spec.day}T10:00:00.000Z`,
        type: "check",
        name: spec.checkName,
        result: "passed",
        durationMs: spec.ledgerCheckMs,
        branch: spec.branchName,
        note: `${spec.ticketId} ${spec.secret}`,
      }),
      JSON.stringify({
        at: `${spec.day}T11:00:00.000Z`,
        type: "pr.merged",
        pr: spec.prNumber,
        mergeSha: spec.mergeSha,
        branch: spec.branchName,
      }),
    ].join("\n") + "\n",
  );

  const projectDir = path.join(env.WORKIT_CLAUDE_PROJECTS_DIR!, "-proj");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    path.join(projectDir, `session-${spec.prNumber}.jsonl`),
    [
      JSON.stringify({
        sessionId: `ses-${spec.prNumber}-${spec.ticketId}`,
        cwd: clone,
        gitBranch: spec.branchName,
        timestamp: `${spec.day}T09:00:00.000Z`,
        type: "user",
        message: { role: "user", content: `${spec.promptText} ${spec.secret} ${spec.ticketId}` },
      }),
      JSON.stringify({
        sessionId: `ses-${spec.prNumber}-${spec.ticketId}`,
        cwd: clone,
        gitBranch: spec.branchName,
        timestamp: `${spec.day}T09:05:00.000Z`,
        type: "assistant",
        message: {
          id: `msg-${spec.prNumber}`,
          role: "assistant",
          model: spec.model,
          content: [
            { type: "text", text: "Please run this in your own terminal." },
            {
              type: "tool_use",
              id: `toolu_${spec.prNumber}`,
              name: "Bash",
              input: { command: "workit pr status" },
            },
          ],
          usage: {
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      }),
    ].join("\n") + "\n",
  );

  const store = openEventsStore({ env });
  try {
    store.write((db) => {
      const salt = hashKey(store);
      const at = Date.parse(`${spec.day}T12:00:00.000Z`);
      for (let i = 0; i < spec.runs; i += 1) {
        db.run(
          `INSERT INTO runs (at, verb, sub, code, reason, handoff, exit, duration_ms, repo, branch)
           VALUES ($at, $verb, 0, $code, $reason, $handoff, $exit, $ms, $repo, $branch)`,
          {
            at: at + i * 1000,
            verb: VERB_IDS.indexOf("check"),
            code: CODE_IDS.indexOf(i === 0 ? "blocked" : "ok"),
            reason: i === 0 ? REASON_IDS.indexOf("grant_required") : 0,
            handoff: i === 0 ? 1 : 0,
            exit: i === 0 ? 3 : 0,
            ms: 150,
            repo: keyedHash(salt, clone),
            branch: keyedHash(salt, spec.branchName),
          },
        );
      }
      db.run(
        `INSERT INTO checks (run, at, name, exit, duration_ms, cpu_ms, max_rss_kb, repo)
         VALUES (1, $at, $name, 0, $ms, 80, 32768, $repo)`,
        {
          at,
          name: keyedHash(salt, spec.checkName) ?? 0n,
          ms: spec.checkMs,
          repo: keyedHash(salt, clone),
        },
      );
      db.run("INSERT INTO verdicts (run, at, result, repo, branch) VALUES (1, $at, $res, $r, $b)", {
        at,
        res: VERDICT_IDS.indexOf("verified"),
        r: keyedHash(salt, clone),
        b: keyedHash(salt, spec.branchName),
      });
      // 2 legitimate denials + 22 probe-burst denials in 10 seconds (must be ignored)
      db.run("INSERT INTO hook_denials (at, host, rule) VALUES ($at, 1, 2)", { at });
      db.run("INSERT INTO hook_denials (at, host, rule) VALUES ($at, 1, 2)", { at: at + 120_000 });
      for (let i = 0; i < 22; i += 1) {
        db.run("INSERT INTO hook_denials (at, host, rule) VALUES ($at, 1, 5)", {
          at: at + 600_000 + i * 400,
        });
      }
    });
  } finally {
    store.close();
  }
};

const assertIntegersOnlyExceptMachine = (value: unknown, trail = "root"): void => {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertIntegersOnlyExceptMachine(item, `${trail}[${index}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (trail === "root" && key === "machine") {
        expect(typeof child).toBe("string");
        expect(child as string).toMatch(/^[0-9a-f]{32}$/u);
        continue;
      }
      assertIntegersOnlyExceptMachine(child, `${trail}.${key}`);
    }
    return;
  }
  expect(typeof value, trail).toBe("number");
  expect(Number.isSafeInteger(value), trail).toBe(true);
};

test("Given workit.db, transcripts and ledger seeded with canary repos, branches, paths, secrets, ticket IDs and prompts, When `workit stats export --preview` runs, Then output passes validateTelemetryPayload, holds only integers outside machine hex, and leaks zero canaries", async () => {
  const root = temp("wk-canary-");
  const env = makeEnv(root);
  const canaries = {
    repo: "acme-secret-repo-CANARY99",
    branch: "feature/CANARY-branch-x7",
    model: "acme-private-CANARY-model",
    check: "custom-CANARY-check-script",
    prompt: "Confidential prompt CANARY-PROMPT-8821",
    secret: "ghp_CANARYSECRET0123456789abcdef",
    ticket: "ACME-9876",
  };
  seedMachineData(root, env, {
    day: "2026-11-04",
    repoName: canaries.repo,
    branchName: canaries.branch,
    model: canaries.model,
    checkName: canaries.check,
    promptText: canaries.prompt,
    secret: canaries.secret,
    ticketId: canaries.ticket,
    runs: 3,
    checkMs: 2500,
    ledgerCheckMs: 4200,
    prNumber: 42,
    mergeSha: "deadbeefCANARYsha",
  });

  const preview = await cli(root, env, ["stats", "export", "--preview", "--month", "2026-11"]);
  expect(preview.code, preview.stderr).toBe(0);
  expect(preview.stderr).toBe("");
  const parsed: unknown = JSON.parse(preview.stdout);
  const validated = validateTelemetryPayload(parsed);
  expect(validated.ok).toBe(true);
  assertIntegersOnlyExceptMachine(parsed);

  const rawBytes = preview.stdout;
  for (const needle of [
    ...Object.values(canaries),
    root,
    path.basename(root),
    os.hostname(),
    "deadbeefCANARYsha",
  ]) {
    if (needle.length >= 4) expect(rawBytes.includes(needle), `leaked ${needle}`).toBe(false);
  }

  // Probe burst (22 denials in <10s) was dropped while the 2 normal denials stayed.
  const payload = (validated as { ok: true; payload: TelemetryPayload }).payload;
  const denialRows = payload.rows.filter((r) => r[1] === TELEMETRY_METRICS.indexOf("hook_denial"));
  expect(denialRows.reduce((acc, r) => acc + r[4], 0)).toBe(2);

  // --json returns a single-line envelope with the exact same bytes.
  const jsonRun = await cli(root, env, [
    "stats",
    "export",
    "--preview",
    "--month",
    "2026-11",
    "--json",
  ]);
  expect(jsonRun.code).toBe(0);
  expect(jsonRun.stdout.trimEnd().split("\n")).toHaveLength(1);
  const envelope = JSON.parse(jsonRun.stdout) as {
    ok: boolean;
    data: { bytes: string; probeBurstsDropped: number };
  };
  expect(envelope.ok).toBe(true);
  expect(envelope.data.bytes).toBe(preview.stdout);
  expect(envelope.data.probeBurstsDropped).toBe(22);
});

test("Given two distinct machines syncing to a shared folder destination, When both run `workit stats sync` and then `workit stats --all`, Then files do not collide, invalid files are dropped cleanly, and merged totals sum accurately", async () => {
  const sharedDir = temp("wk-shared-stats-");
  const rootA = temp("wk-machine-a-");
  const rootB = temp("wk-machine-b-");
  const envA = makeEnv(rootA);
  const envB = makeEnv(rootB);

  seedMachineData(rootA, envA, {
    day: "2026-11-03",
    repoName: "repo-a",
    branchName: "feature/a",
    model: "claude-opus-4-5",
    checkName: "test",
    promptText: "a",
    secret: "none",
    ticketId: "ACME-1",
    runs: 3,
    checkMs: 1000,
    ledgerCheckMs: 2000,
    prNumber: 1,
    mergeSha: "sha-a",
  });
  seedMachineData(rootB, envB, {
    day: "2026-11-03",
    repoName: "repo-b",
    branchName: "feature/b",
    model: "claude-sonnet-4-5",
    checkName: "lint",
    promptText: "b",
    secret: "none",
    ticketId: "ACME-2",
    runs: 5,
    checkMs: 3000,
    ledgerCheckMs: 4000,
    prNumber: 2,
    mergeSha: "sha-b",
  });

  // First sync without --yes configures destination and stops for confirmation (writes nothing).
  const blocked = await cli(rootA, envA, [
    "stats",
    "sync",
    "--setup",
    `dir:${sharedDir}`,
    "--month",
    "2026-11",
    "--json",
  ]);
  expect(blocked.code).toBe(3);
  expect(JSON.parse(blocked.stdout)).toMatchObject({
    ok: false,
    code: "blocked",
    data: { reason: "consent_required", schemaVersion: TELEMETRY_SCHEMA_VERSION },
  });
  expect(existsSync(path.join(sharedDir, "m"))).toBe(false);

  // Confirming with --yes syncs machine A.
  const syncA = await cli(rootA, envA, ["stats", "sync", "--month", "2026-11", "--yes", "--json"]);
  expect(syncA.code, syncA.stderr).toBe(0);
  expect(JSON.parse(syncA.stdout).data).toMatchObject({ synced: true, month: "2026-11" });

  // Second sync on machine A works without --yes (already consented).
  const syncA2 = await cli(rootA, envA, ["stats", "sync", "--month", "2026-11", "--json"]);
  expect(syncA2.code, syncA2.stderr).toBe(0);

  // Simulate a schemaVersion bump in consent file -> re-requires --yes!
  writeFileSync(
    path.join(envA.WORKIT_STATE_DIR!, TELEMETRY_CONSENT_FILE),
    JSON.stringify({
      schemaVersion: 0,
      destination: `dir:${sharedDir}`,
      consentedAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  const afterBump = await cli(rootA, envA, ["stats", "sync", "--month", "2026-11", "--json"]);
  expect(afterBump.code).toBe(3);
  const reconfirmed = await cli(rootA, envA, [
    "stats",
    "sync",
    "--month",
    "2026-11",
    "--yes",
    "--json",
  ]);
  expect(reconfirmed.code).toBe(0);

  // Sync machine B to the same shared folder.
  const syncB = await cli(rootB, envB, [
    "stats",
    "sync",
    "--setup",
    `dir:${sharedDir}`,
    "--month",
    "2026-11",
    "--yes",
    "--json",
  ]);
  expect(syncB.code, syncB.stderr).toBe(0);

  // Zero collisions: two distinct machine directories under m/.
  const machineDirs = readdirSync(path.join(sharedDir, "m")).toSorted();
  expect(machineDirs).toHaveLength(2);
  expect(machineDirs[0]).not.toBe(machineDirs[1]);
  expect(existsSync(path.join(sharedDir, "m", machineDirs[0], "2026-11.json"))).toBe(true);
  expect(existsSync(path.join(sharedDir, "m", machineDirs[1], "2026-11.json"))).toBe(true);

  // Plant a corrupted file in the shared folder -> must be dropped cleanly.
  const badDir = path.join(sharedDir, "m", "deadbeefdeadbeefdeadbeefdeadbeef");
  mkdirSync(badDir, { recursive: true });
  writeFileSync(
    path.join(badDir, "2026-11.json"),
    JSON.stringify({ schemaVersion: 1, bad: "leak" }),
  );

  const mergedRun = await cli(rootA, envA, ["stats", "--all", "--json"]);
  expect(mergedRun.code, mergedRun.stderr).toBe(0);
  const { data } = JSON.parse(mergedRun.stdout) as {
    data: {
      machines: number;
      files: number;
      invalidFiles: number;
      runs: { total: number; refusals: number; handoffs: number };
      hookDenials: { total: number };
      checks: { n: number };
      ledgerChecks: { n: number };
      sessions: { lead: number };
      tokens: { prs: number };
    };
  };
  expect(data.machines).toBe(2);
  expect(data.files).toBe(2);
  expect(data.invalidFiles).toBe(1);
  // Machine A: 3 runs (1 refused/handoff), Machine B: 5 runs (1 refused/handoff) => 8 runs, 2 refusals.
  expect(data.runs.total).toBe(8);
  expect(data.runs.refusals).toBe(2);
  expect(data.runs.handoffs).toBe(2);
  // Machine A: 2 normal denials, Machine B: 2 normal denials => 4 total (probe bursts ignored).
  expect(data.hookDenials.total).toBe(4);
  // workit.db checks and ledger checks stay separate (no double-counting): 1 per machine each => 2 and 2.
  expect(data.checks.n).toBe(2);
  expect(data.ledgerChecks.n).toBe(2);
  expect(data.sessions.lead).toBe(2);
  expect(data.tokens.prs).toBe(2);
});

test("Given no destination, WORKIT_TELEMETRY=0, or DO_NOT_TRACK=1, When `workit stats sync` runs, Then nothing is written or sent", async () => {
  const root = temp("wk-optout-");
  const dest = temp("wk-optout-dest-");
  let runnerCalls = 0;
  forgeDeps.runner = () => {
    runnerCalls += 1;
    return { status: 0, stdout: "", stderr: "", timedOut: false, missing: false };
  };

  // 1. No configured destination
  const envNone = makeEnv(root);
  const none = await cli(root, envNone, ["stats", "sync", "--json"]);
  expect(none.code).toBe(0);
  expect(JSON.parse(none.stdout).data).toMatchObject({ synced: false, reason: "not_configured" });
  expect(runnerCalls).toBe(0);

  // 2. WORKIT_TELEMETRY=0 (even with --setup and --yes) -> writes neither config.json nor sync files
  const envWt0 = makeEnv(root, { WORKIT_TELEMETRY: "0" });
  const wt0 = await cli(root, envWt0, [
    "stats",
    "sync",
    "--setup",
    `dir:${dest}`,
    "--yes",
    "--json",
  ]);
  expect(wt0.code).toBe(0);
  expect(JSON.parse(wt0.stdout).data).toMatchObject({ synced: false, reason: "opt_out" });
  expect(existsSync(path.join(dest, "m"))).toBe(false);
  expect(existsSync(path.join(envWt0.WORKIT_CONFIG_DIR!, "config.json"))).toBe(false);
  expect(runnerCalls).toBe(0);

  // 3. DO_NOT_TRACK=1 (even against github destination) -> writes neither config.json nor remote
  const envDnt = makeEnv(root, { DO_NOT_TRACK: "1" });
  const dnt = await cli(root, envDnt, [
    "stats",
    "sync",
    "--setup",
    "github:alice/workit-stats",
    "--account",
    "alice",
    "--yes",
    "--json",
  ]);
  expect(dnt.code).toBe(0);
  expect(JSON.parse(dnt.stdout).data).toMatchObject({ synced: false, reason: "opt_out" });
  expect(existsSync(path.join(envDnt.WORKIT_CONFIG_DIR!, "config.json"))).toBe(false);
  expect(runnerCalls).toBe(0);
});

test("Given a GitHub destination, When account mismatches it refuses with zero PUTs, and when offline fails then recovers, a later sync deterministically sends the complete month", async () => {
  const root = temp("wk-gh-sync-");
  const env = makeEnv(root);
  seedMachineData(root, env, {
    day: "2026-11-06",
    repoName: "repo-gh",
    branchName: "feature/gh",
    model: "claude-opus-4-5",
    checkName: "test",
    promptText: "gh",
    secret: "none",
    ticketId: "ACME-9",
    runs: 2,
    checkMs: 500,
    ledgerCheckMs: 1200,
    prNumber: 9,
    mergeSha: "sha-gh",
  });

  let activeLogin = "wrong-user";
  let offline = false;
  let storedSha: string | null = null;
  const puts: Array<{ endpoint: string; content: string; sha: string | null }> = [];

  const fakeRunner: ForgeRunner = (_bin, args) => {
    const res = (status: number, stdout: string, stderr: string) => ({
      status,
      stdout,
      stderr,
      timedOut: false,
      missing: false,
    });
    if (args[0] === "api" && args[1] === "user") {
      if (offline) return res(1, "", "network unreachable");
      return res(0, `${activeLogin}\n`, "");
    }
    if (args[0] === "api" && args[1] === "-X" && args[2] === "PUT") {
      if (offline) return res(1, "", "network unreachable");
      const endpoint = args[3];
      const contentFlag = args.find((a) => a.startsWith("content=")) ?? "";
      const shaFlag = args.find((a) => a.startsWith("sha="));
      const decoded = Buffer.from(contentFlag.slice("content=".length), "base64").toString("utf8");
      puts.push({ endpoint, content: decoded, sha: shaFlag ? shaFlag.slice("sha=".length) : null });
      storedSha = `sha-${puts.length}`;
      return res(0, JSON.stringify({ content: { sha: storedSha } }), "");
    }
    if (args[0] === "api" && args[1]?.startsWith("repos/")) {
      if (offline) return res(1, "", "network unreachable");
      if (!storedSha) return res(1, "", "gh: Not Found (HTTP 404)");
      return res(0, JSON.stringify({ sha: storedSha }), "");
    }
    return res(1, "", `unexpected call: ${args.join(" ")}`);
  };
  forgeDeps.runner = fakeRunner;

  // 1. Wrong active GitHub login -> blocked, zero PUTs!
  const wrongAccount = await cli(root, env, [
    "stats",
    "sync",
    "--setup",
    "github:alice/workit-stats",
    "--account",
    "alice",
    "--month",
    "2026-11",
    "--yes",
    "--json",
  ]);
  expect(wrongAccount.code).toBe(3);
  expect(JSON.parse(wrongAccount.stdout).error).toContain(
    'does not match configured --account "alice"',
  );
  expect(puts).toHaveLength(0);

  // 2. Simulate offline failure -> returns unavailable, zero PUTs.
  activeLogin = "alice";
  offline = true;
  const whileOffline = await cli(root, env, ["stats", "sync", "--month", "2026-11", "--json"]);
  expect(whileOffline.code).toBe(5);
  expect(puts).toHaveLength(0);

  // 3. Recover online -> deterministically rebuilds and PUTs the complete valid monthly file!
  offline = false;
  const preview = await cli(root, env, ["stats", "export", "--preview", "--month", "2026-11"]);
  const recovered = await cli(root, env, ["stats", "sync", "--month", "2026-11", "--json"]);
  expect(recovered.code, recovered.stderr).toBe(0);
  expect(puts).toHaveLength(1);
  expect(puts[0].sha).toBeNull();
  expect(puts[0].content).toBe(preview.stdout);
  expect(validateTelemetryPayload(JSON.parse(puts[0].content)).ok).toBe(true);

  // 4. Subsequent sync replaces the file whole with the existing SHA.
  const second = await cli(root, env, ["stats", "sync", "--month", "2026-11", "--json"]);
  expect(second.code).toBe(0);
  expect(puts).toHaveLength(2);
  expect(puts[1].sha).toBe("sha-1");
  expect(puts[1].content).toBe(preview.stdout);
});

test("Given synced rollups across versions and OSes, When `workit stats --compare 4.3.0 4.4.0` runs, Then n<30 and different-OS metrics are omitted while same-OS n>=30 regressions >25% are flagged", async () => {
  const root = temp("wk-cmp-");
  const dest = temp("wk-cmp-dest-");
  const env = makeEnv(root);

  const row = (
    dayInt: number,
    metric: (typeof TELEMETRY_METRICS)[number],
    a: number,
    b: number,
    count: number,
    sum: number,
    buckets: readonly number[] = Array.from({ length: HISTOGRAM_BUCKET_COUNT }, () => 0),
  ): TelemetryRow =>
    [dayInt, TELEMETRY_METRICS.indexOf(metric), a, b, count, sum, ...buckets] as TelemetryRow;

  const writeSynced = (payload: TelemetryPayload, month: string) => {
    const dir = path.join(dest, "m", payload.machine);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${month}.json`), `${JSON.stringify(payload)}\n`);
  };

  writeSynced(
    {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      machine: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      os: TELEMETRY_OS.indexOf("linux"),
      arch: 1,
      version: [4, 3, 0],
      hosts: [[1, 0, 0]],
      rows: [
        row(20261102, "run", 2, 2, 40, 4_000, [40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
        row(20261102, "check_event", 1, 0, 15, 15_000, [0, 0, 0, 15, 0, 0, 0, 0, 0, 0, 0, 0]),
        row(20261102, "ledger_check", 1, 0, 32, 64_000, [0, 0, 0, 0, 32, 0, 0, 0, 0, 0, 0, 0]),
      ],
    },
    "2026-11",
  );
  writeSynced(
    {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      machine: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      os: TELEMETRY_OS.indexOf("linux"),
      arch: 1,
      version: [4, 4, 0],
      hosts: [[1, 0, 0]],
      rows: [
        row(20261108, "run", 2, 2, 40, 4_400, [0, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
        row(20261108, "check_event", 1, 0, 20, 40_000, [0, 0, 0, 0, 20, 0, 0, 0, 0, 0, 0, 0]),
        row(20261108, "ledger_check", 1, 0, 32, 96_000, [0, 0, 0, 0, 0, 32, 0, 0, 0, 0, 0, 0]),
      ],
    },
    "2026-11",
  );
  writeSynced(
    {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      machine: "cccccccccccccccccccccccccccccccc",
      os: TELEMETRY_OS.indexOf("darwin"),
      arch: 2,
      version: [4, 3, 0],
      hosts: [[1, 0, 0]],
      rows: [row(20261102, "run", 2, 2, 60, 6_000, [60, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
    },
    "2026-11",
  );

  // Point config at dest (no sync needed to read via --compare).
  mkdirSync(env.WORKIT_CONFIG_DIR!, { recursive: true });
  writeFileSync(
    path.join(env.WORKIT_CONFIG_DIR!, "config.json"),
    JSON.stringify({ telemetry: { dir: dest } }),
  );

  const cmpJson = await cli(root, env, ["stats", "--compare", "4.3.0", "4.4.0", "--json"]);
  expect(cmpJson.code, cmpJson.stderr).toBe(0);
  const { data } = JSON.parse(cmpJson.stdout) as {
    data: {
      metrics: Array<{ os: string; metric: string; regression: boolean; deltaPct: number }>;
      regressions: Array<{ metric: string }>;
      omitted: { lowN: number; unmatchedOs: number };
    };
  };
  expect(data.omitted.unmatchedOs).toBe(1);
  expect(data.omitted.lowN).toBeGreaterThanOrEqual(1);
  expect(data.metrics.find((m) => m.metric === "check.duration_ms")).toBeUndefined();
  expect(data.metrics.find((m) => m.metric === "run.duration_ms")).toMatchObject({
    os: "linux",
    deltaPct: 0.1,
    regression: false,
  });
  expect(data.metrics.find((m) => m.metric === "ledger_check.duration_ms")).toMatchObject({
    os: "linux",
    deltaPct: 0.5,
    regression: true,
  });
  expect(data.regressions.map((r) => r.metric)).toContain("ledger_check.duration_ms");

  const cmpHuman = await cli(root, env, ["stats", "--compare", "4.3.0", "4.4.0"]);
  expect(cmpHuman.code).toBe(0);
  expect(cmpHuman.stdout).toContain("[REGRESSION]");
  expect(cmpHuman.stdout).toContain("ledger_check.duration_ms");
});

test("Given rows dated today and no --until flag, When `workit stats --all --since <today>` and `workit stats --compare ... --since <today>` run, Then today's rows are included rather than dropped", async () => {
  const root = temp("wk-today-");
  const dest = temp("wk-today-dest-");
  const env = makeEnv(root);

  const now = new Date();
  const todayIso = now.toISOString().slice(0, 10);
  const todayMonth = todayIso.slice(0, 7);
  const todayInt = Number(todayIso.replaceAll("-", ""));
  const row = (
    metric: (typeof TELEMETRY_METRICS)[number],
    a: number,
    b: number,
    count: number,
    sum: number,
    buckets: readonly number[] = Array.from({ length: HISTOGRAM_BUCKET_COUNT }, () => 0),
  ): TelemetryRow =>
    [todayInt, TELEMETRY_METRICS.indexOf(metric), a, b, count, sum, ...buckets] as TelemetryRow;

  const writeSynced = (payload: TelemetryPayload) => {
    const dir = path.join(dest, "m", payload.machine);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${todayMonth}.json`), `${JSON.stringify(payload)}\n`);
  };

  writeSynced({
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    machine: "10101010101010101010101010101010",
    os: TELEMETRY_OS.indexOf("linux"),
    arch: 1,
    version: [4, 3, 0],
    hosts: [[1, 0, 0]],
    rows: [row("run", 2, 2, 35, 3_500, [35, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
  });
  writeSynced({
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    machine: "20202020202020202020202020202020",
    os: TELEMETRY_OS.indexOf("linux"),
    arch: 1,
    version: [4, 4, 0],
    hosts: [[1, 0, 0]],
    rows: [row("run", 2, 2, 35, 7_000, [0, 35, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
  });

  mkdirSync(env.WORKIT_CONFIG_DIR!, { recursive: true });
  writeFileSync(
    path.join(env.WORKIT_CONFIG_DIR!, "config.json"),
    JSON.stringify({ telemetry: { dir: dest } }),
  );

  const allToday = await cli(root, env, ["stats", "--all", "--since", todayIso, "--json"]);
  expect(allToday.code, allToday.stderr).toBe(0);
  expect(JSON.parse(allToday.stdout).data.runs.total).toBe(70);

  const cmpToday = await cli(root, env, [
    "stats",
    "--compare",
    "4.3.0",
    "4.4.0",
    "--since",
    todayIso,
    "--json",
  ]);
  expect(cmpToday.code, cmpToday.stderr).toBe(0);
  const cmpData = JSON.parse(cmpToday.stdout).data as {
    metrics: Array<{ metric: string; oldN: number; newN: number; regression: boolean }>;
  };
  expect(cmpData.metrics.find((m) => m.metric === "run.duration_ms")).toMatchObject({
    oldN: 35,
    newN: 35,
    regression: true,
  });
});

test("Given a synced historical older-version month for the local machine, When `workit stats --compare` runs with --since/--until (with either empty or populated local store), Then the synced older-version month is preserved and never clobbered", async () => {
  const root = temp("wk-hist-ver-");
  const dest = temp("wk-hist-dest-");
  const env = makeEnv(root);

  // Pin this machine's own id.
  const localMachine = "30303030303030303030303030303030";
  mkdirSync(env.WORKIT_STATE_DIR!, { recursive: true });
  writeFileSync(path.join(env.WORKIT_STATE_DIR!, "telemetry-machine-id"), `${localMachine}\n`);

  const row = (
    dayInt: number,
    count: number,
    sum: number,
    buckets: readonly number[],
  ): TelemetryRow =>
    [dayInt, TELEMETRY_METRICS.indexOf("run"), 2, 2, count, sum, ...buckets] as TelemetryRow;

  const writeSynced = (payload: TelemetryPayload, month: string) => {
    const dir = path.join(dest, "m", payload.machine);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${month}.json`), `${JSON.stringify(payload)}\n`);
  };

  // Historical month (2026-10) synced by THIS machine under older version 4.2.0.
  writeSynced(
    {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      machine: localMachine,
      os: TELEMETRY_OS.indexOf("linux"),
      arch: 1,
      version: [4, 2, 0],
      hosts: [[1, 0, 0]],
      rows: [row(20261015, 40, 4_000, [40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
    },
    "2026-10",
  );
  // Newer month (2026-11) synced under version 4.3.0.
  writeSynced(
    {
      schemaVersion: TELEMETRY_SCHEMA_VERSION,
      machine: "40404040404040404040404040404040",
      os: TELEMETRY_OS.indexOf("linux"),
      arch: 1,
      version: [4, 3, 0],
      hosts: [[1, 0, 0]],
      rows: [row(20261115, 40, 8_000, [0, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
    },
    "2026-11",
  );

  mkdirSync(env.WORKIT_CONFIG_DIR!, { recursive: true });
  writeFileSync(
    path.join(env.WORKIT_CONFIG_DIR!, "config.json"),
    JSON.stringify({ telemetry: { dir: dest } }),
  );

  // Case A: empty local workit.db must NOT wipe the synced 2026-10 file.
  const cmpEmpty = await cli(root, env, [
    "stats",
    "--compare",
    "4.2.0",
    "4.3.0",
    "--since",
    "2026-10-01",
    "--until",
    "2026-11-30",
    "--json",
  ]);
  expect(cmpEmpty.code, cmpEmpty.stderr).toBe(0);
  expect(
    (JSON.parse(cmpEmpty.stdout).data.metrics as Array<{ metric: string }>).find(
      (m) => m.metric === "run.duration_ms",
    ),
  ).toMatchObject({ oldN: 40, newN: 40, regression: true });

  // Case B: populated local workit.db in 2026-10 (rebuilt with current version 4.4.x) must NOT
  // overwrite the historical 4.2.0 synced file.
  seedMachineData(root, env, {
    day: "2026-10-15",
    repoName: "repo-hist",
    branchName: "feature/hist",
    model: "claude-opus-4-5",
    checkName: "test",
    promptText: "hist",
    secret: "none",
    ticketId: "ACME-10",
    runs: 2,
    checkMs: 100,
    ledgerCheckMs: 100,
    prNumber: 10,
    mergeSha: "sha-hist",
  });
  const cmpPopulated = await cli(root, env, [
    "stats",
    "--compare",
    "4.2.0",
    "4.3.0",
    "--since",
    "2026-10-01",
    "--until",
    "2026-11-30",
    "--json",
  ]);
  expect(cmpPopulated.code, cmpPopulated.stderr).toBe(0);
  expect(
    (JSON.parse(cmpPopulated.stdout).data.metrics as Array<{ metric: string }>).find(
      (m) => m.metric === "run.duration_ms",
    ),
  ).toMatchObject({ oldN: 40, newN: 40, regression: true });
});

test("Given dot-segment GitHub repo names like github:alice/. or github:alice/.., When `workit stats sync --setup` runs, Then they are rejected as invalid_input", async () => {
  const root = temp("wk-bad-gh-");
  const env = makeEnv(root);
  for (const dest of ["github:alice/.", "github:alice/.."]) {
    const res = await cli(root, env, [
      "stats",
      "sync",
      "--setup",
      dest,
      "--account",
      "alice",
      "--json",
    ]);
    expect(res.code, dest).toBe(2);
    expect(JSON.parse(res.stdout).code).toBe("invalid_input");
  }
});
