// Native Google Antigravity + T3 Code plugin installation, discovery, and
// removal helpers.
//
// Antigravity loads plugins from `<GEMINI_HOME || ~/.gemini>/config/plugins/<name>`.
// T3 Code runs Antigravity with an isolated `--gemini-dir` under
// `<T3_USERDATA_DIR || (T3CODE_HOME || ~/.t3)/userdata>/providers/antigravity/<hash>/config/`
// where `mcp_config.json` is symlinked from `~/.gemini/config/`, but
// `plugins/` is a separate directory. Installing Workit therefore populates
// `<geminiHome>/config/plugins/workit` and symlinks (or copies on Windows)
// into every discovered T3 Code Antigravity provider `config/plugins/workit`.
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { ownFile } from "@workit-dev/core/src/core/compiled";
import { serveWithoutNode } from "@workit-dev/core/src/core/mcp-start.mjs";
import { t3UserdataDir } from "@workit-dev/core/src/hooks/t3-state";
import { cpSync, mkdirSync, rmSync, symlinkSync } from "./guarded-fs";

const PLUGIN_NAME = "workit";
const PACKAGE_NAME = "@workit-dev/antigravity";

const PAYLOAD_ENTRIES = [
  "plugin.json",
  "hooks.json",
  "mcp_config.json",
  "package.json",
  "rules",
  "bin",
  "dist",
  "skills",
] as const;

const normalizePathForCompare = (candidate: string): string => {
  const resolved = path.resolve(candidate);
  try {
    return path.join(realpathSync(path.dirname(resolved)), path.basename(resolved));
  } catch {
    return resolved;
  }
};

export const isSameAntigravityPath = (a: string, b: string): boolean =>
  path.resolve(a) === path.resolve(b) || normalizePathForCompare(a) === normalizePathForCompare(b);

const isInsideDir = (candidate: string, root: string): boolean => {
  const check = (child: string, parent: string): boolean => {
    const rel = path.relative(parent, child);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  if (check(path.resolve(candidate), path.resolve(root))) return true;
  return check(normalizePathForCompare(candidate), normalizePathForCompare(root));
};

const isT3AntigravityProviderDir = (
  candidate: string,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean => {
  const roots = [
    path.join(t3UserdataDir(home, env), "providers", "antigravity"),
    path.join(home, ".t3", "userdata", "providers", "antigravity"),
  ];
  return roots.some((root) => isInsideDir(candidate, root));
};

const antigravityHomeDir = (home: string, env: NodeJS.ProcessEnv = process.env): string => {
  const explicit = env.GEMINI_HOME?.trim();
  // Inside T3 Code, GEMINI_HOME points at an isolated provider directory under
  // `<t3Userdata>/providers/antigravity/<hash>` whose `config/plugins/workit`
  // symlinks to the canonical `~/.gemini/config/plugins/workit`. Installing
  // into GEMINI_HOME there would self-symlink and wipe the bundle.
  if (explicit && !isT3AntigravityProviderDir(explicit, home, env)) return explicit;
  return path.join(home, ".gemini");
};

const antigravityPluginsDir = (home: string, env: NodeJS.ProcessEnv = process.env): string =>
  path.join(antigravityHomeDir(home, env), "config", "plugins");

export const antigravityWorkitPluginDir = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string => path.join(antigravityPluginsDir(home, env), PLUGIN_NAME);

/** Every discovered T3 Code Antigravity provider `config/plugins` directory. */
export const t3AntigravityPluginDirs = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] => {
  const root = path.join(t3UserdataDir(home, env), "providers", "antigravity");
  if (!existsSync(root)) return [];
  const dirs: string[] = [];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const configDir = path.join(root, entry.name, "config");
      if (existsSync(configDir)) dirs.push(path.join(configDir, "plugins"));
    }
  } catch {
    return [];
  }
  return dirs.toSorted();
};

export const isWorkitAntigravityPluginDir = (dir: string): boolean => {
  try {
    if (!existsSync(path.join(dir, "plugin.json"))) return false;
    if (!existsSync(path.join(dir, "hooks.json"))) return false;
    if (!existsSync(path.join(dir, "dist", "workit-hook.js"))) return false;
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      name?: unknown;
    };
    return pkg.name === PACKAGE_NAME;
  } catch {
    return false;
  }
};

export const antigravityWorkitVersion = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null => {
  const dir = antigravityWorkitPluginDir(home, env);
  if (!isWorkitAntigravityPluginDir(dir)) return null;
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
};

/** T3 Code Antigravity provider `config/plugins/workit` paths missing a valid link/copy. */
export const missingT3AntigravityLinks = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] => {
  const canonical = antigravityWorkitPluginDir(home, env);
  let canonicalReal: string | null = null;
  try {
    canonicalReal = existsSync(canonical) ? realpathSync(canonical) : null;
  } catch {
    canonicalReal = null;
  }
  const missing: string[] = [];
  for (const pluginsDir of t3AntigravityPluginDirs(home, env)) {
    const linkPath = path.join(pluginsDir, PLUGIN_NAME);
    if (isSameAntigravityPath(linkPath, canonical)) continue;
    if (!isWorkitAntigravityPluginDir(linkPath)) {
      missing.push(linkPath);
      continue;
    }
    if (canonicalReal) {
      try {
        if (realpathSync(linkPath) !== canonicalReal && lstatSync(linkPath).isSymbolicLink()) {
          missing.push(linkPath);
        }
      } catch {
        missing.push(linkPath);
      }
    }
  }
  return missing;
};

