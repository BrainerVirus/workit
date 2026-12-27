// Discovery, health probing, and opt-in fast-path execution for the native Rust
// binary (`workit-native`, #1254; docs/agents/native.md).
//
// Dependency-light on purpose (node: builtins only) so host hook launchers can
// import it lazily only when `WORKIT_NATIVE_HOOK=1` is set without adding
// startup overhead to the default JS path.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { installRoot } from "./cli-locate";
import { stateDir } from "./workit-paths.mjs";

export const NATIVE_BIN_ENV = "WORKIT_NATIVE_BIN";
export const NATIVE_HOOK_ENV = "WORKIT_NATIVE_HOOK";
export const NATIVE_NEEDS_RUNTIME_EXIT = 4;

const VERSION_PATTERN = /^workit-native \d+\.\d+\.\d+/u;
const PROBE_TIMEOUT_MS = 1500;
const HOOK_TIMEOUT_MS = 2000;

export type NativeHostArg =
  | "claude-code"
  | "codex"
  | "codex_cli"
  | "codex_desktop"
  | "antigravity"
  | "antigravity_cli"
  | "antigravity_t3";

export type NativeBinarySource = "env" | "owned" | "checkout";

export interface ResolvedNativeBinary {
  path: string;
  source: NativeBinarySource;
}

export interface ResolveNativeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Optional monorepo checkout root (`target/release` then `target/debug`). */
  checkoutRoot?: string | null;
  exists?: (file: string) => boolean;
}

export type ProbeResult = { ok: true; version: string } | { ok: false; reason: string };

export type NativeHookFastPathResult =
  | { handled: true; stdout: string; exitCode: 0 }
  | { handled: false; reason: "disabled" | "missing" | "needs_runtime" | "broken"; cause?: string };

export interface NativeHookOptions extends ResolveNativeOptions {
  timeoutMs?: number;
  hostLabel?: string;
  extraEnv?: Record<string, string>;
  spawn?: (
    command: string,
    args: readonly string[],
    input: string,
    timeoutMs: number,
    env: NodeJS.ProcessEnv,
  ) => Pick<SpawnSyncReturns<string>, "status" | "signal" | "stdout" | "stderr" | "error">;
}

/** Always names `.exe` in full on Windows (docs/agents/native.md#the-name-on-windows). */
export const nativeBinaryName = (platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? "workit-native.exe" : "workit-native";

/** Optional platform package name matching the six CI targets, or null when unsupported. */
export const nativePlatformPackage = (
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null => {
  if (arch !== "x64" && arch !== "arm64") return null;
  if (platform === "linux" || platform === "darwin" || platform === "win32")
    return `@workit-dev/native-${platform}-${arch}`;
  return null;
};

const isRegularFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * Resolves `workit-native` in deterministic order:
 *   1. `WORKIT_NATIVE_BIN` (if set, never falls through when absent);
 *   2. `<installRoot>/bin/workit-native[.exe]`;
 *   3. `<checkoutRoot>/target/{release,debug}/workit-native[.exe]`.
 */
export const resolveNativeBinary = (
  options: ResolveNativeOptions = {},
): ResolvedNativeBinary | null => {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? isRegularFile;
  const exe = nativeBinaryName(platform);

  const explicit = env[NATIVE_BIN_ENV]?.trim();
  if (explicit) return exists(explicit) ? { path: explicit, source: "env" } : null;

  try {
    const owned = path.join(installRoot(env, platform), "bin", exe);
    if (exists(owned)) return { path: owned, source: "owned" };
  } catch {
    //
  }

  if (options.checkoutRoot) {
    for (const profile of ["release", "debug"] as const) {
      const candidate = path.join(options.checkoutRoot, "target", profile, exe);
      if (exists(candidate)) return { path: candidate, source: "checkout" };
    }
  }
  return null;
};

/**
 * Verifies that `binPath` starts cleanly and prints `workit-native <semver>`.
 * Treats start errors, signals, non-zero exit codes, and wrong `--version`
 * output as one broken state (docs/agents/native.md#a-missing-or-broken-binary).
 */
export const probeNativeBinary = (
  binPath: string,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): ProbeResult => {
  const run = spawnSync(binPath, ["--version"], {
    encoding: "utf8",
    timeout: options.timeoutMs ?? PROBE_TIMEOUT_MS,
    windowsHide: true,
    env: options.env ?? process.env,
  });
  if (run.error) return { ok: false, reason: `spawn error: ${run.error.message}` };
  if (run.signal) return { ok: false, reason: `killed by signal ${run.signal}` };
  if (run.status !== 0) return { ok: false, reason: `exited ${run.status ?? "unknown"}` };
  const version = (run.stdout ?? "").trim();
  if (!VERSION_PATTERN.test(version))
    return { ok: false, reason: `unexpected --version output: ${version.slice(0, 80)}` };
  return { ok: true, version };
};

const safeFilePart = (part: string): string => part.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 64);

/** Records a native fallback event beside hook-runs so `workit doctor` can surface it. */
export const recordNativeFallback = (
  hostLabel: string,
  cause: string,
  env: NodeJS.ProcessEnv = process.env,
): void => {
  try {
    const dir = path.join(stateDir(env), "hook-runs");
    const file = path.join(dir, `${safeFilePart(hostLabel)}__native_fallback__failed.json`);
    let count = 0;
    try {
      if (existsSync(file)) {
        const prev = JSON.parse(readFileSync(file, "utf8")) as { count?: unknown };
        if (typeof prev.count === "number" && Number.isFinite(prev.count)) count = prev.count;
      }
    } catch {
      //
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        host: hostLabel,
        event: "native_fallback",
        at: new Date().toISOString(),
        count: count + 1,
        failure: cause.slice(0, 500),
      }),
    );
  } catch {
    //
  }
};

