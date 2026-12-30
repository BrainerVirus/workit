// Opt-in (`WORKIT_NATIVE_OPS=1`) CLI bridge to `workit-native ps|stop|gc|check --json`
// (#1254 slice 15). Zero filesystem I/O when `WORKIT_NATIVE_OPS` is unset;
// exit code 4 (`needsRuntime`) transparently hands off complex paths (docker
// stops, orphan/idle reaps, heavy-lease checks) to the TypeScript runtime.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  resolveNativeBinary,
  type NativeBinarySource,
  type ResolveNativeOptions,
  type ResolvedNativeBinary,
} from "./native-bin";
import type { ProcRow } from "../store/threads/procs";

export const NATIVE_OPS_ENV = "WORKIT_NATIVE_OPS";
export const NATIVE_OPS_RUNTIME_EXIT = 4;

const OPS_TIMEOUT_MS = 10_000;
const STOP_DEFAULT_GRACE_MS = 10_000;
const STOP_TIMEOUT_HEADROOM_MS = 15_000;
const CHECK_DEFAULT_TIMEOUT_MS = 600_000;
const CHECK_TIMEOUT_HEADROOM_MS = 15_000;
const PR_STATUS_DEFAULT_TIMEOUT_MS = 45_000;
const CI_WAIT_DEFAULT_TIMEOUT_MS = 20 * 60_000;
const CI_WAIT_TIMEOUT_HEADROOM_MS = 30_000;

/** Returns true when opt-in native operational CLI verbs (`ps`, `stop`, `gc`, `check`) are enabled. */
export const isNativeOpsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env[NATIVE_OPS_ENV] === "1";

export interface NativeOpsOptions extends ResolveNativeOptions {
  binaryPath?: string;
  binarySource?: NativeBinarySource;
  cwd?: string;
  timeoutMs?: number;
  spawn?: (
    command: string,
    args: readonly string[],
    options: { cwd?: string; timeout: number; env: NodeJS.ProcessEnv; windowsHide: boolean },
  ) => Pick<SpawnSyncReturns<string>, "status" | "signal" | "stdout" | "stderr" | "error">;
}

export type NativeOpsResult<T = unknown> =
  | {
      ok: true;
      exitCode: 0;
      data: T;
      binary: ResolvedNativeBinary;
    }
  | {
      ok: false;
      code: "missing_binary" | "needs_runtime" | "usage" | "failed" | "broken";
      error: string;
      reason?: string;
      exitCode?: number | null;
      data?: T;
      binary?: ResolvedNativeBinary;
    };

export interface NativePsListedRow extends ProcRow {
  name: string;
  log: string;
  note: string | null;
}

export interface NativeStopReport {
  stopped: {
    id: string;
    cmd: string;
    cwd: string;
    outcome: "stopped" | "gone" | "reused";
    signal: "SIGTERM" | "SIGKILL" | null;
    containers: string[];
    notes: string[];
    recorded: { id: string } | { error: string };
  }[];
  skipped: { id: string; cmd: string; reason: string }[];
  failed: { id: string; cmd: string; reason: string }[];
}

export interface NativePsReport {
  processes: NativePsListedRow[];
}

export interface NativeGcStoreReport {
  store: string;
  dryRun: boolean;
  missing: boolean;
  blobs: { removed: number; removedBytes: number; kept: number };
  tasks: { removed: number; kept: number };
  reclaimedBytes: number;
  vacuumError?: string;
}

export interface NativeGcMarkersReport {
  dryRun: boolean;
  removed: number;
  kept: number;
  dirs: Record<string, { removed: number; kept: number }>;
  logs: { removed: number; removedBytes: number; kept: number } | null;
  captures: { removed: number; removedBytes: number; kept: number } | null;
}

export interface NativeCheckListReport {
  source: string;
  root: string;
  checks: { name: string; argv: string[]; heavy?: true | "io" }[];
  gates: Record<string, string[]>;
  groups: Record<string, string[]>;
  error: string | null;
  note?: string;
}

export interface NativePrStatusReport {
  forge: "github";
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  base: string;
  head: { branch: string; sha: string; localSha: string | null; pushed: boolean | null };
  mergeable: "yes" | "no" | "unknown";
  mergeState: string | null;
  conflicts: boolean;
  rebaseRequired: boolean;
  inMergeQueue: boolean;
  behindBase: {
    behind: number | null;
    ahead: number | null;
    baseSha: string | null;
    upToDate: boolean | null;
  } | null;
  checks: {
    state: "failing" | "pending" | "passing" | "none";
    failing: {
      name: string;
      url: string | null;
      runId: number | null;
      jobId: number | null;
      conclusion: string | null;
      required: boolean | null;
      logTail: string[];
    }[];
    pending: string[];
    passing: number;
    missingRequired: string[] | null;
  };
  reviews: {
    decision: string | null;
    unresolvedThreads: {
      id: string;
      path: string | null;
      line: number | null;
      author: string | null;
      isBot: boolean;
      outdated: boolean;
      body: string;
      url: string | null;
    }[];
  };
  blockers: string[];
  truncated: boolean;
  next: string;
  babysit: string | null;
}