export const isAntigravityWorkitInstalled = (
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): boolean =>
  isWorkitAntigravityPluginDir(antigravityWorkitPluginDir(home, env)) &&
  missingT3AntigravityLinks(home, env).length === 0;

/** Resolve the built `@workit-dev/antigravity` package directory on disk. */
export const resolveAntigravitySourceDir = (
  env: NodeJS.ProcessEnv = process.env,
): string | null => {
  // Explicit empty WORKIT_ANTIGRAVITY_DIR disables local discovery so callers
  // (and tests) can force the npm `npx` install path.
  if (Object.hasOwn(env, "WORKIT_ANTIGRAVITY_DIR") && env.WORKIT_ANTIGRAVITY_DIR === "") {
    return null;
  }
  const here = path.dirname(ownFile(import.meta.url));
  const candidates = [
    env.WORKIT_ANTIGRAVITY_DIR?.trim(),
    path.resolve(here, "..", "..", "..", "workit-antigravity"),
    path.resolve(here, "..", "..", "workit-antigravity"),
    path.resolve(here, "..", "..", "antigravity"),
    path.resolve(here, "..", "..", "node_modules", "@workit-dev", "antigravity"),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    if (isWorkitAntigravityPluginDir(candidate)) return candidate;
  }
  return null;
};

/**
 * Copies the built `@workit-dev/antigravity` bundle into
 * `<geminiHome>/config/plugins/workit` and symlinks (or copies on Windows)
 * into every T3 Code Antigravity provider `config/plugins/workit`.
 */
export const installAntigravityPlugin = (
  options: {
    sourceDir?: string;
    home?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): { canonical: string; linked: string[] } => {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? os.homedir();
  const source = options.sourceDir ?? resolveAntigravitySourceDir(env);
  if (!source || !isWorkitAntigravityPluginDir(source)) {
    throw new Error(
      "built @workit-dev/antigravity package not found; run `bun packages/workit-antigravity/scripts/build.ts` or install @workit-dev/antigravity",
    );
  }
  const canonical = antigravityWorkitPluginDir(home, env);
  mkdirSync(path.dirname(canonical), { recursive: true });
  rmSync(canonical, { recursive: true, force: true });
  mkdirSync(canonical, { recursive: true });
  for (const entry of PAYLOAD_ENTRIES) {
    const src = path.join(source, entry);
    if (existsSync(src)) cpSync(src, path.join(canonical, entry), { recursive: true });
  }
  serveWithoutNode(canonical);

  const linked: string[] = [];
  for (const pluginsDir of t3AntigravityPluginDirs(home, env)) {
    const linkPath = path.join(pluginsDir, PLUGIN_NAME);
    if (isSameAntigravityPath(linkPath, canonical)) continue;
    mkdirSync(pluginsDir, { recursive: true });
    rmSync(linkPath, { recursive: true, force: true });
    if (process.platform === "win32") {
      cpSync(canonical, linkPath, { recursive: true });
    } else {
      symlinkSync(canonical, linkPath, "dir");
    }
    linked.push(linkPath);
  }
  return { canonical, linked };
};

/** Paths currently installed for Workit on Antigravity (canonical + T3 provider links). */
export const installedAntigravityPaths = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] => {
  const found: string[] = [];
  const canonical = antigravityWorkitPluginDir(home, env);
  const canonicalResolved = path.resolve(canonical);
  let canonicalReal: string | null = null;
  try {
    canonicalReal = existsSync(canonical) ? realpathSync(canonical) : null;
  } catch {
    canonicalReal = null;
  }
  if (existsSync(canonical) && isWorkitAntigravityPluginDir(canonical)) found.push(canonical);
  for (const pluginsDir of t3AntigravityPluginDirs(home, env)) {
    const linkPath = path.join(pluginsDir, PLUGIN_NAME);
    if (isSameAntigravityPath(linkPath, canonical)) continue;
    try {
      const stat = lstatSync(linkPath);
      if (stat.isSymbolicLink()) {
        // Only collect a symlink if it points at Workit's canonical plugin dir
        // (even when dangling) or resolves to a verified Workit plugin bundle.
        const rawTarget = path.resolve(path.dirname(linkPath), readlinkSync(linkPath));
        const pointsToCanonical =
          rawTarget === canonicalResolved ||
          (canonicalReal !== null && rawTarget === canonicalReal);
        if (pointsToCanonical || isWorkitAntigravityPluginDir(linkPath)) {
          found.push(linkPath);
        }
      } else if (isWorkitAntigravityPluginDir(linkPath)) {
        found.push(linkPath);
      }
    } catch {
      // Not present.
    }
  }
  return found;
};
