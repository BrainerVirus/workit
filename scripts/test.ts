#!/usr/bin/env bun
// Test tiers. `bun run test` runs the fast domain/unit tier; `bun run
// test:packaging` runs the suites that pack tarballs, run npm installs,
// drive doctor against installed artifacts, or need docker. Packaging suites
// build what they pack (packWorkspacePackages builds every adapter into a
// sandbox), so neither tier needs `bun run build` first. Plain `bun test`
// still runs everything. Extra arguments pass through to `bun test`.
//
// Locally a tier's files run across workers (`localWorkers`), as CI's shards do.
//
// `ci <leg> <i>/<n>` runs one shard of a CI leg (.github/workflows/ci.yml).
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { changedStoreFiles, storeFiles, storeOf } from "../test/shared/store-dir";
import { LOADED_TIMEOUT_MS } from "../test/shared/timeouts";

export const PACKAGING = [
  "test/artifacts/**",
  "test/opencode-v2/contract.test.ts",
  "test/opencode-v2/lifecycle.test.ts",
  "test/opencode-v2/matrix.test.ts",
  "test/packaging/**",
  "test/workit-cli/doctor.test.ts",
  "test/workit-cli/packed-cli.test.ts",
  "test/workit-cli/platform-install.test.ts",
  "test/workit-claude-code/packed-plugin.test.ts",
  "test/workit-codex/packed-launcher.test.ts",
  "test/workit-core/doctor.test.ts",
  "test/workit-core/install-scripts.test.ts",
];

/**
 * The tests that read the repo's docs, as a set or by scanning every tracked
 * file. CI's fast checks run them on every PR (`bun scripts/test.ts docs`),
 * since a docs-only PR skips the test legs; `test:affected` runs them for a
 * docs change. The test/artifacts ones pack nothing.
 */
export const DOCS_TESTS = [
  "test/artifacts/docs-commands.test.ts",
  "test/artifacts/docs-links.test.ts",
  "test/artifacts/diagram-twins.test.ts",
  "test/behavior/command-drift.test.ts",
  "test/behavior/eval-privacy.test.ts",
  "test/workit-cli/docs-cli-table.test.ts",
  "test/workit-cli/dir.test.ts",
  "test/workit-core/no-legacy-name.test.ts",
  "test/workit-core/workit-paths.test.ts",
];

// Every run gets LOADED_TIMEOUT_MS per test instead of bun's 5 s default, which
// a busy machine passes (#415, #1406). It only ends a test that hangs. A file's
// own `setDefaultTimeout` wins over this flag, and a `--timeout` passed to a
// tier wins too.
const timeoutFlag = (args: readonly string[]): string[] =>
  args.some((arg) => arg.startsWith("--timeout")) ? [] : [`--timeout=${LOADED_TIMEOUT_MS}`];

// Each CI leg's tests, and whether its shard's files run across workers
// (`bun test --parallel`). Ubuntu and macOS do: on Bun 1.4.4 they finish in
// about half the time. Windows stays serial: in parallel its spawn-heavy
// tests timed out at 15 s for a small gain. (On Bun 1.4.1 workers could spin
// forever with an unreaped child, #415.)
const LEGS = {
  ubuntu: {
    select: PACKAGING.map((pattern) => `--path-ignore-patterns=${pattern}`),
    parallel: true,
  },
  macos: { select: ["./test/workit-core", "./test/artifacts"], parallel: true },
  windows: { select: ["./test/workit-core", "./test/artifacts"], parallel: false },
} as const;

/**
 * Runs `run` and fails it when an entry of `store` changed meanwhile: in CI
 * nothing but the tests can write there. This sees what the preload
 * (test/shared/store-guard.ts) cannot, such as a child whose env dropped it.
 */
export const comparingStore = (store: string, run: () => number): number => {
  const before = storeFiles(store);
  const status = run();
  const after = storeFiles(store);
  const changed = changedStoreFiles(before, after);
  if (changed.length === 0) {
    console.log(`store unchanged (${after.size} entries)`);
    return status;
  }
  console.error(
    [
      `The tests changed ${changed.length} entries of this checkout's store ${store}:`,
      ...changed.slice(0, 20).map((file) => `  ${file}`),
      "The preload did not see it: most likely a child with this checkout as its cwd and an env without NODE_OPTIONS or BUN_OPTIONS (docs/agents/testing.md#the-checkouts-own-store).",
    ].join("\n"),
  );
  return status || 1;
};

