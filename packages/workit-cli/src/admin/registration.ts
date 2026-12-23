// Registration merge helpers for the OpenCode installer (RR-06).
// Pure functions: accept the existing user config, return the deduplicated
// config PLUS the explicit list of keys changed. Unrelated user settings are
// never rewritten — their values round-trip JSON-identical. The install
// scripts (`packages/workit-core/scripts/install-*-plugin.sh`) import these so
// there is exactly one source of truth for registration merging.

import { legacyName } from "../install/legacy-scope";

/** Canonical published OpenCode plugin identity (OpenCode resolves from npm). */
export const OPENCODE_NPM_PIN = "@workit-dev/opencode";

export interface MergeResult<T> {
  config: T;
  changed: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Exact identity match — `name` or `name@version` — never a substring (D3). */
const named = (s: string, name: string) => s === name || s.startsWith(`${name}@`);

/** True for the OpenCode plugin under its name up to 14.x: Workit's to remove, never a pin to keep. */
const isOldScopePlugin = (s: string): boolean => {
  const name = legacyName("opencode");
  const url = s.startsWith("file://") || s.startsWith("git+file://");
  return named(s, name) || (url && `${s}/`.includes(`/node_modules/${name}/`));
};

/**
 * True when a plugin identity is a Workit entry of any name it had. Matched by exact identity,
 * never by substring: an unrelated plugin whose id merely contains "workit"
 * is preserved (D3), and so is npm's own `workit`: Workit never wrote a bare
 * name. Path-style identities are
 * compared with normalized separators so a Windows file:// pin (backslashes)
 * still matches the packages/workit-* path checks.
 */
export function isWorkitPlugin(value: unknown): boolean {
  return isOldScopePlugin(String(value).replaceAll("\\", "/")) || isCurrentWorkitPlugin(value);
}

/** The same for the names in use since 1.0.0: what setup keeps, upgrade updates and doctor checks. */
export function isCurrentWorkitPlugin(value: unknown): boolean {
  const s = String(value).replaceAll("\\", "/");
  const url = s.startsWith("file://") || s.startsWith("git+file://");
  const pkgPath =
    /\/(?:packages\/workit-(?:opencode|cursor)|node_modules\/@workit-dev\/(?:opencode|cursor))(?:\/|$)/.test(
      s,
    );
  return named(s, "@workit-dev/opencode") || named(s, "@workit-dev/cursor") || (url && pkgPath);
}

/** Deduplicate every Workit plugin identity to one pin. */
export function mergeOpenCodePlugins(plugins: unknown, pin: string): MergeResult<unknown[]> {
  const existing = Array.isArray(plugins) ? plugins : typeof plugins === "string" ? [plugins] : [];
  const config = [pin, ...existing.filter((p) => !isWorkitPlugin(p))];
  const changed = JSON.stringify(config) !== JSON.stringify(existing) ? ["plugins"] : [];
  return { config, changed };
}

/**
 * Merge an existing OpenCode config with a pin; preserve unrelated keys. The
 * Workit entry lives in the V2 `plugins` key. A Workit entry found under the
 * deprecated `plugin` key moves to `plugins`; other entries there stay put
 * (the key is dropped once empty). `changed` names `plugins` when it was
 * written and `plugin` when the deprecated key lost an entry.
 */
export function mergeOpenCodeConfig(
  config: unknown,
  pin: string,
): MergeResult<Record<string, unknown>> {
  const base = isRecord(config) ? { ...config } : {};
  const changed: string[] = [];

  const plugins = mergeOpenCodePlugins(base.plugins, pin);
  const hadLegacy = base.plugin !== undefined;
  const legacy = Array.isArray(base.plugin)
    ? base.plugin
    : typeof base.plugin === "string"
      ? [base.plugin]
      : [];
  const legacyRest = legacy.filter((p) => !isWorkitPlugin(p));
  const legacyMoved = legacyRest.length !== legacy.length;
  // A legacy Workit entry carries a different pin shape, so rewrite whenever it moves.
  if (plugins.changed.length > 0 || legacyMoved) {
    base.plugins = plugins.config;
    changed.push("plugins");
  }
  if (legacyMoved) {
    if (legacyRest.length > 0) base.plugin = legacyRest;
    else if (hadLegacy) delete base.plugin;
    changed.push("plugin");
  }

  return { config: base, changed };
}