export interface NativeCiWaitReport {
  ok: boolean;
  code: string;
  error?: string;
  data: {
    state: string;
    reason: string;
    target: "pr" | "branch";
    polls: number;
    elapsedMs: number;
    timeoutMs: number;
    pr?: NativePrStatusReport;
    ref?: {
      branch: string;
      sha: string | null;
      checks: { name: string; state: string; url: string | null }[];
      missingRequired: string[] | null;
    };
  };
}

export interface NativeCheckRunReport {
  ok: boolean;
  code: string;
  error?: string;
  data: {
    checkout: string;
    pid: number;
    name: string | null;
    argv: string[];
    configured: boolean;
    exitCode: number;
    timedOut: boolean;
    durationMs: number;
    head: string | null;
    branch: string | null;
    dirty: boolean;
    modifiedWorktree: boolean;
    logTail: string[];
    outputBytes: number;
    logTruncated: boolean;
    noLease: { reason: string } | null;
  };
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeout: number; env: NodeJS.ProcessEnv; windowsHide: boolean },
): Pick<SpawnSyncReturns<string>, "status" | "signal" | "stdout" | "stderr" | "error"> {
  return spawnSync(command, args, {
    cwd: options.cwd,
    timeout: options.timeout,
    env: options.env,
    encoding: "utf8",
    windowsHide: options.windowsHide,
  });
}

function parseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

export function runNativeOps<T>(
  args: readonly string[],
  options: NativeOpsOptions = {},
): NativeOpsResult<T> {
  const env = options.env ?? process.env;
  const binary: ResolvedNativeBinary | null = options.binaryPath
    ? { path: options.binaryPath, source: options.binarySource ?? "env" }
    : resolveNativeBinary(options);
  if (!binary) {
    return {
      ok: false,
      code: "missing_binary",
      error: "workit-native binary not found",
    };
  }

  const spawn = options.spawn ?? defaultSpawn;
  const run = spawn(binary.path, args, {
    cwd: options.cwd,
    timeout: options.timeoutMs ?? OPS_TIMEOUT_MS,
    env: { ...env, PATH: env.PATH ?? "" },
    windowsHide: true,
  });

  if (run.error) {
    return {
      ok: false,
      code: "broken",
      error: run.error.message,
      binary,
    };
  }
  if (run.signal) {
    return {
      ok: false,
      code: "broken",
      error: `workit-native killed by ${run.signal}`,
      binary,
    };
  }

  const parsed = parseJson(run.stdout ?? "");
  if (run.status === NATIVE_OPS_RUNTIME_EXIT) {
    const obj =
      parsed.ok && typeof parsed.value === "object" && parsed.value !== null
        ? (parsed.value as { reason?: unknown; needsRuntime?: unknown })
        : null;
    if (obj?.needsRuntime === true) {
      return {
        ok: false,
        code: "needs_runtime",
        reason: typeof obj.reason === "string" ? obj.reason : "needs_runtime",
        error: typeof obj.reason === "string" ? obj.reason : "needs_runtime",
        exitCode: 4,
        binary,
      };
    }
  }

  if (run.status === 0) {
    if (!parsed.ok) {
      return {
        ok: false,
        code: "broken",
        error: "workit-native returned invalid JSON",
        exitCode: 0,
        binary,
      };
    }
    return {
      ok: true,
      exitCode: 0,
      data: parsed.value as T,
      binary,
    };
  }

  const stderr = (run.stderr ?? "").trim();
  if (run.status === 2) {
    return {
      ok: false,
      code: "usage",
      error: stderr || "invalid arguments",
      exitCode: 2,
      ...(parsed.ok ? { data: parsed.value as T } : {}),
      binary,
    };
  }

  return {
    ok: false,
    code: "failed",
    error: stderr || `workit-native exited ${run.status ?? "unknown"}`,
    exitCode: run.status,
    ...(parsed.ok ? { data: parsed.value as T } : {}),
    binary,
  };
}

export const nativePs = (
  options: NativeOpsOptions & { all?: boolean } = {},
): NativeOpsResult<NativePsReport> =>
  runNativeOps<NativePsReport>(["ps", ...(options.all ? ["--all"] : []), "--json"], options);