/**
 * Opt-in (`WORKIT_NATIVE_HOOK=1`) fast-path hook execution via `workit-native hook run`.
 * Returns `{ handled: false, reason: "disabled" }` with zero I/O when opt-in is off.
 * Any missing or broken binary records a fallback row and returns `{ handled: false }`
 * so the caller transparently continues on the existing JS/TS launcher path.
 */
export const runNativeHookFastPath = (
  host: NativeHostArg,
  payload: string,
  options: NativeHookOptions = {},
): NativeHookFastPathResult => {
  const env = options.env ?? process.env;
  if (env[NATIVE_HOOK_ENV] !== "1") return { handled: false, reason: "disabled" };

  const hostLabel = options.hostLabel ?? host;
  const resolved = resolveNativeBinary(options);
  if (!resolved) {
    recordNativeFallback(hostLabel, "workit-native binary not found", env);
    return { handled: false, reason: "missing", cause: "workit-native binary not found" };
  }

  const runEnv = options.extraEnv ? { ...env, PATH: env.PATH ?? "", ...options.extraEnv } : env;
  const timeoutMs = options.timeoutMs ?? HOOK_TIMEOUT_MS;
  const args = ["hook", "run", "--host", host];
  const run = options.spawn
    ? options.spawn(resolved.path, args, payload, timeoutMs, runEnv)
    : spawnSync(resolved.path, args, {
        input: payload,
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        env: runEnv,
      });

  if (run.error) {
    const cause = `spawn error: ${run.error.message}`;
    recordNativeFallback(hostLabel, cause, env);
    return { handled: false, reason: "broken", cause };
  }
  if (run.signal) {
    const cause = `killed by signal ${run.signal}`;
    recordNativeFallback(hostLabel, cause, env);
    return { handled: false, reason: "broken", cause };
  }
  if (run.status === NATIVE_NEEDS_RUNTIME_EXIT) {
    return { handled: false, reason: "needs_runtime" };
  }
  if (run.status === 0) {
    const out = (run.stdout ?? "").trim();
    try {
      JSON.parse(out);
      return { handled: true, stdout: `${out}\n`, exitCode: 0 };
    } catch {
      const cause = `invalid JSON on exit 0: ${out.slice(0, 80)}`;
      recordNativeFallback(hostLabel, cause, env);
      return { handled: false, reason: "broken", cause };
    }
  }
  const cause = `unexpected exit ${run.status ?? "unknown"}: ${(run.stderr ?? "").trim().slice(0, 200)}`;
  recordNativeFallback(hostLabel, cause, env);
  return { handled: false, reason: "broken", cause };
};
