import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isCompiled } from "@workit-dev/core/src/core/compiled";
import { startWithoutNode } from "@workit-dev/core/src/core/hook-start.mjs";
import {
  HOOK_NODE_FLOOR,
  compareVersions as compareNodeVersions,
  parseNodeVersion,
} from "@workit-dev/core/src/core/node-resolve.mjs";
import { NPM_STAND_IN } from "../install/node";
import { mkdirSync, writeRefusal } from "./guarded-fs";
import {
  CODEX_MARKETPLACE,
  CODEX_MARKETPLACE_URL,
  CODEX_MARKETPLACES,
  codexMigrationSteps,
  isCanonicalCodexPackage,
  isWorkitRepository,
} from "../upgrade/codex-marketplace";

import {
  antigravityWorkitPluginDir,
  isAntigravityWorkitInstalled,
  isSameAntigravityPath,
  resolveAntigravitySourceDir,
  t3AntigravityPluginDirs,
} from "./antigravity-install";

export type HostId = "opencode" | "codex" | "claude-code" | "antigravity";

/** A reviewed argv vector. Arguments are never composed into a shell string. */
export type HostInstallCommand = {
  command: string;
  args: string[];
  cwd?: string;
  purpose: string;
  skipWhenOutputIncludes?: string;
};

export type HostCommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type HostCommandRunner = (step: HostInstallCommand) => HostCommandResult;
export type HostCommandContext = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** How long the command may run (default: a minute). */
  timeoutMs?: number;
};

/** Why a host command cannot run: one text for the install and uninstall plans and their apply. */
export const missingExecutable = (name: string): string =>
  path.isAbsolute(name) || name.includes("/") || name.includes("\\")
    ? `${name} does not exist or is not executable`
    : `${name} executable was not found on PATH or supported user bin directories`;

export function hostCommand(
  name: string,
  args: string[],
  options: HostInstallOptions = {},
): HostInstallCommand {
  const own = ownNodeCommand(name, args);
  if (own) return { ...own, cwd: options.cwd, purpose: `${name} CLI` };
  const executable = findHostExecutable(name, options);
  if (!executable && name === "npm" && isCompiled())
    return {
      command: process.execPath,
      args: [NPM_STAND_IN, ...args],
      cwd: options.cwd,
      purpose: "npm's registry",
    };
  if (!executable) throw new Error(missingExecutable(name));
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable)) {
    // Volta's .cmd hands the command's own name to volta.exe.
    if (/^volta run %~n0 /m.test(readTextOr(executable)) && name !== "volta")
      return { ...hostCommand("volta", ["run", name, ...args], options), purpose: `${name} CLI` };
    const script = resolveWindowsShimScript(executable);
    if (!script) throw new Error(`could not resolve the ${name} Windows shim to what it starts`);
    if (/\.exe$/i.test(script))
      return { command: script, args, cwd: options.cwd, purpose: `${name} CLI` };
    const node = ownNode() ?? findHostExecutable("node", options);
    if (!node) throw new Error(`Node.js is required to run the ${name} Windows shim`);
    return { command: node, args: [script, ...args], cwd: options.cwd, purpose: `${name} CLI` };
  }
  return { command: executable, args, cwd: options.cwd, purpose: `${name} CLI` };
}

/** What a `.cmd` shim starts: a script for Node, a program, or (classic Yarn) another shim. */
export function resolveWindowsShimEntry(
  contents: string,
  shim: string,
  exists: (candidate: string) => boolean = existsSync,
): string | null {
  const root = path.win32.dirname(shim);
  const matches = contents.matchAll(
    /(?:%~?dp0%?[\\/]|[a-z]:[^"'\r\n]*node_modules[\\/])[^"'\r\n]+?\.(?:[cm]?js|exe|cmd)(?=["'\s]|$)/gi,
  );
  for (const match of matches) {
    const raw = match[0].replace(/%~?dp0%?/gi, root);
    const candidate = path.win32.resolve(root, raw);
    // npm.cmd first asks this script for a prefix, then starts npm-cli.js.
    if (/^(?:npm-prefix\.js|node\.exe)$/i.test(path.win32.basename(candidate))) continue;
    if (exists(candidate)) return candidate;
  }
  return null;
}

const readTextOr = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

