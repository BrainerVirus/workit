#!/usr/bin/env node
// CI performance & memory budget harness for #1254 ("CI budgets for CPU,
// memory, subprocess count and binary size"). Runs against the freshly built
// `workit-native` binary and `wk_wasm.wasm` on Linux CI (or locally) and fails
// when wall-clock p50 (with 3x shared-runner headroom) or peak RSS regresses.
//
// Usage: node crates/workit-native/scripts/native-budget.mjs <binary> <wasm>
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { loadWkWasmFromFile } from "../../../packages/workit-core/src/core/wk-wasm.ts";

const binary = path.resolve(process.argv[2] ?? "");
const wasmPath = path.resolve(process.argv[3] ?? "");
const RUNS = 20;

// Shared-runner budgets (3x headroom over #1254 targets).
const BUDGETS = {
  versionP50Ms: 45,
  prefilterP50Ms: 60,
  hookRunP50Ms: 60,
  storeListP50Ms: 150,
  psP50Ms: 60,
  checkOverheadP50Ms: 200,
  prStatusP50Ms: 200,
  wasmJudgeP50Ms: 1.5,
  maxRssKb: 61_440,
};

const percentile = (values, p) => {
  const sorted = values.toSorted((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return Number(sorted[idx].toFixed(3));
};

const benchSpawn = (args, options = {}) => {
  const times = [];
  for (let i = 0; i < RUNS; i += 1) {
    const start = performance.now();
    const res = spawnSync(binary, args, {
      encoding: "utf8",
      timeout: 30_000,
      ...options,
    });
    const elapsed = performance.now() - start;
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(
        `workit-native ${args.join(" ")} exited ${res.status}: ${(res.stderr || res.stdout).slice(0, 200)}`,
      );
    }
    times.push(elapsed);
  }
  return { p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95) };
};

const measureRssKb = (args, options = {}) => {
  if (process.platform !== "linux" || !existsSync("/usr/bin/time")) return null;
  const res = spawnSync("/usr/bin/time", ["-f", "%M", binary, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    ...options,
  });
  if (res.status !== 0) return null;
  const last = (res.stderr ?? "").trim().split(/\r?\n/).at(-1) ?? "";
  const kb = Number.parseInt(last.trim(), 10);
  return Number.isFinite(kb) ? kb : null;
};

