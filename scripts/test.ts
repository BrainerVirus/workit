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
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { settleRuntime } from "../test/shared/node-runtime";
import { changedStoreFiles, storeFiles, storeOf } from "../test/shared/store-dir";
import { LOADED_TIMEOUT_MS } from "../test/shared/timeouts";
import { SYSTEM_TESTS, runsByName, runsOn } from "./system-tests";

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
// (`bun test --parallel`). All do. Windows was serial until Bun 1.5, which
// starts and reads child processes there without libuv; before, its
// spawn-heavy tests timed out in parallel for a small gain (#415).
const LEGS = {
  ubuntu: {
    select: PACKAGING.map((pattern) => `--path-ignore-patterns=${pattern}`),
    parallel: true,
  },
  macos: { select: SYSTEM_TESTS.macos.folders.map((folder) => `./${folder}`), parallel: true },
  windows: {
    select: SYSTEM_TESTS.windows.folders.map((folder) => `./${folder}`),
    parallel: true,
  },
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
  // Here once: the preload would ask and print again for every isolated file.
  settleRuntime();
  const run = () => spawnSync("bun", ["test", ...args], { stdio: "inherit" }).status ?? 1;
  // Not `CI`, which `workit check` also sets on a machine with live sessions.
  if (process.env.GITHUB_ACTIONS !== "true") return run();
  return comparingStore(store(), run);
};

type CiLeg = keyof typeof LEGS;
type TimingsFile = { version: 1; files: Record<string, number> };

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const TEST_FILE = /\.test\.tsx?$/u;
/** Default weight (ms) when a timings file has no measured entries yet. */
const DEFAULT_FALLBACK_MS = 1_000;

const walkTests = (root: string, rel: string, out: string[]): void => {
  const dir = path.join(root, rel);
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const next = `${rel}/${entry.name}`;
    if (entry.isDirectory()) walkTests(root, next, out);
    else if (entry.isFile() && TEST_FILE.test(entry.name)) out.push(next);
  }
};

const isPackagingTest = (file: string): boolean =>
  PACKAGING.some((pattern) => file === pattern || file.startsWith(pattern.replace("**", "")));

/** The repo-relative test files that `leg` runs in sharded CI. */
export function legTestFiles(root: string, leg: CiLeg): string[] {
  const all: string[] = [];
  walkTests(root, "test", all);
  all.sort();
  if (leg === "ubuntu") return all.filter((file) => !isPackagingTest(file));
  return all.filter((file) => runsOn(leg, file));
}

/**
 * Assigns a deterministic median fallback weight to any test file missing from
 * `timings`, so every shard partitions unmeasured files evenly instead of
 * piling them unweighted onto one shard (#1443). Existing entries stay as is.
 */
export function seedMissingTimings(
  timings: TimingsFile,
  files: readonly string[],
): { timings: TimingsFile; missing: string[]; fallbackMs: number } {
  const missing = files.filter((file) => timings.files[file] === undefined);
  const known = Object.values(timings.files)
    .filter((ms) => Number.isFinite(ms) && ms > 0)
    .toSorted((a, b) => a - b);
  const fallbackMs =
    known.length > 0 ? Math.round(known[Math.floor((known.length - 1) / 2)]) : DEFAULT_FALLBACK_MS;
  if (missing.length === 0) return { timings, missing, fallbackMs };
  const merged: Record<string, number> = { ...timings.files };
  for (const file of missing) merged[file] = fallbackMs;
  const sorted = Object.fromEntries(
    Object.entries(merged).toSorted(([a], [b]) => (a < b ? -1 : 1)),
  );
  return { timings: { version: 1, files: sorted }, missing, fallbackMs };
}

/**
 * Seeds missing test files with the median known duration in a temporary
 * timings file so `test/timings/<leg>.json` stays untouched while `bun test`
 * runs (keeping `test/scripts/timings.test.ts` honest and avoiding leaking
 * synthetic weights if Bun exits before `--update-timings` rewrites it).
 * `commit()` copies the temp file to `test/timings/<leg>.json` only when Bun
 * actually rewrote it; `cleanup()` removes the temp dir.
 */