const resolveWindowsShimScript = (shim: string, depth = 0): string | null => {
  const entry = resolveWindowsShimEntry(readTextOr(shim), shim);
  if (!entry || !/\.cmd$/i.test(entry)) return entry;
  return depth < 3 ? resolveWindowsShimScript(entry, depth + 1) : null;
};

export type HostInstallOptions = {
  home?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  packageVersion?: string;
  alreadyInstalled?: boolean;
  targetDir?: string;
  mode?: "install" | "upgrade";
  /** Also reinstall a registered install whose plugin files are missing or broken
   *  (Claude Code); without it a registered host plans nothing, as setup does. */
  repair?: boolean;
};

/** Claude Code reads the git-hosted marketplace at the repo root
 * (`.claude-plugin/marketplace.json`, name `workit`); its entry installs the
 * published npm package. */
const CLAUDE_MARKETPLACE_REPO = "BrainerVirus/workit";
export const CLAUDE_MARKETPLACE_NAME = "workit";
const CLAUDE_PLUGIN_ID = `workit@${CLAUDE_MARKETPLACE_NAME}`;
const validPackageVersion = (value: string): boolean =>
  value === "latest" || /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value);

/** The Node that runs Workit, when the host packages accept it; null under Bun or compiled. */
const ownNode = (): string | null => {
  const version = parseNodeVersion(process.versions.node);
  return /^node(?:-\d+)?(?:\.exe)?$/i.test(path.basename(process.execPath)) &&
    version &&
    compareNodeVersions(version, HOOK_NODE_FLOOR) >= 0
    ? process.execPath
    : null;
};

/** `node`, and the `npx` beside it, as Workit's own Node runs them; null: take PATH's. */
export const ownNodeCommand = (
  name: string,
  args: string[],
): { command: string; args: string[] } | null => {
  const node = ownNode();
  if (!node || (name !== "node" && name !== "npx")) return null;
  if (name === "node") return { command: node, args };
  const windows = process.platform === "win32";
  const npx = path.join(path.dirname(node), windows ? "npx.cmd" : "npx");
  if (!existsSync(npx)) return null;
  const script = windows ? resolveWindowsShimScript(npx) : realpathSync(npx);
  if (script && /\.[cm]?js$/i.test(script)) return { command: node, args: [script, ...args] };
  return windows ? null : { command: npx, args };
};

/** The version of a Node below the floor; null when it is new enough or does not say. */
const oldNodeVersion = (node: string): string | null => {
  const run = spawnSync(node, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
    windowsHide: true,
  });
  const said = (run.stdout ?? "").trim();
  const version = parseNodeVersion(said);
  return version && compareNodeVersions(version, HOOK_NODE_FLOOR) < 0
    ? said.replace(/^v/, "")
    : null;
};

/** One line for a PATH whose Node is too old while no newer one runs Workit, else null. */
export const oldNodeProblem = (options: HostInstallOptions): string | null => {
  if (ownNode()) return null;
  const node = findHostExecutable("node", options);
  const version = node && oldNodeVersion(node);
  return version
    ? `Workit needs Node.js 24 or newer, but found Node ${version} at ${node}: switch this terminal to Node 24 (install it first if you have none) and run this again`
    : null;
};

/** The Node a host package installs with: Workit's own, else PATH's. */
const installerNode = (options: HostInstallOptions): string => {
  const problem = oldNodeProblem(options);
  if (problem) throw new Error(problem);
  const node = ownNode() ?? findHostExecutable("node", options);
  if (!node) throw new Error("Workit host packages require Node.js 24+; install Node.js and retry");
  return node;
};

const nodePrerequisite = (options: HostInstallOptions): HostInstallCommand => {
  const node = installerNode(options);
  return {
    command: node,
    args: [
      "-e",
      'const v=Number(process.versions.node.split(".")[0]);if(v<24){console.error(`Workit host packages require Node.js 24+ (found ${process.versions.node})`);process.exit(1)}',
    ],
    cwd: options.cwd,
    purpose: "Check the Node.js 24+ package runtime requirement",
  };
};

