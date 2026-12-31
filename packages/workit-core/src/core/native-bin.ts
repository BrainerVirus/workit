// Discovery, health probing, fallback telemetry, and default-on (opt-out)
// fast-path execution for the native Rust binary (`workit-native`, #1254;
// docs/agents/native.md).
//
// Dependency-light on purpose (node: builtins only) so host hook launchers can
// import it lazily without adding startup overhead when opted out.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { installRoot } from "./cli-locate";
import { stateDir } from "./workit-paths.mjs";

export const NATIVE_ENV = "WORKIT_NATIVE";
export const NATIVE_BIN_ENV = "WORKIT_NATIVE_BIN";
export const NATIVE_HOOK_ENV = "WORKIT_NATIVE_HOOK";
export const NATIVE_NEEDS_RUNTIME_EXIT = 4;

const OPT_OUT_VALUES = new Set(["0", "false", "off", "no"]);
const OPT_IN_VALUES = new Set(["1", "true", "on", "yes"]);

export interface NativeToggleState {
  enabled: boolean;
  explicit: "on" | "off" | "default";
}

/**
 * Parses a default-on native runtime toggle: a specific env var overrides the
 * master `WORKIT_NATIVE` switch when recognized; `0`/`false`/`off`/`no` opts
 * out, `1`/`true`/`on`/`yes` explicitly forces on, and unset defaults to on.
 */
export const parseNativeToggle = (
  specificValue: string | undefined,
  masterValue: string | undefined,
): NativeToggleState => {
  const spec = specificValue?.trim().toLowerCase();
  if (spec) {
    if (OPT_OUT_VALUES.has(spec)) return { enabled: false, explicit: "off" };
    if (OPT_IN_VALUES.has(spec)) return { enabled: true, explicit: "on" };
  }
  const master = masterValue?.trim().toLowerCase();
  if (master) {
    if (OPT_OUT_VALUES.has(master)) return { enabled: false, explicit: "off" };
    if (OPT_IN_VALUES.has(master)) return { enabled: true, explicit: "on" };
  }
  return { enabled: true, explicit: "default" };
};

/** Returns the effective toggle state for native hook execution (`WORKIT_NATIVE_HOOK` / `WORKIT_NATIVE`). */
export const nativeHookToggle = (env: NodeJS.ProcessEnv = process.env): NativeToggleState =>
  parseNativeToggle(env[NATIVE_HOOK_ENV], env[NATIVE_ENV]);

/** Returns true when native hook execution is enabled (default-on; opt out with `=0`/`false`/`off`). */
export const isNativeHookEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  nativeHookToggle(env).enabled;

const VERSION_PATTERN = /^workit-native \d+\.\d+\.\d+/u;
const PROBE_TIMEOUT_MS = 1500;
const HOOK_TIMEOUT_MS = 2000;
const FALLBACK_SUFFIX = "__native_fallback__failed.json";

export type NativeHostArg =
  | "claude-code"
  | "codex"
  | "codex_cli"
  | "codex_desktop"
  | "antigravity"
  | "antigravity_cli"
  | "antigravity_t3";

export type NativeBinarySource = "env" | "optional-package" | "bundled" | "checkout";

export interface ResolvedNativeBinary {
  path: string;
  source: NativeBinarySource;
}

export interface ResolveNativeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Additional host plugin root directories (`bin/<os>-<cpu>/` then `bin/`). */
  pluginRoots?: readonly string[];
  /** Optional monorepo checkout root (`target/release` then `target/debug`). */
  checkoutRoot?: string | null;
  /** Optional file URL or path anchor for `createRequire` package resolution. */
  packageAnchor?: string;
  /** Test seam for resolving `@workit-dev/native-<os>-<cpu>/package.json`. */
  resolvePackage?: (specifier: string) => string | null;
  exists?: (file: string) => boolean;
}

export type ProbeResult = { ok: true; version: string } | { ok: false; reason: string };

export interface NativeFallbackRecord {
  host: string;
  event: "native_fallback";
  at: string;
  count: number;
  failure: string;
  file: string;
}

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

