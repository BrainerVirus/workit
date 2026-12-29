// Default-on (opt-out via `WORKIT_NATIVE_WASM=0` or `WORKIT_NATIVE=0`)
// discovery, process-cached instantiation, and fallback telemetry for `wk-wasm`
// (#1254 Slice 12). Kept separate from `wk-wasm.ts` so `wk-wasm.ts` stays
// importable directly under Node 24 native TypeScript execution without
// extensionless relative `.ts` imports.
import { statSync } from "node:fs";
import path from "node:path";
import { installRoot } from "./cli-locate";
import {
  NATIVE_ENV,
  parseNativeToggle,
  recordNativeFallback,
  type NativeToggleState,
} from "./native-bin";
import { loadWkWasmFromFile, type WasmJudgeResult, type WkWasm } from "./wk-wasm";

export type { WasmJudgeResult, WkWasm };

export const NATIVE_WASM_ENV = "WORKIT_NATIVE_WASM";
export const NATIVE_WASM_PATH_ENV = "WORKIT_WASM_PATH";

export type WasmArtifactSource = "env" | "bundled" | "checkout";

export interface ResolvedWasmArtifact {
  path: string;
  source: WasmArtifactSource;
}

export interface ResolveWasmOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Host plugin / package root directories (`assets/wk_wasm.wasm`, `dist/wk_wasm.wasm`). */
  pluginRoots?: readonly string[];
  /** Optional monorepo checkout root (`target/wasm32-unknown-unknown/{release,debug}/wk_wasm.wasm`). */
  checkoutRoot?: string | null;
  exists?: (file: string) => boolean;
}

export interface OptInWkWasmOptions extends ResolveWasmOptions {
  /** Telemetry label written to `<state>/hook-runs/<host>__native_fallback__failed.json`. */
  hostLabel?: string;
}

/** Returns the effective toggle state for WebAssembly judging (`WORKIT_NATIVE_WASM` / `WORKIT_NATIVE`). */
export const nativeWasmToggle = (env: NodeJS.ProcessEnv = process.env): NativeToggleState =>
  parseNativeToggle(env[NATIVE_WASM_ENV], env[NATIVE_ENV]);

/** Returns true when WebAssembly judging is enabled (default-on; opt out with `=0`/`false`/`off`). */
export const isNativeWasmEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  nativeWasmToggle(env).enabled;

const isRegularFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * Resolves `wk_wasm.wasm` in deterministic order:
 *   1. `WORKIT_WASM_PATH` (if set, never falls through when absent);
 *   2. Bundled host plugin / install root (`assets/wk_wasm.wasm`, then `dist/wk_wasm.wasm`);
 *   3. `<checkoutRoot>/target/wasm32-unknown-unknown/{release,debug}/wk_wasm.wasm`.
 */
export function resolveWkWasmPath(options: ResolveWasmOptions = {}): ResolvedWasmArtifact | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? isRegularFile;

  const explicit = env[NATIVE_WASM_PATH_ENV]?.trim();
  if (explicit) return exists(explicit) ? { path: explicit, source: "env" } : null;

  const ownedRoot = (() => {
    try {
      return installRoot(env, platform);
    } catch {
      return null;
    }
  })();

  const bundledRoots: string[] = [];
  const addRoot = (root: string | null | undefined) => {
    const trimmed = root?.trim();
    if (trimmed && !bundledRoots.includes(trimmed)) bundledRoots.push(trimmed);
  };
  for (const root of options.pluginRoots ?? []) addRoot(root);
  addRoot(env.WORKIT_PLUGIN_ROOT);
  addRoot(ownedRoot);

  for (const root of bundledRoots) {
    for (const sub of ["assets", "dist"] as const) {
      const candidate = path.join(root, sub, "wk_wasm.wasm");
      if (exists(candidate)) return { path: candidate, source: "bundled" };
    }
  }

  if (options.checkoutRoot) {
    for (const profile of ["release", "debug"] as const) {
      const candidate = path.join(
        options.checkoutRoot,
        "target",
        "wasm32-unknown-unknown",
        profile,
        "wk_wasm.wasm",
      );
      if (exists(candidate)) return { path: candidate, source: "checkout" };
    }
  }
  return null;
}

type CachedWasmEntry = { ok: true; wasm: WkWasm } | { ok: false };

const optInCache = new Map<string, CachedWasmEntry>();

const wasmCacheKey = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  explicitMode: NativeToggleState["explicit"],
  options: OptInWkWasmOptions,
): string => {
  const ownedRoot = (() => {
    try {
      return installRoot(env, platform);
    } catch {
      return "";
    }
  })();
  return [
    options.hostLabel ?? "opencode_wasm",
    platform,
    explicitMode,
    env[NATIVE_WASM_PATH_ENV]?.trim() ?? "",
    env.WORKIT_PLUGIN_ROOT?.trim() ?? "",
    ownedRoot,
    options.checkoutRoot ?? "",
    (options.pluginRoots ?? []).join("\0"),
  ].join("\n");
};

/** Disposes cached opt-in `WkWasm` instances and clears the lookup cache. */
export function resetWkWasmCache(): void {
  for (const entry of optInCache.values()) {
    if (entry.ok) {
      try {
        entry.wasm.dispose();
      } catch {
        //
      }
    }
  }
  optInCache.clear();
}

/**
 * Returns a process-cached `WkWasm` instance when WebAssembly judging is enabled
 * (default-on; opt out via `WORKIT_NATIVE_WASM=0` or `WORKIT_NATIVE=0`).
 * Does zero filesystem I/O when opted out. When the artifact is absent under
 * default-on, falls back silently to TS; an explicitly forced flag, an explicit
 * missing `WORKIT_WASM_PATH`, or a corrupt/unloadable artifact records fallback
 * telemetry once per configuration.
 */
export function getOptInWkWasm(options: OptInWkWasmOptions = {}): WkWasm | null {
  const env = options.env ?? process.env;
  const toggle = nativeWasmToggle(env);
  if (!toggle.enabled) return null;

  const platform = options.platform ?? process.platform;
  const useCache = !options.exists;
  const key = useCache ? wasmCacheKey(env, platform, toggle.explicit, options) : "";
  if (useCache) {
    const cached = optInCache.get(key);
    if (cached) return cached.ok ? cached.wasm : null;
  }

  const hostLabel = options.hostLabel ?? "opencode_wasm";
  const resolved = resolveWkWasmPath(options);
  if (!resolved) {
    const explicit = env[NATIVE_WASM_PATH_ENV]?.trim();
    if (toggle.explicit === "on" || Boolean(explicit)) {
      const cause = explicit
        ? `${NATIVE_WASM_PATH_ENV} points to missing artifact ${explicit}`
        : "wk_wasm.wasm artifact not found";
      recordNativeFallback(hostLabel, cause, env);
    }
    if (useCache) optInCache.set(key, { ok: false });
    return null;
  }

  try {
    const wasm = loadWkWasmFromFile(resolved.path);
    if (useCache) optInCache.set(key, { ok: true, wasm });
    return wasm;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordNativeFallback(hostLabel, `failed to load wk_wasm.wasm (${resolved.path}): ${msg}`, env);
    if (useCache) optInCache.set(key, { ok: false });
    return null;
  }
}