/** Resolve host executables through PATH plus common user-level Node managers. */
export function findHostExecutable(
  name: string,
  options: { home?: string; env?: NodeJS.ProcessEnv } = {},
): string | null {
  // An absolute or explicitly relative executable is used as given, never searched on PATH.
  if (path.isAbsolute(name) || name.includes("/") || name.includes("\\")) {
    try {
      if (!statSync(name).isFile()) return null;
      if (process.platform !== "win32") accessSync(name, constants.X_OK);
      return name;
    } catch {
      return null;
    }
  }
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? os.homedir();
  // npm puts a shell script without a suffix beside each .cmd: Windows cannot start it.
  const suffixes = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  // A copy of Windows' environment keeps its spelling, `Path`.
  const spelled = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const dirs = (env.PATH ?? env[spelled] ?? "").split(path.delimiter).filter(Boolean);
  dirs.push(path.join(home, ".local", "bin"), path.join(home, ".asdf", "shims"));
  for (const [base, tail] of [
    [path.join(home, ".local", "share", "fnm", "node-versions"), path.join("installation", "bin")],
    [path.join(home, ".nvm", "versions", "node"), "bin"],
  ] as const) {
    try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.push(path.join(base, entry.name, tail));
      }
    } catch {
      // A missing version-manager directory is normal.
    }
  }
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = path.join(dir, `${name}${suffix}`);
      try {
        if (statSync(candidate).isFile()) {
          if (process.platform === "win32") return candidate;
          accessSync(candidate, constants.X_OK);
          return candidate;
        }
      } catch {
        // Continue through PATH entries and platform shims.
      }
    }
  }
  return null;
}

/**
 * Why a host's own JSON file cannot be read, as `cannot read <file>: <why>:
 * not repaired`; null when it is missing or readable. `shape` names a key
 * with the wrong shape. Nothing plans a rewrite of a file it cannot read.
 */
const hostFileProblem = (
  file: string,
  shape: (value: Record<string, unknown>) => string | null = () => null,
): string | null => {
  if (!existsSync(file)) return null;
  const problem = (why: string) => `cannot read ${file}: ${why}: not repaired`;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return problem("not readable");
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return problem("not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return problem("not a JSON object");
  const why = shape(value as Record<string, unknown>);
  return why ? problem(why) : null;
};

const OPENCODE_PLUGIN_SCOPE = "@workit-dev";
const OPENCODE_PLUGIN_NAME = "opencode";

const packageVersionAt = (root: string, name: string): string | null => {
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      name?: unknown;
      version?: unknown;
    };
    return pkg.name === name && typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
};

const compareVersions = (a: string, b: string): number => {
  const pa = a.split(/[.+-]/).map((n) => Number(n) || 0);
  const pb = b.split(/[.+-]/).map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
};

/** OpenCode's own cache root (`$XDG_CACHE_HOME/opencode`, default `~/.cache/opencode`). */
const openCodeCacheDir = (home: string, env: NodeJS.ProcessEnv = process.env): string =>
  path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "opencode");

const subdirs = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
};

/**
 * The newest workit-opencode package OpenCode installed for itself for the
 * floating pin Workit writes (`@latest`). OpenCode 2.x keeps each resolve under
 * `npm/<scope>/<name>@latest/<stamp>/node_modules`, 1.x under
 * `packages/<scope>/<name>@latest/node_modules` (both measured on installed
 * hosts). An exact-version pin's cache is not the floating install. Read-only.
 */
export const openCodeInstalledPlugin = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): { root: string; version: string } | null => {
  const name = `${OPENCODE_PLUGIN_SCOPE}/${OPENCODE_PLUGIN_NAME}`;
  const cache = openCodeCacheDir(home, env);
  const specDirs = (layout: string): string[] =>
    subdirs(path.join(cache, layout, OPENCODE_PLUGIN_SCOPE)).filter(
      (dir) => path.basename(dir) === `${OPENCODE_PLUGIN_NAME}@latest`,
    );
  const installs = [...specDirs("npm").flatMap(subdirs), ...specDirs("packages")].map((dir) =>
    path.join(dir, "node_modules", OPENCODE_PLUGIN_SCOPE, OPENCODE_PLUGIN_NAME),
  );
  let best: { root: string; version: string } | null = null;
  for (const root of installs) {
    const version = packageVersionAt(root, name);
    if (version && (!best || compareVersions(version, best.version) > 0)) best = { root, version };
  }
  return best;
};

const compareSubdirNewestFirst = (a: string, b: string): number => {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const diff = Number(b) - Number(a);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
};