export function prepareCiTimings(
  leg: CiLeg,
  root = REPO_ROOT,
): { timingsFile: string; commit: () => void; cleanup: () => void } {
  const defaultRel = `test/timings/${leg}.json`;
  const target = path.join(root, defaultRel);
  let current: TimingsFile = { version: 1, files: {} };
  if (existsSync(target)) {
    try {
      const parsed = JSON.parse(readFileSync(target, "utf8")) as Partial<TimingsFile>;
      if (
        parsed &&
        typeof parsed.files === "object" &&
        parsed.files !== null &&
        !Array.isArray(parsed.files)
      )
        current = { version: 1, files: parsed.files };
    } catch {
      // Malformed timings file: treat as empty so shards still balance evenly.
    }
  }
  const { timings, missing, fallbackMs } = seedMissingTimings(current, legTestFiles(root, leg));
  if (missing.length === 0) return { timingsFile: defaultRel, commit: () => {}, cleanup: () => {} };
  const dir = mkdtempSync(path.join(os.tmpdir(), "workit-timings-seed-"));
  const tempFile = path.join(dir, `${leg}.json`);
  const seededPayload = `${JSON.stringify(timings, null, 2)}\n`;
  writeFileSync(tempFile, seededPayload);
  console.log(
    `timings (${leg}): seeded ${missing.length} unmeasured file(s) with median ${fallbackMs} ms (run bun scripts/refresh-timings.ts to commit measured timings)`,
  );
  return {
    timingsFile: tempFile,
    commit: () => {
      if (!existsSync(tempFile)) return;
      const after = readFileSync(tempFile, "utf8");
      if (after !== seededPayload) writeFileSync(target, after);
    },
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The single files a leg runs beside its folders, as `bun test` takes them. */
const namedFiles = (leg: CiLeg, root: string): string[] =>
  leg === "ubuntu"
    ? []
    : legTestFiles(root, leg)
        .filter((file) => runsByName(leg, file))
        .map((file) => `./${file}`);

// bun picks this shard's files, balanced by the per-file durations in
// test/timings/<leg>.json, then rewrites that file with what this shard
// measured; CI uploads it, and scripts/refresh-timings.ts reads those back.
/** The `bun test` arguments for one CI shard; null for an unknown leg or a bad spec. */
export function ciShardArgs(
  leg: string | undefined,
  spec: string | undefined,
  timingsFile?: string,
  root = REPO_ROOT,
): string[] | null {
  const config = LEGS[leg as CiLeg];
  if (!config || !/^\d+\/\d+$/.test(spec ?? "")) return null;
  return [
    `--shard=${spec}`,
    `--timings=${timingsFile ?? `test/timings/${leg}.json`}`,
    "--update-timings",
    // Serial legs isolate each file too (--parallel implies it): without it a
    // file's process.env, cwd and globals leaked into every later file of the
    // shard, which failed unrelated Windows tests by shard order.
    ...(config.parallel ? ["--parallel"] : ["--isolate"]),
    `--timeout=${LOADED_TIMEOUT_MS}`,
    ...config.select,
    ...namedFiles(leg as CiLeg, root),
  ];
}

/** Of a PR's affected test files, those that `leg` runs: one plan serves macOS and Windows. */
export const affectedOn = (leg: string | undefined, files: readonly string[]): string[] =>
  leg === "macos" || leg === "windows" ? files.filter((file) => runsOn(leg, file)) : [...files];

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
    const leg = rest[0];
    const baseArgs = ciShardArgs(leg, rest[1]);
    if (!baseArgs) {
      console.error(`usage: bun scripts/test.ts ci <${CI_LEGS.join("|")}> <i>/<n>`);
      process.exit(2);
    }
    const prepared = prepareCiTimings(leg as CiLeg);
    let status: number;
    try {
      const args = ciShardArgs(leg, rest[1], prepared.timingsFile) ?? baseArgs;
      status = bunTest(args);
      prepared.commit();
    } finally {
      prepared.cleanup();
    }
    process.exit(status);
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
    const files = affectedOn(leg, parsed);
    if (files.length === 0) {
      console.log(`ci-affected (${leg ?? "unknown"}): no tests to run`);
      process.exit(0);
    }
    const args = ciAffectedArgs(leg, files);
    if (!args) {
      console.error(`invalid ci-affected leg or file list for ${leg ?? "unknown"}`);
      process.exit(2);
    }
    console.log(`ci-affected (${leg}): running ${files.length} test file(s)`);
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