function parseFlagNumber(args: readonly string[], flag: string): number | null {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--") break;
    if (args[i] === flag) {
      const value = Number(args[i + 1]);
      return Number.isFinite(value) && value >= 0 ? value : null;
    }
  }
  return null;
}

export const nativeStop = (
  args: readonly string[],
  options: NativeOpsOptions = {},
): NativeOpsResult<NativeStopReport> => {
  const graceMs = parseFlagNumber(args, "--grace-ms") ?? STOP_DEFAULT_GRACE_MS;
  return runNativeOps<NativeStopReport>(["stop", ...args, "--json"], {
    ...options,
    timeoutMs: options.timeoutMs ?? graceMs + STOP_TIMEOUT_HEADROOM_MS,
  });
};

export const nativeGcStore = (
  options: NativeOpsOptions & { apply?: boolean; repo?: string; nowMs?: number } = {},
): NativeOpsResult<NativeGcStoreReport> =>
  runNativeOps<NativeGcStoreReport>(
    [
      "gc",
      "--store",
      ...(options.apply ? ["--apply"] : []),
      ...(options.repo ? ["--repo", options.repo] : []),
      ...(options.nowMs !== undefined ? ["--now-ms", String(options.nowMs)] : []),
      "--json",
    ],
    options,
  );

export const nativeGcMarkers = (
  options: NativeOpsOptions & { dryRun?: boolean; repo?: string; nowMs?: number } = {},
): NativeOpsResult<NativeGcMarkersReport> =>
  runNativeOps<NativeGcMarkersReport>(
    [
      "gc",
      "--markers",
      ...(options.dryRun ? ["--dry-run"] : ["--apply"]),
      ...(options.repo ? ["--repo", options.repo] : []),
      ...(options.nowMs !== undefined ? ["--now-ms", String(options.nowMs)] : []),
      "--json",
    ],
    options,
  );

export const nativeCheckList = (
  options: NativeOpsOptions = {},
): NativeOpsResult<NativeCheckListReport> =>
  runNativeOps<NativeCheckListReport>(
    ["check", "--list", ...(options.cwd ? ["--cwd", options.cwd] : []), "--json"],
    options,
  );

function parseFlagDurationMs(args: readonly string[], flag: string): number | null {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--") break;
    if (args[i] === flag) {
      const raw = (args[i + 1] ?? "").trim();
      if (!raw) return null;
      const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/u.exec(raw);
      if (!match) return null;
      const num = Number(match[1]);
      const unit = match[2] ?? "s";
      const mult = unit === "ms" ? 1 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 1_000;
      return Math.ceil(num * mult);
    }
  }
  return null;
}

export const nativePrStatus = (
  args: readonly string[] = [],
  options: NativeOpsOptions = {},
): NativeOpsResult<NativePrStatusReport> =>
  runNativeOps<NativePrStatusReport>(
    ["pr", "status", ...args, ...(options.cwd ? ["--cwd", options.cwd] : []), "--json"],
    {
      ...options,
      timeoutMs: options.timeoutMs ?? PR_STATUS_DEFAULT_TIMEOUT_MS,
    },
  );

export const nativeCiWait = (
  args: readonly string[] = [],
  options: NativeOpsOptions = {},
): NativeOpsResult<NativeCiWaitReport> => {
  const waitMs = parseFlagDurationMs(args, "--timeout") ?? CI_WAIT_DEFAULT_TIMEOUT_MS;
  return runNativeOps<NativeCiWaitReport>(
    ["ci", "wait", ...args, ...(options.cwd ? ["--cwd", options.cwd] : []), "--json"],
    {
      ...options,
      timeoutMs: options.timeoutMs ?? waitMs + CI_WAIT_TIMEOUT_HEADROOM_MS,
    },
  );
};

/**
 * Nothing in the product calls it: only the runtime writes the ledger, under
 * its lock, so the binary answers `needsRuntime` without `--no-record`.
 */
export const nativeCheckRun = (
  args: readonly string[],
  options: NativeOpsOptions = {},
): NativeOpsResult<NativeCheckRunReport> => {
  const timeoutSec = parseFlagNumber(args, "--timeout");
  const defaultTimeoutMs =
    timeoutSec !== null
      ? Math.ceil(timeoutSec * 1000) + CHECK_TIMEOUT_HEADROOM_MS
      : CHECK_DEFAULT_TIMEOUT_MS;
  return runNativeOps<NativeCheckRunReport>(["check", ...args, "--json"], {
    ...options,
    timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
  });
};