/**
 * Installed `@workit-dev/opencode` package directories in OpenCode's cache,
 * ordered newest-first (by installed semver, then timestamp/spec subdir).
 * Scans OpenCode 2.x (`npm/@workit-dev/opencode@<spec>[/<stamp>]/node_modules/@workit-dev/opencode`),
 * OpenCode 1.x (`packages/@workit-dev/opencode@<spec>/node_modules/@workit-dev/opencode`),
 * and the legacy flat `node_modules/@workit-dev/opencode` layout. Read-only.
 */
export const openCodeInstalledPluginRoots = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] => {
  const name = `${OPENCODE_PLUGIN_SCOPE}/${OPENCODE_PLUGIN_NAME}`;
  const cache = openCodeCacheDir(home, env);
  const specPrefix = `${OPENCODE_PLUGIN_NAME}@`;
  const matchingSpecDirs = (layout: string): string[] =>
    subdirs(path.join(cache, layout, OPENCODE_PLUGIN_SCOPE)).filter((dir) => {
      const base = path.basename(dir);
      return base === OPENCODE_PLUGIN_NAME || base.startsWith(specPrefix);
    });

  const candidates: Array<{ root: string; version: string | null; stamp: string; spec: string }> =
    [];
  const pushCandidate = (root: string, stamp: string, spec: string) => {
    if (!existsSync(root)) return;
    candidates.push({ root, version: packageVersionAt(root, name), stamp, spec });
  };

  for (const specDir of matchingSpecDirs("npm")) {
    const spec = path.basename(specDir);
    for (const stampDir of subdirs(specDir)) {
      pushCandidate(
        path.join(stampDir, "node_modules", OPENCODE_PLUGIN_SCOPE, OPENCODE_PLUGIN_NAME),
        path.basename(stampDir),
        spec,
      );
    }
    pushCandidate(
      path.join(specDir, "node_modules", OPENCODE_PLUGIN_SCOPE, OPENCODE_PLUGIN_NAME),
      "",
      spec,
    );
  }
  for (const specDir of matchingSpecDirs("packages")) {
    pushCandidate(
      path.join(specDir, "node_modules", OPENCODE_PLUGIN_SCOPE, OPENCODE_PLUGIN_NAME),
      "",
      path.basename(specDir),
    );
  }
  pushCandidate(
    path.join(cache, "node_modules", OPENCODE_PLUGIN_SCOPE, OPENCODE_PLUGIN_NAME),
    "",
    "",
  );

  candidates.sort((a, b) => {
    if (a.version && b.version) {
      const cmp = compareVersions(b.version, a.version);
      if (cmp !== 0) return cmp;
    } else if (a.version !== b.version) {
      return a.version ? -1 : 1;
    }
    const stampCmp = compareSubdirNewestFirst(a.stamp, b.stamp);
    if (stampCmp !== 0) return stampCmp;
    return compareSubdirNewestFirst(a.spec, b.spec);
  });

  return [...new Set(candidates.map((c) => c.root))];
};

export const isCodexWorkitInstalled = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean => {
  const codexHome = env.CODEX_HOME ?? path.join(home, ".codex");
  const isPackageOrVersionDirectory = (root: string): boolean => {
    if (isCanonicalCodexPackage(root)) return true;
    try {
      return readdirSync(root, { withFileTypes: true }).some(
        (entry) => entry.isDirectory() && isCanonicalCodexPackage(path.join(root, entry.name)),
      );
    } catch {
      return false;
    }
  };
  if (isPackageOrVersionDirectory(path.join(codexHome, "plugins", "workit"))) return true;
  const root = path.join(codexHome, "plugins", "cache");
  try {
    for (const marketplace of readdirSync(root, { withFileTypes: true })) {
      if (!marketplace.isDirectory()) continue;
      if (isPackageOrVersionDirectory(path.join(root, marketplace.name, "workit"))) return true;
    }
  } catch {
    return false;
  }
  return false;
};