/** Platform-architecture tuple matching the six CI targets, or null when unsupported. */
export const nativePlatformTarget = (
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null => {
  if (arch !== "x64" && arch !== "arm64") return null;
  if (platform === "linux" || platform === "darwin" || platform === "win32")
    return `${platform}-${arch}`;
  return null;
};

/** Optional platform package name matching the six CI targets, or null when unsupported. */
export const nativePlatformPackage = (
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null => {
  const target = nativePlatformTarget(platform, arch);
  return target ? `@workit-dev/native-${target}` : null;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether the binary printed what it answers a hook with; any other text means it is broken. */
const isHookAnswer = (text: string): boolean => {
  try {
    const answer: unknown = JSON.parse(text);
    if (!isObject(answer)) return false;
    const { hookSpecificOutput: said, decision, reason, ...rest } = answer;
    const texts = [decision, reason].every((it) => it === undefined || typeof it === "string");
    return texts && (said === undefined || isObject(said)) && Object.keys(rest).length === 0;
  } catch {
    return false;
  }
};

const isRegularFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

const defaultResolvePackage = (specifier: string, anchor?: string): string | null => {
  try {
    const req = createRequire(anchor ?? import.meta.url);
    return req.resolve(specifier);
  } catch {
    return null;
  }
};

/**
 * Resolves `workit-native` in deterministic order:
 *   1. `WORKIT_NATIVE_BIN` (if set, never falls through when absent);
 *   2. Installed optional platform package `@workit-dev/native-<os>-<cpu>/bin/workit-native[.exe]`;
 *   3. Bundled host plugin / install root `bin/<os>-<cpu>/workit-native[.exe]` or `bin/workit-native[.exe]`;
 *   4. `<checkoutRoot>/target/{release,debug}/workit-native[.exe]`.
 */
export const resolveNativeBinary = (
  options: ResolveNativeOptions = {},
): ResolvedNativeBinary | null => {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const exists = options.exists ?? isRegularFile;
  const exe = nativeBinaryName(platform);

  // 1. Explicit env override (never falls through when set but absent).
  const explicit = env[NATIVE_BIN_ENV]?.trim();
  if (explicit) return exists(explicit) ? { path: explicit, source: "env" } : null;

  // 2. Installed platform optional package `@workit-dev/native-<os>-<cpu>`.
  const target = nativePlatformTarget(platform, arch);
  const pkgName = target ? `@workit-dev/native-${target}` : null;
  const ownedRoot = (() => {
    try {
      return installRoot(env, platform);
    } catch {
      return null;
    }
  })();

  if (pkgName) {
    const resolvePkg =
      options.resolvePackage ??
      ((spec: string) => defaultResolvePackage(spec, options.packageAnchor));
    const pkgJson = resolvePkg(`${pkgName}/package.json`);
    if (pkgJson) {
      const pkgBin = path.join(path.dirname(pkgJson), "bin", exe);
      if (exists(pkgBin)) return { path: pkgBin, source: "optional-package" };
    }
    if (ownedRoot) {
      const ownedPkgBin = path.join(
        ownedRoot,
        "current",
        "node_modules",
        ...pkgName.split("/"),
        "bin",
        exe,
      );
      if (exists(ownedPkgBin)) return { path: ownedPkgBin, source: "optional-package" };
    }
  }

  // 3. Bundled host plugin binary (`bin/<os>-<cpu>/` for multi-platform tarballs, then `bin/`).
  const bundledRoots: string[] = [];
  const addRoot = (root: string | null | undefined) => {
    const trimmed = root?.trim();
    if (trimmed && !bundledRoots.includes(trimmed)) bundledRoots.push(trimmed);
  };
  for (const root of options.pluginRoots ?? []) addRoot(root);
  addRoot(env.WORKIT_PLUGIN_ROOT);
  addRoot(env.CLAUDE_PLUGIN_ROOT);
  addRoot(ownedRoot);

  for (const root of bundledRoots) {
    if (target) {
      const multiArch = path.join(root, "bin", target, exe);
      if (exists(multiArch)) return { path: multiArch, source: "bundled" };
    }
    const singleArch = path.join(root, "bin", exe);
    if (exists(singleArch)) return { path: singleArch, source: "bundled" };
  }

  // 4. Local monorepo checkout (`target/release` then `target/debug`).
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
    const file = path.join(dir, `${safeFilePart(hostLabel)}${FALLBACK_SUFFIX}`);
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
 * Reads recorded native-to-JS fallback telemetry from
 * `<state>/hook-runs/*__native_fallback__failed.json` for `workit doctor`.
 * Skips unreadable or malformed files and never throws.
 */
export const readNativeFallbacks = (
  env: NodeJS.ProcessEnv = process.env,
  stateDirOverride?: string,
): NativeFallbackRecord[] => {
  let dir: string;
  try {
    dir = path.join(stateDirOverride ?? stateDir(env), "hook-runs");
  } catch {
    return [];
  }
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const records: NativeFallbackRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(FALLBACK_SUFFIX)) continue;
    const file = path.join(dir, name);
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (
        typeof parsed.host === "string" &&
        parsed.event === "native_fallback" &&
        typeof parsed.at === "string" &&
        typeof parsed.count === "number" &&
        Number.isFinite(parsed.count) &&
        typeof parsed.failure === "string"
      ) {
        records.push({
          host: parsed.host,
          event: "native_fallback",
          at: parsed.at,
          count: parsed.count,
          failure: parsed.failure,
          file,
        });
      }
    } catch {
      // Ignore malformed or torn files.
    }
  }
  return records.toSorted((a, b) => {
    const diff = Date.parse(b.at) - Date.parse(a.at);
    return Number.isFinite(diff) && diff !== 0 ? diff : a.host.localeCompare(b.host);
  });
};

/**
 * Default-on (opt-out via `WORKIT_NATIVE_HOOK=0` or `WORKIT_NATIVE=0`) fast-path
 * hook execution via `workit-native hook run`.
 * Returns `{ handled: false, reason: "disabled" }` with zero I/O when opted out.
 * When no binary is installed under the default setting, falls back silently to
 * the JS/TS launcher; an explicitly forced flag, an explicit missing
 * `WORKIT_NATIVE_BIN`, or a broken/crashing binary records a fallback row so
 * `workit doctor` can surface it.
 */
export const runNativeHookFastPath = (
  host: NativeHostArg,
  payload: string,
  options: NativeHookOptions = {},
): NativeHookFastPathResult => {
  const env = options.env ?? process.env;
  const toggle = nativeHookToggle(env);
  if (!toggle.enabled) return { handled: false, reason: "disabled" };

  const hostLabel = options.hostLabel ?? host;
  const resolved = resolveNativeBinary(options);
  if (!resolved) {
    const explicitBin = env[NATIVE_BIN_ENV]?.trim();
    const cause = explicitBin
      ? `${NATIVE_BIN_ENV} points to missing binary ${explicitBin}`
      : "workit-native binary not found";
    if (toggle.explicit === "on" || Boolean(explicitBin)) {
      recordNativeFallback(hostLabel, cause, env);
    }
    return { handled: false, reason: "missing", cause };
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

  const spawnErr =
    run.error &&
    !(
      (run.error as NodeJS.ErrnoException).code === "EPIPE" &&
      !run.signal &&
      (run.status === 0 || run.status === NATIVE_NEEDS_RUNTIME_EXIT)
    )
      ? run.error
      : null;

  if (spawnErr) {
    const cause = `spawn error: ${spawnErr.message}`;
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
    if (out === "" && host === "claude-code") {
      try {
        const parsed = JSON.parse(payload) as { hook_event_name?: unknown };
        if (parsed.hook_event_name === "PreCompact" || parsed.hook_event_name === "PostCompact") {
          return { handled: true, stdout: "", exitCode: 0 };
        }
      } catch {
        //
      }
    }
    if (isHookAnswer(out)) return { handled: true, stdout: `${out}\n`, exitCode: 0 };
    const cause = `no hook answer on exit 0: ${out.slice(0, 80)}`;
    recordNativeFallback(hostLabel, cause, env);
    return { handled: false, reason: "broken", cause };
  }
  const cause = `unexpected exit ${run.status ?? "unknown"}: ${(run.stderr ?? "").trim().slice(0, 200)}`;
  recordNativeFallback(hostLabel, cause, env);
  return { handled: false, reason: "broken", cause };
};