const ownStore = (): string => storeOf(path.resolve(import.meta.dir, ".."));

export const bunTest = (args: string[], store = ownStore): number => {
  const run = () => spawnSync("bun", ["test", ...args], { stdio: "inherit" }).status ?? 1;
  // Not `CI`, which `workit check` also sets on a machine with live sessions.
  if (process.env.GITHUB_ACTIONS !== "true") return run();
  return comparingStore(store(), run);
};

// bun picks this shard's files, balanced by the per-file durations in
// test/timings/<leg>.json, then rewrites that file with what this shard
// measured; CI uploads it, and scripts/refresh-timings.ts reads those back.
/** The `bun test` arguments for one CI shard; null for an unknown leg or a bad spec. */
export function ciShardArgs(leg: string | undefined, spec: string | undefined): string[] | null {
  const config = LEGS[leg as keyof typeof LEGS];
  if (!config || !/^\d+\/\d+$/.test(spec ?? "")) return null;
  return [
    `--shard=${spec}`,
    `--timings=test/timings/${leg}.json`,
    "--update-timings",
    // Serial legs isolate each file too (--parallel implies it): without it a
    // file's process.env, cwd and globals leaked into every later file of the
    // shard, which failed unrelated Windows tests by shard order.
    ...(config.parallel ? ["--parallel"] : ["--isolate"]),
    `--timeout=${LOADED_TIMEOUT_MS}`,
    ...config.select,
  ];
}

const SAFE_TEST_FILE = /^test\/[A-Za-z0-9_./-]+\.test\.tsx?$/;