/** Claude Code's config root (`CLAUDE_CONFIG_DIR`, default `~/.claude`). */
export const claudeConfigDir = (home: string, env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");

type ClaudeInstallScope = "user" | "project" | "local";

export type ClaudeWorkitInstall = {
  id: string;
  version: string | null;
  installPath: string;
  scope: ClaudeInstallScope;
  /** The project a project/local-scope install belongs to; null for user scope. */
  projectPath: string | null;
};

const CLAUDE_SCOPES = new Set<string>(["user", "project", "local"]);

/** A project/local install applies to `cwd` when cwd is inside its project. */
const appliesTo = (install: ClaudeWorkitInstall, cwd: string | null): boolean => {
  if (install.scope === "user") return true;
  if (cwd === null || install.projectPath === null) return false;
  const relative = path.relative(path.resolve(install.projectPath), path.resolve(cwd));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

const isCanonicalClaudePlugin = (root: string): boolean => {
  try {
    const manifest = JSON.parse(
      readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8"),
    ) as { name?: string; repository?: string | { url?: string } };
    const repository =
      typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
    return (
      manifest.name === "workit" &&
      repository?.replace(/\.git$/, "").toLowerCase() === "https://github.com/brainervirus/workit"
    );
  } catch {
    return false;
  }
};

/**
 * Workit installs recorded in Claude Code's plugin registry
 * (`<config>/plugins/installed_plugins.json`, v2: `{plugins: {"name@market":
 * [{installPath, version}]}}`). Only entries whose install directory carries
 * the canonical Workit manifest count, whatever marketplace they came from.
 * Only installs that apply here count: user scope always, project/local
 * scope only when `cwd` is inside the recorded project (`cwd: null` keeps
 * user scope only). A `--plugin-dir` pin is per-session and never recorded.
 */
export const claudeWorkitInstalls = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string | null = process.cwd(),
): ClaudeWorkitInstall[] => {
  const file = path.join(claudeConfigDir(home, env), "plugins", "installed_plugins.json");
  let registry: unknown;
  try {
    registry = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const plugins =
    registry && typeof registry === "object" && "plugins" in registry ? registry.plugins : null;
  if (!plugins || typeof plugins !== "object") return [];
  const found: ClaudeWorkitInstall[] = [];
  for (const [id, entries] of Object.entries(plugins as Record<string, unknown>)) {
    if (!id.startsWith("workit@") || !Array.isArray(entries)) continue;
    for (const entry of entries as Array<{
      installPath?: unknown;
      version?: unknown;
      scope?: unknown;
      projectPath?: unknown;
    }>) {
      if (typeof entry?.installPath !== "string" || !isCanonicalClaudePlugin(entry.installPath))
        continue;
      // Older registries omit scope; Claude's default install scope is user.
      const scope = entry.scope === undefined ? "user" : String(entry.scope);
      if (!CLAUDE_SCOPES.has(scope)) continue; // e.g. managed: not ours to change
      const install: ClaudeWorkitInstall = {
        id,
        installPath: entry.installPath,
        version:
          typeof entry.version === "string" && /^\d+\.\d+\.\d+/.test(entry.version)
            ? entry.version
            : null,
        scope: scope as ClaudeInstallScope,
        projectPath:
          scope !== "user" && typeof entry.projectPath === "string" ? entry.projectPath : null,
      };
      if (appliesTo(install, cwd)) found.push(install);
    }
  }
  return found;
};

/**
 * After an install or an update: on Linux and macOS the hooks of the installed plugin start
 * without Node (core/hook-start.mjs). Each session start of the plugin does the same.
 */
export const startClaudeHooksWithoutNode = (home: string, env: NodeJS.ProcessEnv): void => {
  for (const { installPath } of claudeWorkitInstalls(home, env))
    if (!writeRefusal(installPath)) startWithoutNode(installPath);
};

export const claudeMarketplacesFile = (home: string, env: NodeJS.ProcessEnv): string =>
  path.join(claudeConfigDir(home, env), "plugins", "known_marketplaces.json");

/** The source of a marketplace Claude Code knows (`owner/repo`, a URL or a path), null when it has none of that name. */
export const claudeMarketplaceSource = (
  home: string,
  env: NodeJS.ProcessEnv,
  name: string,
): string | null => {
  try {
    const known = JSON.parse(readFileSync(claudeMarketplacesFile(home, env), "utf8"));
    if (!known || !Object.hasOwn(known, name)) return null;
    const { repo, url, path: dir } = known[name]?.source ?? {};
    return String(repo ?? url ?? dir ?? "an unknown source");
  } catch {
    return null;
  }
};

/** An install whose plugin manifest is not there: nothing for Claude Code to load, and nothing that says whose it is. */
export const claudeFilesMissing = (installPath: unknown): boolean =>
  typeof installPath !== "string" ||
  !existsSync(path.join(installPath, ".claude-plugin", "plugin.json"));

/**
 * User-scope `workit@*` records in Claude Code's plugin registry whose files
 * are gone: registered, so Claude Code reports the plugin installed, but there
 * is nothing for it to load. Only Workit's: their marketplace is Workit's
 * repository, or carried its name and is gone too.
 */
export const claudeStaleWorkitRecords = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] => {
  let registry: { plugins?: Record<string, unknown> } | null = null;
  try {
    registry = JSON.parse(
      readFileSync(
        path.join(claudeConfigDir(home, env), "plugins", "installed_plugins.json"),
        "utf8",
      ),
    );
  } catch {
    return [];
  }
  const plugins = registry?.plugins;
  if (!plugins || typeof plugins !== "object") return [];
  return Object.entries(plugins)
    .filter(([id, entries]) => {
      if (!id.startsWith("workit@") || !Array.isArray(entries)) return false;
      const market = id.slice("workit@".length);
      const source = claudeMarketplaceSource(home, env, market);
      return (
        (source === null ? CODEX_MARKETPLACES.includes(market) : isWorkitRepository(source)) &&
        entries.some(
          (entry: { installPath?: unknown; scope?: unknown }) =>
            (entry?.scope === undefined || entry.scope === "user") &&
            claudeFilesMissing(entry?.installPath),
        )
      );
    })
    .map(([id]) => id);
};

/** Claude Code's plugin registry, when it cannot be read. */
export const claudeRegistryProblem = (home: string, env: NodeJS.ProcessEnv = process.env) =>
  hostFileProblem(
    path.join(claudeConfigDir(home, env), "plugins", "installed_plugins.json"),
    ({ plugins }) => {
      if (plugins === undefined) return null;
      if (!plugins || typeof plugins !== "object" || Array.isArray(plugins))
        return "`plugins` is not an object";
      const bad = Object.entries(plugins).find(
        ([id, entries]) => id.startsWith("workit@") && !Array.isArray(entries),
      );
      return bad ? `\`${bad[0]}\` is not a list` : null;
    },
  );

/** A Workit install Claude Code loads for this user (any project). */
export const isClaudeWorkitInstalled = (
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string | null = process.cwd(),
): boolean => claudeWorkitInstalls(home, env, cwd).length > 0;

export function installedHostApp(
  host: HostId,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = existsSync,
): boolean {
  const candidates: string[] = [];
  const pathApi = platform === "win32" ? path.win32 : path;
  if (platform === "darwin") {
    const app =
      host === "codex"
        ? "Codex.app"
        : host === "opencode"
          ? "OpenCode.app"
          : host === "antigravity"
            ? "Antigravity.app"
            : "";
    if (app) candidates.push(`/Applications/${app}`, pathApi.join(home, "Applications", app));
    if (host === "antigravity") {
      candidates.push(
        "/Applications/T3 Code.app",
        pathApi.join(home, "Applications", "T3 Code.app"),
      );
    }
  } else if (platform === "win32") {
    const local = env.LOCALAPPDATA ?? pathApi.join(home, "AppData", "Local");
    if (host === "codex") candidates.push(pathApi.join(local, "Programs", "Codex", "Codex.exe"));
    if (host === "opencode")
      candidates.push(pathApi.join(local, "Programs", "OpenCode", "OpenCode.exe"));
  }
  return candidates.some(exists);
}

/** Plan the host-native registration commands used by setup and upgrade. */
export function planHostInstall(
  host: HostId,
  options: HostInstallOptions = {},
): HostInstallCommand[] {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  const version = options.packageVersion ?? "latest";
  if (!validPackageVersion(version))
    throw new Error(`unsupported package version selector: ${version}`);
  if (options.alreadyInstalled && options.mode !== "upgrade") return [];
  const upgrading = options.mode === "upgrade";
  if (host === "codex") {
    const codexHome = env.CODEX_HOME ?? path.join(home, ".codex");
    // An install under the old marketplace name is re-registered as
    // workit@workit, by setup and upgrade alike.
    const migration = codexMigrationSteps(path.join(codexHome, "config.toml"));
    if (migration) {
      const base = hostCommand("codex", [], { home, cwd, env });
      return [
        nodePrerequisite({ home, cwd, env }),
        ...migration.map((step) => ({
          ...base,
          args: [...base.args, ...step.args],
          purpose: step.purpose,
        })),
      ];
    }
    if (!upgrading && isCodexWorkitInstalled(home, env)) return [];
    const base = hostCommand("codex", [], { home, cwd, env });
    return [
      nodePrerequisite({ home, cwd, env }),
      {
        ...base,
        args: [...base.args, "plugin", "marketplace", "list"],
        purpose: "Check whether the Workit marketplace is already registered",
      },
      {
        ...base,
        args: [
          ...base.args,
          "plugin",
          "marketplace",
          upgrading ? "upgrade" : "add",
          ...(upgrading ? [CODEX_MARKETPLACE] : [CODEX_MARKETPLACE_URL]),
        ],
        purpose: upgrading
          ? "Refresh the Workit Codex marketplace"
          : "Register the Workit Codex marketplace",
        ...(upgrading ? {} : { skipWhenOutputIncludes: CODEX_MARKETPLACE }),
      },
      {
        ...base,
        args: [...base.args, "plugin", "add", `workit@${CODEX_MARKETPLACE}`],
        purpose: upgrading ? "Refresh the Workit Codex plugin" : "Install the Workit Codex plugin",
      },
    ];
  }
  if (host === "claude-code") {
    if (!upgrading && isClaudeWorkitInstalled(home, env, null)) return [];
    const base = hostCommand("claude", [], { home, cwd, env });
    // A registered record without its files is removed before the install, so
    // the install starts from no record of Workit.
    const stale = options.repair && !upgrading ? claudeStaleWorkitRecords(home, env) : [];
    return [
      nodePrerequisite({ home, cwd, env }),
      {
        ...base,
        args: [...base.args, "plugin", "marketplace", "list", "--json"],
        purpose: "Check whether the Workit Claude Code marketplace is already registered",
      },
      upgrading
        ? {
            ...base,
            args: [...base.args, "plugin", "marketplace", "update", CLAUDE_MARKETPLACE_NAME],
            purpose: "Refresh the Workit Claude Code marketplace",
          }
        : {
            ...base,
            args: [...base.args, "plugin", "marketplace", "add", CLAUDE_MARKETPLACE_REPO],
            purpose: "Register the Workit Claude Code marketplace",
            skipWhenOutputIncludes: `"name": "${CLAUDE_MARKETPLACE_NAME}"`,
          },
      ...stale.map((id) => ({
        ...base,
        args: [...base.args, "plugin", "uninstall", id, "--scope", "user"],
        purpose: `Remove the ${id} record whose plugin files are missing`,
      })),
      {
        ...base,
        args: upgrading
          ? [...base.args, "plugin", "update", CLAUDE_PLUGIN_ID]
          : [...base.args, "plugin", "install", CLAUDE_PLUGIN_ID, "--scope", "user"],
        purpose: upgrading
          ? "Update the Workit Claude Code plugin"
          : "Install the Workit Claude Code plugin",
      },
    ];
  }
  if (host === "antigravity") {
    if (!upgrading && isAntigravityWorkitInstalled(home, env)) return [];
    const target = antigravityWorkitPluginDir(home, env);
    const links = t3AntigravityPluginDirs(home, env).flatMap((dir) => {
      const linkPath = path.join(dir, "workit");
      return isSameAntigravityPath(linkPath, target) ? [] : ["--link", linkPath];
    });
    const purpose = upgrading
      ? "Refresh the Workit Antigravity & T3 Code plugin"
      : "Install the Workit Antigravity & T3 Code plugin";
    const source = resolveAntigravitySourceDir(env);
    if (source) {
      const installer = path.join(source, "bin", "install-plugin.mjs");
      const node = installerNode({ home, env });
      return [
        nodePrerequisite({ home, cwd, env }),
        {
          command: node,
          args: [installer, "--target", target, ...links],
          cwd,
          purpose,
        },
      ];
    }
    const check = nodePrerequisite({ home, cwd, env });
    const npxStep = hostCommand(
      "npx",
      [
        "-y",
        `--package=@workit-dev/antigravity@${version}`,
        "workit-antigravity-install",
        "--target",
        target,
        ...links,
      ],
      { home, cwd, env },
    );
    return [
      check,
      {
        ...npxStep,
        purpose,
      },
    ];
  }
  if (host === "opencode") {
    if (upgrading)
      throw new Error(
        "OpenCode CLI cannot target the Workit server plugin for a scoped update; upgrade is unsupported and the current registration was preserved",
      );
    // The normal setup path merges this package pin into OpenCode's config;
    // OpenCode's native resolver installs and refreshes npm plugin packages.
    return [];
  }
  return [];
}

/** Execute a reviewed plan serially and stop immediately on the first failure. */
export function runHostInstall(
  commands: HostInstallCommand[],
  runner?: HostCommandRunner,
  context: HostCommandContext = {},
): {
  ok: boolean;
  results: Array<{ command: HostInstallCommand; result: HostCommandResult }>;
} {
  const results: Array<{ command: HostInstallCommand; result: HostCommandResult }> = [];
  let outputHistory = "";
  for (const command of commands) {
    if (command.skipWhenOutputIncludes && outputHistory.includes(command.skipWhenOutputIncludes)) {
      results.push({
        command,
        result: { exitCode: 0, stdout: "", stderr: "already registered; skipped" },
      });
      continue;
    }
    const result = runner ? runner(command) : runHostCommand(command, context);
    results.push({ command, result });
    if (result.exitCode !== 0) return { ok: false, results };
    outputHistory += `\n${result.stdout}\n${result.stderr}`;
  }
  return { ok: true, results };
}

/** The environment a host command runs in: `home` and each host's folder below it. */
export const hostEnv = (home: string, own: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...own, HOME: home };
  env.CODEX_HOME = own.CODEX_HOME ?? path.join(home, ".codex");
  env.CLAUDE_CONFIG_DIR = own.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");
  env.XDG_CONFIG_HOME = own.XDG_CONFIG_HOME ?? path.join(home, ".config");
  putOwnNodeFirst(env);
  return env;
};