const tmp = mkdtempSync(path.join(os.tmpdir(), "workit-native-budget-"));
try {
  const storeDir = path.join(tmp, "store");
  const repoDir = path.join(tmp, "repo");
  mkdirSync(repoDir, { recursive: true });
  const gitInit = spawnSync("git", ["init", "-q", "-b", "main", repoDir], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (gitInit.status !== 0) throw new Error(`git init failed: ${gitInit.stderr}`);
  const ledgerDir = path.join(repoDir, ".git", "workit");
  mkdirSync(ledgerDir, { recursive: true });
  const ledgerFile = path.join(ledgerDir, "ledger.jsonl");
  const lines = [];
  for (let i = 0; i < 1000; i += 1) {
    lines.push(
      JSON.stringify({
        v: 1,
        id: `ev-${String(i).padStart(4, "0")}`,
        type: i % 5 === 0 ? "decision" : "check",
        at: 1_766_000_000_000 + i * 1000,
        branch: "feature/budget",
        text: i % 5 === 0 ? `Budget decision ${i}` : undefined,
        name: i % 5 === 0 ? undefined : "lint",
        status: i % 5 === 0 ? undefined : "passed",
      }),
    );
  }
  mkdirSync(storeDir, { recursive: true });
  writeFileSync(ledgerFile, `${lines.join("\n")}\n`);

  const stateDir = path.join(tmp, "state");
  mkdirSync(stateDir, { recursive: true });
  const env = {
    ...process.env,
    PATH: process.env.PATH ?? "",
    WORKIT_STORE_DIR: storeDir,
    WORKIT_STATE_DIR: stateDir,
  };
  const imported = spawnSync(binary, ["store", "import", "--repo", repoDir, "--json"], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
  if (imported.status !== 0) {
    throw new Error(
      `seed import failed (${imported.status}): ${imported.stderr || imported.stdout}`,
    );
  }

  const hookPayload = JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "budget",
    cwd: tmp,
    tool_name: "Bash",
    tool_input: { command: "ls -la" },
  });

  const version = benchSpawn(["--version"]);
  const prefilter = benchSpawn(["hook", "prefilter", "--json"], { input: hookPayload });
  const hookRun = benchSpawn(["hook", "run", "--check-only", "--json"], { input: hookPayload });
  const storeList = benchSpawn(["store", "list", "--limit", "5", "--json"], { env });
  const storeListRssKb = measureRssKb(["store", "list", "--limit", "5", "--json"], { env });
  const psBench = benchSpawn(["ps", "--json"], { env });
  const checkCmd = process.platform === "win32" ? ["cmd", "/c", "exit", "0"] : ["true"];
  const checkOverhead = benchSpawn(
    ["check", "--cwd", repoDir, "--no-record", "--json", "--", ...checkCmd],
    { env },
  );

  let prStatus = null;
  let prStatusRssKb = null;
  if (process.platform !== "win32") {
    const fakeBin = path.join(tmp, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeResp = path.join(tmp, "pr-status.json");
    writeFileSync(
      fakeResp,
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 1,
              title: "budget",
              url: "https://github.com/acme/demo/pull/1",
              state: "OPEN",
              isDraft: false,
              isInMergeQueue: false,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              baseRefName: "main",
              baseRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              baseRef: { target: { oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } },
              headRefName: "feature/budget",
              headRefOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              reviewDecision: "APPROVED",
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                      statusCheckRollup: {
                        state: "SUCCESS",
                        contexts: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              __typename: "CheckRun",
                              name: "ci",
                              status: "COMPLETED",
                              conclusion: "SUCCESS",
                              detailsUrl: "https://github.com/acme/demo/runs/1",
                              databaseId: 1,
                              isRequired: true,
                              checkSuite: {
                                workflowRun: {
                                  databaseId: 10,
                                  workflow: { databaseId: 1, name: "CI" },
                                },
                              },
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      }),
    );
    const fakeGh = path.join(fakeBin, "gh");
    writeFileSync(
      fakeGh,
      `#!/bin/sh\ncase "$2" in\n  graphql) cat "${fakeResp}" ;;\n  repos/*/branches/*) echo '{"protection":{"required_status_checks":{"contexts":["ci"]}}}' ;;\n  repos/*/rules/*) echo '[]' ;;\n  *) exit 1 ;;\nesac\n`,
    );
    chmodSync(fakeGh, 0o755);
    const ghEnv = { ...env, PATH: `${fakeBin}:${env.PATH}` };
    const prArgs = [
      "pr",
      "status",
      "--pr",
      "1",
      "--repo",
      "acme/demo",
      "--cwd",
      repoDir,
      "--no-behind",
      "--json",
    ];
    prStatus = benchSpawn(prArgs, { env: ghEnv });
    prStatusRssKb = measureRssKb(prArgs, { env: ghEnv });
  }

  const wasm = loadWkWasmFromFile(wasmPath);
  const wasmTimes = [];
  try {
    wasm.judge("ls -la", { dialect: "posix" });
    for (let i = 0; i < RUNS; i += 1) {
      const start = performance.now();
      wasm.judge("ls -la", { dialect: "posix" });
      wasmTimes.push(performance.now() - start);
    }
  } finally {
    wasm.dispose();
  }
  const wasmJudge = { p50Ms: percentile(wasmTimes, 0.5), p95Ms: percentile(wasmTimes, 0.95) };

  const report = {
    runs: RUNS,
    budgets: BUDGETS,
    measured: {
      version,
      prefilter,
      hookRun,
      storeList,
      storeListRssKb,
      ps: psBench,
      checkOverhead,
      prStatus,
      prStatusRssKb,
      wasmJudge,
    },
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);

  const violations = [];
  if (version.p50Ms > BUDGETS.versionP50Ms)
    violations.push(`--version p50 ${version.p50Ms}ms > ${BUDGETS.versionP50Ms}ms`);
  if (prefilter.p50Ms > BUDGETS.prefilterP50Ms)
    violations.push(`hook prefilter p50 ${prefilter.p50Ms}ms > ${BUDGETS.prefilterP50Ms}ms`);
  if (hookRun.p50Ms > BUDGETS.hookRunP50Ms)
    violations.push(`hook run p50 ${hookRun.p50Ms}ms > ${BUDGETS.hookRunP50Ms}ms`);
  if (storeList.p50Ms > BUDGETS.storeListP50Ms)
    violations.push(`store list p50 ${storeList.p50Ms}ms > ${BUDGETS.storeListP50Ms}ms`);
  if (psBench.p50Ms > BUDGETS.psP50Ms)
    violations.push(`ps p50 ${psBench.p50Ms}ms > ${BUDGETS.psP50Ms}ms`);
  if (checkOverhead.p50Ms > BUDGETS.checkOverheadP50Ms)
    violations.push(
      `check overhead p50 ${checkOverhead.p50Ms}ms > ${BUDGETS.checkOverheadP50Ms}ms`,
    );
  if (prStatus !== null && prStatus.p50Ms > BUDGETS.prStatusP50Ms)
    violations.push(`pr status p50 ${prStatus.p50Ms}ms > ${BUDGETS.prStatusP50Ms}ms`);
  if (prStatusRssKb !== null && prStatusRssKb > BUDGETS.maxRssKb)
    violations.push(`pr status RSS ${prStatusRssKb} KB > ${BUDGETS.maxRssKb} KB`);
  if (wasmJudge.p50Ms > BUDGETS.wasmJudgeP50Ms)
    violations.push(`wasm judge p50 ${wasmJudge.p50Ms}ms > ${BUDGETS.wasmJudgeP50Ms}ms`);
  if (storeListRssKb !== null && storeListRssKb > BUDGETS.maxRssKb)
    violations.push(`store list RSS ${storeListRssKb} KB > ${BUDGETS.maxRssKb} KB`);

  if (violations.length > 0) {
    console.error(`native budget exceeded:\n- ${violations.join("\n- ")}`);
    process.exitCode = 1;
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