/** The `bun test` arguments for a PR's affected test files on one CI leg; null if invalid. */
export function ciAffectedArgs(leg: string | undefined, files: readonly string[]): string[] | null {
  const config = LEGS[leg as keyof typeof LEGS];
  if (!config || files.length === 0) return null;
  const clean: string[] = [];
  for (const file of files) {
    const normalized = file.replace(/^\.\//, "");
    if (!SAFE_TEST_FILE.test(normalized) || normalized.includes("..")) return null;
    clean.push(`./${normalized}`);
  }
  return [
    ...(config.parallel ? ["--parallel"] : ["--isolate"]),
    `--timeout=${LOADED_TIMEOUT_MS}`,
    ...clean,
  ];
}

/** Peak memory of one `bun test` worker on the heavy CLI files (measured 2026-12-21: 221 MB). */
const WORKER_MB = 220;
/** More workers than this starve the other agents and hosts on a developer's machine. */
const MAX_WORKERS = 4;
const WORKERS_ENV = "WORKIT_TEST_WORKERS";

type Machine = { cpus: number; availableMb: number; env: NodeJS.ProcessEnv };

const thisMachine = (): Machine => ({
  cpus: os.availableParallelism(),
  // Bun's availableMemory() ignores a cgroup limit (a container, a systemd scope).
  availableMb: Math.floor(
    Math.min(process.availableMemory(), process.constrainedMemory() || Infinity) / 1024 ** 2,
  ),
  env: process.env,
});

/**
 * How many workers a local run uses, and the line that says so: at most
 * MAX_WORKERS, one per core and per file, WORKER_MB of available memory each.
 * WORKIT_TEST_WORKERS=<n> wins. CI stays serial here: its parallel legs go
 * through `ciShardArgs`, and its packaging job shares this tier's command.
 */
export function localWorkers(
  machine: Machine = thisMachine(),
  files = Number.POSITIVE_INFINITY,
): { workers: number; note: string } {
  const { cpus, availableMb, env } = machine;
  const override = env[WORKERS_ENV];
  if (override) {
    if (!/^[1-9]\d*$/.test(override)) {
      throw new Error(`${WORKERS_ENV} must be a whole number of 1 or more, not "${override}"`);
    }
    return { workers: Number(override), note: `test workers: ${override} (${WORKERS_ENV})` };
  }
  if (env.CI) return { workers: 1, note: "test workers: 1 (CI)" };
  const workers = Math.max(
    1,
    Math.min(MAX_WORKERS, files, cpus, Math.floor(availableMb / WORKER_MB)),
  );
  return {
    workers,
    note:
      `test workers: ${workers} (at most ${MAX_WORKERS}; ${cpus} cores, ${availableMb} MB available ` +
      `at ${WORKER_MB} MB each; ${WORKERS_ENV}=<n> overrides)`,
  };
}

const picksMode = (rest: readonly string[]): boolean =>
  rest.some((arg) => arg.startsWith("--parallel") || arg.endsWith("isolate"));

/** The `bun test` arguments for a file selection; every file runs isolated unless the caller picked a mode. */
export function runArgs(
  selection: readonly string[],
  rest: readonly string[],
  workers = 1,
): string[] {
  const mode = workers > 1 ? `--parallel=${workers}` : "--isolate";
  // Test files named by the caller (a `workit check` rerun) replace the selection.
  const named = rest.some((arg) => /^[^-].*\.test\.tsx?$/u.test(arg));
  return [
    ...(named ? [] : selection),
    ...(picksMode(rest) ? [] : [mode]),
    ...timeoutFlag(rest),
    ...rest,
  ];
}

/** The `bun test` arguments for a local tier. */
export function tierArgs(
  tier: "unit" | "packaging",
  rest: readonly string[],
  workers = 1,
): string[] {
  const selection =
    tier === "packaging"
      ? PACKAGING.map((pattern) => `./${pattern.replace(/\/\*\*$/, "")}`)
      : PACKAGING.map((pattern) => `--path-ignore-patterns=${pattern}`);
  return runArgs(selection, rest, workers);
}

/** Runs `bun test` with the arguments `build` makes for this machine's worker count, printed first. */
export function runLocal(
  rest: readonly string[],
  build: (workers: number) => string[],
  files?: number,
): number {
  if (picksMode(rest)) return bunTest(build(1));
  try {
    const { workers, note } = localWorkers(thisMachine(), files);
    console.log(note);
    return bunTest(build(workers));
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
}

export const CI_LEGS = Object.keys(LEGS);

if (import.meta.main) {
  const [tier, ...rest] = process.argv.slice(2);
  if (tier === "ci") {
    const args = ciShardArgs(rest[0], rest[1]);
    if (!args) {
      console.error(`usage: bun scripts/test.ts ci <${CI_LEGS.join("|")}> <i>/<n>`);
      process.exit(2);
    }
    process.exit(bunTest(args));
  }
  if (tier === "ci-affected") {
    const leg = rest[0];
    const raw = process.env.AFFECTED_TESTS;
    let parsed: unknown;
    try {
      parsed = raw !== undefined ? JSON.parse(raw) : rest.slice(1);
    } catch {
      console.error("AFFECTED_TESTS must be a JSON array of test file paths");
      process.exit(2);
    }
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      console.error(
        `usage: AFFECTED_TESTS='[...]' bun scripts/test.ts ci-affected <${CI_LEGS.join("|")}>`,
      );
      process.exit(2);
    }
    if (parsed.length === 0) {
      console.log(`ci-affected (${leg ?? "unknown"}): no tests to run`);
      process.exit(0);
    }
    const args = ciAffectedArgs(leg, parsed);
    if (!args) {
      console.error(`invalid ci-affected leg or file list for ${leg ?? "unknown"}`);
      process.exit(2);
    }
    console.log(`ci-affected (${leg}): running ${parsed.length} test file(s)`);
    process.exit(bunTest(args));
  }
  if (tier === "docs") {
    const files = DOCS_TESTS.map((file) => `./${file}`);
    process.exit(runLocal(rest, (workers) => runArgs(files, rest, workers), files.length));
  }
  if (tier !== "unit" && tier !== "packaging") {
    console.error("usage: bun scripts/test.ts <unit|packaging|docs> [bun test args]");
    console.error("       bun scripts/test.ts ci <ubuntu|macos|windows> <i>/<n>");
    process.exit(2);
  }
  process.exit(runLocal(rest, (workers) => tierArgs(tier, rest, workers)));
}