/**
 * What a host command starts through `#!/usr/bin/env node` (npx's package
 * program) takes PATH's node: Workit's goes first when PATH's is older.
 */
const putOwnNodeFirst = (env: NodeJS.ProcessEnv): void => {
  const node = ownNode();
  if (!node) return;
  // Windows spells it `Path`, and a merged environment may carry both.
  for (const key of Object.keys(env).filter((name) => name.toUpperCase() === "PATH")) {
    const first = (env[key] ?? "")
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, process.platform === "win32" ? "node.exe" : "node"))
      .find((candidate) => existsSync(candidate));
    if (first !== node && (!first || oldNodeVersion(first)))
      env[key] = [path.dirname(node), env[key]].filter(Boolean).join(path.delimiter);
  }
};

/**
 * Codex refuses a CODEX_HOME that is not there: before an install into a Codex
 * that was never started its own folder is made, as Codex makes it itself.
 * Only an install calls this; a check or a preview creates nothing.
 */
export const makeCodexHome = (home: string, env: NodeJS.ProcessEnv = {}): void => {
  const codexHome = path.join(home, ".codex");
  if ((env.CODEX_HOME ?? codexHome) !== codexHome) return;
  try {
    mkdirSync(codexHome, { recursive: true });
  } catch {
    // Codex says why it cannot start; the other hosts go on.
  }
};

/** Synchronous, bounded command runner for the synchronous setup Apply API. */
export function runHostCommand(
  step: HostInstallCommand,
  context: HostCommandContext = {},
): HostCommandResult {
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(step.command)) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Cannot safely execute batch shim ${step.command}; resolve its Node.js CLI entrypoint and retry`,
    };
  }
  const timeout = context.timeoutMs ?? 60_000;
  const result = spawnSync(step.command, step.args, {
    cwd: step.cwd,
    env: hostEnv(context.home ?? context.env?.HOME ?? os.homedir(), context.env),
    encoding: "utf8",
    timeout,
    windowsHide: true,
    shell: false,
  });
  const error: NodeJS.ErrnoException | undefined = result.error;
  return {
    exitCode: result.status ?? (result.error ? 1 : 1),
    stdout: result.stdout ?? "",
    // A command that was stopped or never started says so; its own output may be empty.
    stderr: [
      error?.code === "ETIMEDOUT" ? `timed out after ${timeout / 1000} s` : error?.message,
      result.stderr,
    ]
      .filter(Boolean)
      .join(": "),
  };
}
