// Opt-in (`WORKIT_NATIVE_STORE=1`) CLI bridge to `workit-native store ... --json`
// (#1253, #1254; docs/specs/store.md). Keeps all store spawning, env forwarding,
// and JSON parsing in one typed module without adding hook bundle weight.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import path from "node:path";
import {
  NATIVE_BIN_ENV,
  nativePlatformPackage,
  resolveNativeBinary,
  type NativeBinarySource,
  type ResolveNativeOptions,
  type ResolvedNativeBinary,
} from "./native-bin";
import { dataDir } from "./workit-paths.mjs";

export const NATIVE_STORE_ENV = "WORKIT_NATIVE_STORE";
export const STORE_DIR_ENV = "WORKIT_STORE_DIR";
export const NATIVE_STORE_MISSING_EXIT = 3;

const STORE_COMMAND_TIMEOUT_MS = 5000;

/** Returns true when opt-in central native store access is enabled. */
export const isNativeStoreEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env[NATIVE_STORE_ENV] === "1";

/**
 * Central per-user store directory: `$WORKIT_STORE_DIR`, else `<dataDir>/store`.
 * Mirrors `wk-core::store_dir::store_dir` (`test/fixtures/store-dir.json`).
 */
export const storeDir = (
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string => {
  const explicit = env[STORE_DIR_ENV]?.trim();
  if (explicit) return explicit;
  return path.join(dataDir(env, platform), "store");
};

export interface NativeStoreOptions extends ResolveNativeOptions {
  /** Override `WORKIT_STORE_DIR` passed to `workit-native`. */
  storeDir?: string;
  /** Skip binary resolution when the caller already resolved `workit-native`. */
  binaryPath?: string;
  binarySource?: NativeBinarySource;
  cwd?: string;
  timeoutMs?: number;
  spawn?: (
    command: string,
    args: readonly string[],
    options: { cwd?: string; timeout: number; env: NodeJS.ProcessEnv },
  ) => Pick<SpawnSyncReturns<string>, "status" | "signal" | "stdout" | "stderr" | "error">;
}

export type NativeStoreResult<T = unknown> =
  | {
      ok: true;
      exitCode: 0 | 3;
      missing: boolean;
      data: T;
      binary: ResolvedNativeBinary;
    }
  | {
      ok: false;
      code: "missing_binary" | "usage" | "failed" | "broken";
      error: string;
      exitCode?: number | null;
      data?: T;
      binary?: ResolvedNativeBinary;
    };

export interface NativeStoreDoctorProblem {
  name: string;
  message: string;
}

export interface NativeStoreDoctorReport {
  state: string;
  path: string;
  directory: { mode: string | null } | null;
  files: Record<string, { bytes: number; mode: string | null }>;
  schema: { version: number; compatible_from: number } | null;
  known_schema: number;
  sqlite: string;
  journal_mode: string | null;
  file_system: { name: string; network: boolean } | null;
  integrity: string;
  problems: NativeStoreDoctorProblem[];
  notes: string[];
}

export interface NativeStoreLedgerRow {
  seq: number;
  id: string | null;
  repo: string | null;
  repoName: string | null;
  branch: string | null;
  kind: string | null;
  atMs: number | null;
  head: string | null;
  pr: number | null;
  fanout: string | null;
  mirrored: boolean;
  line: unknown;
}

export interface NativeStoreLedgerReport {
  exists: boolean;
  store: string;
  repo: string | null;
  all?: boolean;
  count?: number;
  rows: NativeStoreLedgerRow[];
}

export interface NativeStoreVerdictRow {
  eventSeq: number;
  id: string | null;
  repo: string;
  repoName: string | null;
  branch: string | null;
  head: string;
  patchId: string | null;
  pr: number | null;
  atMs: number | null;
  result: string;
  lane: string | null;
  tier: string | null;
  model: string | null;
  verifier: string | null;
  voided: boolean;
  voidedBy: number | null;
  journalMatch: boolean;
}

export interface NativeStoreJournalSummary {
  path: string;
  countedByGate: boolean;
  chainOk: boolean;
  entries: number;
  damagedLines: number;
}

export interface NativeStoreVerdictsReport {
  exists: boolean;
  store: string;
  repo: string | null;
  all?: boolean;
  count?: number;
  verdicts: NativeStoreVerdictRow[];
  journal: NativeStoreJournalSummary | null;
}

export interface NativeStoreStatsReport {
  exists: boolean;
  store: string;
  schemaVersion?: number | null;
  compatVersion?: number | null;
  files?: {
    dbBytes: number;
    walBytes: number;
    shmBytes: number;
    totalBytes: number;
  };
  reposIndexed?: number;
  sourcesIndexed?: number;
  totalEvents?: number;
  faultEvents?: number;
  rowsByKind?: Record<string, number>;
  projections?: {
    verdicts: number;
    activeVerdicts: number;
    checkRuns: number;
    decisions: number;
    activeDecisions: number;
  };
  latestSeq?: number | null;
  latestAtMs?: number | null;
}

const tryParseJson = (raw: string): { parsed: true; value: unknown } | { parsed: false } => {
  const trimmed = raw.trim();
  if (!trimmed) return { parsed: false };
  try {
    return { parsed: true, value: JSON.parse(trimmed) };
  } catch {
    return { parsed: false };
  }
};

/**
 * Runs `workit-native store <args...> --json`, respecting `WORKIT_STORE_DIR`
 * and `WORKIT_NATIVE_BIN`, and returns a typed discriminated result.
 */
export const runNativeStoreCommand = <T = unknown>(
  args: readonly string[],
  options: NativeStoreOptions = {},
): NativeStoreResult<T> => {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  const binary: ResolvedNativeBinary | null = options.binaryPath
    ? { path: options.binaryPath, source: options.binarySource ?? "env" }
    : resolveNativeBinary(options);

  if (!binary) {
    const pkg = nativePlatformPackage(platform, arch);
    const explicit = env[NATIVE_BIN_ENV]?.trim();
    const hint = explicit
      ? `${NATIVE_BIN_ENV} points to missing binary ${explicit}`
      : pkg
        ? `install ${pkg} or set ${NATIVE_BIN_ENV}`
        : `set ${NATIVE_BIN_ENV} to a built workit-native binary`;
    return {
      ok: false,
      code: "missing_binary",
      error: `workit-native binary not found (${hint})`,
    };
  }

  const fullArgs = ["store", ...args];
  if (!fullArgs.includes("--json")) fullArgs.push("--json");

  const runEnv: NodeJS.ProcessEnv = options.storeDir
    ? { ...env, PATH: env.PATH ?? "", [STORE_DIR_ENV]: options.storeDir }
    : env;
  const timeout = options.timeoutMs ?? STORE_COMMAND_TIMEOUT_MS;

  const run = options.spawn
    ? options.spawn(binary.path, fullArgs, { cwd: options.cwd, timeout, env: runEnv })
    : spawnSync(binary.path, fullArgs, {
        cwd: options.cwd,
        encoding: "utf8",
        timeout,
        windowsHide: true,
        env: runEnv,
      });

  if (run.error) {
    return {
      ok: false,
      code: "broken",
      error: `workit-native failed to start: ${run.error.message}`,
      binary,
    };
  }
  if (run.signal) {
    return {
      ok: false,
      code: "broken",
      error: `workit-native killed by signal ${run.signal}`,
      binary,
    };
  }

  const parsed = tryParseJson(run.stdout ?? "");
  const stderr = (run.stderr ?? "").trim();

  if (run.status === 0 || run.status === NATIVE_STORE_MISSING_EXIT) {
    if (!parsed.parsed) {
      return {
        ok: false,
        code: "broken",
        exitCode: run.status,
        error: `workit-native store returned invalid JSON on exit ${run.status}`,
        binary,
      };
    }
    return {
      ok: true,
      exitCode: run.status,
      missing: run.status === NATIVE_STORE_MISSING_EXIT,
      data: parsed.value as T,
      binary,
    };
  }

  if (run.status === 2) {
    return {
      ok: false,
      code: "usage",
      exitCode: 2,
      error: stderr || `invalid arguments for workit-native ${fullArgs.join(" ")}`,
      binary,
    };
  }

  return {
    ok: false,
    code: "failed",
    exitCode: run.status,
    ...(parsed.parsed ? { data: parsed.value as T } : {}),
    error: stderr || `workit-native store exited ${run.status ?? "unknown"}`,
    binary,
  };
};

export const nativeStoreDoctor = (
  options?: NativeStoreOptions,
): NativeStoreResult<NativeStoreDoctorReport> =>
  runNativeStoreCommand<NativeStoreDoctorReport>(["doctor"], options);

export const nativeStoreStats = (
  options?: NativeStoreOptions,
): NativeStoreResult<NativeStoreStatsReport> =>
  runNativeStoreCommand<NativeStoreStatsReport>(["stats"], options);

export interface NativeLedgerFilter {
  repo?: string;
  all?: boolean;
  kind?: string;
  branch?: string;
  pr?: number;
  last?: number;
}

export const nativeStoreLedger = (
  filter: NativeLedgerFilter = {},
  options?: NativeStoreOptions,
): NativeStoreResult<NativeStoreLedgerReport> => {
  const args = ["ledger"];
  if (filter.all) args.push("--all");
  else if (filter.repo) args.push("--repo", filter.repo);
  if (filter.kind) args.push("--kind", filter.kind);
  if (filter.branch) args.push("--branch", filter.branch);
  if (filter.pr !== undefined) args.push("--pr", String(filter.pr));
  if (filter.last !== undefined) args.push("--last", String(filter.last));
  return runNativeStoreCommand<NativeStoreLedgerReport>(args, options);
};

export interface NativeVerdictsFilter {
  repo?: string;
  all?: boolean;
  head?: string;
  pr?: number;
  last?: number;
}

export const nativeStoreVerdicts = (
  filter: NativeVerdictsFilter = {},
  options?: NativeStoreOptions,
): NativeStoreResult<NativeStoreVerdictsReport> => {
  const args = ["verdicts"];
  if (filter.all) args.push("--all");
  else if (filter.repo) args.push("--repo", filter.repo);
  if (filter.head) args.push("--head", filter.head);
  if (filter.pr !== undefined) args.push("--pr", String(filter.pr));
  if (filter.last !== undefined) args.push("--last", String(filter.last));
  return runNativeStoreCommand<NativeStoreVerdictsReport>(args, options);
};
