// Uninstall planning + apply (Task 8): the exact inverse of the setup/registration
// write set. planUninstall is a pure reader — it classifies the installed state
// and returns the actions apply WOULD perform; applyUninstall dispatches only
// reviewed plan actions, preserves unrelated user config byte-for-byte
// (write-only-if-changed), and never touches the Workit config dir
// (CA-11, CA-12, CA-13, CA-14). Homes are injectable exactly like setup/doctor
// path options (D-07): tests pass explicit paths and no default ever resolves
// to a real user directory in tests.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostCommandRefusal, rmSync, writeRefusal } from "./guarded-fs";
import { editConfigFile, readOnlyRefusal } from "@workit-dev/core/src/core/config";
import { configDir, stateDir as workitStateDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import {
  readYtrackSkillRecord,
  removeYtrackSkill,
  ytrackSkillRemoval,
  type SkillHost,
} from "@workit-dev/core/src/core/ytrack-skill";
import {
  backupCopy,
  backupFolder,
  dropUnchanged,
  openBackup,
  stampBackup,
} from "../upgrade/backups";
import { legacyName } from "../install/legacy-scope";
import { hostSkillsRoot } from "../upgrade/skill-roots";
import { ytrackOwnsCopy } from "../upgrade/ytrack-skill";
import { completionFile, ownedCompletionFiles, removeCompletion } from "../completion/install";
import { applyOwnedRemoval, planOwnedRemoval, type OwnedPart } from "../install/remove";
import { isWorkitPlugin } from "./registration";
import {
  forgetOwnership,
  ownershipFile,
  permissionTarget,
  readOwnership,
  withoutCodexRules,
  removeCodexRules,
  removeOwnedEntries,
  type PermissionHost,
} from "./host-permissions";
import {
  antigravityWorkitPluginDir,
  installedAntigravityPaths,
  t3AntigravityPluginDirs,
} from "./antigravity-install";
import {
  claudeConfigDir,
  claudeMarketplacesFile,
  claudeWorkitInstalls,
  findHostExecutable,
  hostCommand,
  missingExecutable,
  runHostCommand,
  type HostCommandRunner,
} from "./host-install";
import {
  claudeRemoval,
  codexAgentFiles,
  codexRemoval,
  codexStillThere,
  isWorkitCodexAgent,
} from "./host-leftovers";
import { serializeLike } from "./json-layout";
import { codexHomeDir } from "../upgrade/codex-marketplace";

/** A host, or `cli`: the Workit-owned CLI install (versions/, current, bin/, the PATH link). */
export type UninstallHost =
  | "opencode"
  | "cursor"
  | "codex"
  | "pi"
  | "claude-code"
  | "antigravity"
  | "cli";

export type UninstallAction =
  | { kind: "edit-json-remove"; path: string; detail: string }
  | { kind: "remove-dir"; path: string; detail: string }
  /** Workit's own Codex rules file (exact path only), or only its rules where the user has lines there. */
  | { kind: "remove-file" | "remove-rules"; path: string; detail: string }
  /** An agent file the Workit plugin copied into Codex's agents folder. */
  | { kind: "remove-codex-agent"; path: string; detail: string }
  /** A host-native removal (Claude Code and Codex own their plugin cache and registry). */
  | {
      kind: "host-command";
      path: string;
      detail: string;
      command: "claude" | "codex";
      args: string[];
      /** The directory it must run from (a project/local-scope install's project); null for any. */
      cwd: string | null;
    }
  /** One part of the Workit-owned CLI install (exact ownedPaths() paths only). */
  | { kind: "remove-owned-cli"; path: string; detail: string; part: OwnedPart }
  | { kind: "remove-completion"; path: string; detail: string }
  /** A ytrack skill directory Workit installed (its own record, exact path only). */
  | {
      kind: "remove-ytrack-skill";
      path: string;
      detail: string;
      host: SkillHost;
    }
  /** A path left in place (a foreign or changed file, a record still in use): reported, never touched. */
  | { kind: "keep-foreign"; path: string; detail: string }
  /** Drop the host's entry from Workit's permission ownership record (state dir). */
  | {
      kind: "forget-ownership";
      path: string;
      detail: string;
      permissionHost: PermissionHost;
    }
  /** A file the plan must read that exists but cannot be read or parsed: its host is left untouched. */
  | { kind: "unreadable"; path: string; detail: string }
  /** A host command whose executable is not found (path: its name): its host is left untouched. */
  | { kind: "missing-executable"; path: string; detail: string };

type UninstallHostPlan = {
  host: UninstallHost;
  installed: boolean;
  actions: UninstallAction[];
};

export type UninstallPlan = {
  hosts: UninstallHostPlan[];
};

/**
 * `edited`: Workit's entries left a file that stays. `not-run`: left alone
 * because its host has an unreadable file or an earlier step failed.
 */
type UninstallResultStatus = "removed" | "edited" | "skipped" | "failed" | "not-run";

type UninstallResultEntry = {
  host: UninstallHost;
  path: string;
  status: UninstallResultStatus;
  detail?: string;
};

export type UninstallResult = {
  ok: boolean;
  entries: UninstallResultEntry[];
  /** Hosts left untouched because a file their removal needs cannot be read. */
  skipped: UninstallHost[];
};

/** Injectable homes mirroring setup's ApplySetupOptions subset (D-07). */
export type UninstallPaths = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  opencodeConfig?: string;
  cursorSettings?: string;
  cursorMcp?: string;
  cursorPluginDir?: string;
  /** Injectable host-command runner for host-native uninstall actions. */
  runHostCommand?: HostCommandRunner;
  /** Project directory for Claude Code project/local-scope installs (default: process cwd). */
  cwd?: string;
  /** Workit's state dir, which records the permission entries setup added. */
  stateDir?: string;
  /** Platform whose owned-install layout applies (default: this one). */
  platform?: NodeJS.Platform;
};

/**
 * The env the owned CLI install's paths derive from. An explicit `home`
 * without an `env` uses that home alone, so a fixture home never reaches the
 * real data dir through an ambient XDG_DATA_HOME or WORKIT_INSTALL_ROOT.
 */
const cliEnvOf = (paths: UninstallPaths): NodeJS.ProcessEnv => {
  if (paths.env) return paths.home ? { ...paths.env, HOME: paths.home } : paths.env;
  return paths.home ? { HOME: paths.home, USERPROFILE: paths.home } : process.env;
};

type ResolvedUninstall = {
  opencodeConfig: string;
  cursorSettings: string;
  cursorMcp: string;
  cursorPluginDir: string;
  codexHome: string;
  codexPluginDir: string;
  piConfig: string;
  /** Pi's user settings, whose `packages` list loads the Workit Pi package. */
  piSettings: string;
  /** Where Pi installed the npm package `npm:@workit-dev/pi`. */
  piPackageDir: string;
  /** Host permission files `workit setup` writes (issue #297). */
  claudeSettings: string;
  cursorCliConfig: string;
  codexRules: string;
};

const resolveUninstallPaths = (options: UninstallPaths = {}): ResolvedUninstall => {
  // Same chain as setup.ts (parity advisory): explicit option > env.HOME >
  // homedir. No process.env tier — an ambient HOME must never leak past an
  // explicitly empty injected env.
  const home = options.home ?? options.env?.HOME ?? os.homedir();
  const permissionPaths = { home, env: options.env ?? process.env };
  const codexHome = codexHomeDir(home, permissionPaths.env);
  const piAgentDir = options.env?.PI_CODING_AGENT_DIR ?? path.join(home, ".pi", "agent");
  return {
    claudeSettings: permissionTarget("claude-code", permissionPaths).file,
    cursorCliConfig: permissionTarget("cursor", permissionPaths).file,
    codexRules: permissionTarget("codex", permissionPaths).file,
    opencodeConfig:
      options.opencodeConfig ?? path.join(home, ".config", "opencode", "opencode.json"),
    cursorSettings: options.cursorSettings ?? path.join(home, ".cursor", "settings.json"),
    cursorMcp: options.cursorMcp ?? path.join(home, ".cursor", "mcp.json"),
    cursorPluginDir:
      options.cursorPluginDir ?? path.join(home, ".cursor", "plugins", "local", "workit"),
    codexHome,
    codexPluginDir: path.join(codexHome, "plugins", "workit"),
    piConfig: path.join(home, ".pi", "config.json"),
    piSettings: path.join(piAgentDir, "settings.json"),
    piPackageDir: path.join(piAgentDir, "npm", "node_modules", "@workit-dev", "pi"),
  };
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

type Existing =
  | { kind: "missing" }
  | { kind: "malformed"; error: string }
  | { kind: "record"; value: Record<string, unknown> };

const parseJsonRecord = (raw: string): Exclude<Existing, { kind: "missing" }> => {
  try {
    const value = JSON.parse(raw);
    return isRecord(value)
      ? { kind: "record", value }
      : { kind: "malformed", error: "not a JSON object" };
  } catch {
    return { kind: "malformed", error: "not valid JSON" };
  }
};

const readJsonRecord = (file: string): Existing => {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    // A read-permission error (EACCES) must not look like a missing file (same
    // disambiguation as setup.ts readExisting): classify it malformed so plan
    // keeps the host installed and apply reports Failed with the path untouched.
    if (existsSync(file)) return { kind: "malformed", error: "not readable" };
    return { kind: "missing" };
  }
  return parseJsonRecord(raw);
};

// Mirror of the strip() an older Workit's Cursor registration used: trailing-separator-insensitive
// comparison that guards the filesystem root.
const stripTrailingSep = (p: string): string => {
  const j = path.join(p);
  return path.dirname(j) === j ? j : j.replace(/[\\/]+$/, "");
};

// Inverse of an older Workit's Cursor settings merge: drop workit identities from enabled_plugins,
// drop the canonical plugin dir entry from plugin_dirs. Returns the next record
// plus whether anything changed (plan/apply share this so outcomes match).
function cleanCursorSettings(
  settings: Record<string, unknown>,
  pluginDir: string,
): { next: Record<string, unknown>; changed: boolean } {
  const next = { ...settings };
  let changed = false;
  if (isRecord(next.enabled_plugins)) {
    const enabled = { ...next.enabled_plugins };
    if ("workit" in enabled) {
      delete enabled.workit;
      changed = true;
    }
    next.enabled_plugins = enabled;
  }
  if (Array.isArray(next.plugin_dirs)) {
    const canonical = stripTrailingSep(pluginDir);
    const kept = (next.plugin_dirs as unknown[])
      .map(String)
      .filter((d) => stripTrailingSep(d) !== canonical);
    if (kept.length !== (next.plugin_dirs as unknown[]).length) {
      next.plugin_dirs = kept;
      changed = true;
    }
  }
  return { next, changed };
}

// Inverse of the OpenCode plugin registration: remove every workit identity
// from both plugin lists — OpenCode 2.x `plugins` and the V1-era `plugin` key
// (still normalized by 2.x and used by setup when no `plugins` key exists).
// A list Workit's entry was alone in goes with it: install brought it.
function cleanOpenCodeConfig(config: Record<string, unknown>): {
  next: Record<string, unknown>;
  changed: boolean;
} {
  const next = { ...config };
  let changed = false;
  for (const key of ["plugins", "plugin"] as const) {
    const value = next[key];
    if (Array.isArray(value)) {
      const kept = value.filter((p) => !isWorkitPlugin(p));
      if (kept.length !== value.length) {
        if (kept.length > 0) next[key] = kept;
        else delete next[key];
        changed = true;
      }
    } else if (typeof value === "string" && isWorkitPlugin(value)) {
      delete next[key];
      changed = true;
    }
  }
  return { next, changed };
}

// Inverse of an older Workit's Cursor mcp.json merge: drop the canonical server name.
function cleanCursorMcp(mcp: Record<string, unknown>): {
  next: Record<string, unknown>;
  changed: boolean;
} {
  const next = { ...mcp };
  let changed = false;
  if (isRecord(next.mcpServers)) {
    const servers = { ...next.mcpServers };
    if ("workit" in servers) {
      delete servers.workit;
      changed = true;
    }
    next.mcpServers = servers;
  }
  return { next, changed };
}

// Shared edit-json-remove executor for plan parity: parse → clean by target →
// report change without writing.
type JsonCleaner = (record: Record<string, unknown>) => {
  next: Record<string, unknown>;
  changed: boolean;
};

/** What Workit's Pi installer wrote in each list: a file of the checkout it ran from, however the path to that is written. */
const PI_INSTALLED = {
  extensions: /(?:^|\/)packages\/workit-pi\/dist\/workit\.js$/u,
  skills: /(?:^|\/)packages\/workit-pi\/skills\/?$/u,
};

/** Workit's npm package for Pi, by the name of any version. */
const isPiPackageName = (value: string): boolean =>
  ["@workit-dev/pi", legacyName("pi")].some((name) => {
    const spec = value.replace(/^npm:/u, "");
    return spec === name || (spec.startsWith(`${name}@`) && !spec.slice(name.length).includes("/"));
  });

/** An entry of `~/.pi/config.json` that Workit wrote, never one that only names a path with "workit" in it. */
const isWorkitPiEntry = (entry: unknown, list: keyof typeof PI_INSTALLED): boolean =>
  typeof entry === "string" &&
  (isPiPackageName(entry) || PI_INSTALLED[list].test(entry.replaceAll(/[\\/]+/gu, "/")));

function cleanPiConfig(config: Record<string, unknown>): {
  next: Record<string, unknown>;
  changed: boolean;
} {
  const next = { ...config };
  let changed = false;
  for (const key of ["extensions", "skills"] as const) {
    const value = next[key];
    if (!Array.isArray(value)) continue;
    const kept = value.filter((entry) => !isWorkitPiEntry(entry, key));
    if (kept.length !== value.length) {
      next[key] = kept;
      changed = true;
    }
  }
  const pi = isRecord(next.pi) ? { ...next.pi } : null;
  if (pi && Array.isArray(pi.extensions)) {
    const kept = pi.extensions.filter((entry) => !isWorkitPiEntry(entry, "extensions"));
    if (kept.length !== pi.extensions.length) {
      pi.extensions = kept;
      next.pi = pi;
      changed = true;
    }
  }
  return { next, changed };
}

/** A Pi `packages` entry (a source string or `{ source }`) that loads Workit's Pi package. */
const isWorkitPiPackage = (entry: unknown): boolean => {
  const source = isRecord(entry) ? entry.source : entry;
  if (typeof source !== "string") return false;
  const value = source.replaceAll("\\", "/").replace(/\/+$/u, "");
  return isPiPackageName(value) || /(?:^|\/)packages\/workit-pi$/u.test(value);
};

// Inverse of `pi install npm:@workit-dev/pi`: drop Workit's entries from Pi's `packages`.
function cleanPiSettings(settings: Record<string, unknown>): {
  next: Record<string, unknown>;
  changed: boolean;
} {
  if (!Array.isArray(settings.packages)) return { next: settings, changed: false };
  const kept = settings.packages.filter((entry) => !isWorkitPiPackage(entry));
  return kept.length === settings.packages.length
    ? { next: settings, changed: false }
    : { next: { ...settings, packages: kept }, changed: true };
}

const permissionPathsOf = (paths: UninstallPaths) => {
  const env = paths.env ?? process.env;
  return {
    home: paths.home ?? env.HOME ?? os.homedir(),
    env,
    ...(paths.stateDir ? { stateDir: paths.stateDir } : {}),
  };
};

/** Where Workit records what it installed (permission blocks, the ytrack skill). */
const stateDirOf = (paths: UninstallPaths): string => {
  const { home, env } = permissionPathsOf(paths);
  return paths.stateDir ?? workitStateDir({ ...env, HOME: home }, paths.platform);
};

const YTRACK_KEEPS_COPY =
  "ytrack keeps this copy of its skill (~/.agents/skills/ytrack is there); left untouched";

/** A host's skills root and the home it hangs off, as setup and upgrade resolve them. */
const skillRootOf = (host: SkillHost, paths: UninstallPaths): [root: string, home: string] => {
  const { home, env } = permissionPathsOf(paths);
  return [hostSkillsRoot(host, home, env), home];
};

/** Inverse of `workit setup`: the entries the ownership record names (else the canonical ones). */
const permissionCleaner =
  (host: "claude-code" | "cursor" | "opencode", file: string, paths: UninstallPaths): JsonCleaner =>
  (record) => {
    const resolved = permissionPathsOf(paths);
    const owned = readOwnership(resolved).hosts[host];
    return removeOwnedEntries(
      record,
      owned?.file === file ? owned.owned : null,
      host,
      resolved.env,
      resolved,
    );
  };

/** opencode.json: the plugin entries, then Workit's `permissions` edit deny rules and its legacy `permission.edit` patterns (#820, #869). */
const openCodeCleaner =
  (file: string, paths: UninstallPaths): JsonCleaner =>
  (record) => {
    const plugin = cleanOpenCodeConfig(record);
    const deny = permissionCleaner("opencode", file, paths)(plugin.next);
    return { next: deny.next, changed: plugin.changed || deny.changed };
  };

const jsonCleanerFor = (
  target: string,
  res: ResolvedUninstall,
  paths: UninstallPaths = {},
): JsonCleaner | null => {
  if (target === res.claudeSettings)
    return permissionCleaner("claude-code", res.claudeSettings, paths);
  if (target === res.cursorCliConfig)
    return permissionCleaner("cursor", res.cursorCliConfig, paths);
  if (target === res.opencodeConfig) return openCodeCleaner(res.opencodeConfig, paths);
  if (target === res.cursorSettings) return (r) => cleanCursorSettings(r, res.cursorPluginDir);
  if (target === res.cursorMcp) return cleanCursorMcp;
  if (target === res.piConfig) return cleanPiConfig;
  if (target === res.piSettings) return cleanPiSettings;
  return null;
};

// Every dotted key and array entry in `before` that `after` drops.
const droppedKeys = (before: unknown, after: unknown, at: string): string[] => {
  if (Array.isArray(before)) {
    const kept = new Set(Array.isArray(after) ? after.map((v) => JSON.stringify(v)) : []);
    return before
      .filter((v) => !kept.has(JSON.stringify(v)))
      .map((v) => `${at}[] ${JSON.stringify(v)}`);
  }
  if (!isRecord(before)) return [];
  return Object.keys(before).flatMap((key) => {
    const where = at ? `${at}.${key}` : key;
    if (!isRecord(after) || !Object.hasOwn(after, key)) return [where];
    return droppedKeys(before[key], after[key], where);
  });
};

/** The config keys an `edit-json-remove` action would drop (`a.b`, `list[] "entry"`). */
export function uninstallKeyChanges(action: UninstallAction, paths: UninstallPaths = {}): string[] {
  if (action.kind !== "edit-json-remove") return [];
  const cleaner = jsonCleanerFor(action.path, resolveUninstallPaths(paths), paths);
  const existing = readJsonRecord(action.path);
  if (!cleaner || existing.kind !== "record") return [];
  return droppedKeys(existing.value, cleaner(existing.value).next, "");
}

/** What a Codex rules file holds: only Workit's rules, some of them, none as Workit writes them, or it is unreadable. */
const codexRulesState = (file: string): "only" | "some" | "none" | "unreadable" => {
  try {
    const text = readFileSync(file, "utf8");
    const rest = withoutCodexRules(text);
    if (rest === text) return "none";
    return rest.trim() ? "some" : "only";
  } catch {
    return "unreadable";
  }
};

const codexRulesKept = (file: string): string =>
  `${file} has no rule as this Workit version writes it, so it is kept; delete it if you do not need it.`;

const COMPLETION_NOT_OURS = "not Workit's completion script, left untouched";

/** Where Workit writes a completion script for each shell that takes a file. */
const completionPlaces = (paths: UninstallPaths): string[] =>
  (["zsh", "bash", "fish"] as const).flatMap(
    (shell) => completionFile(shell, cliEnvOf(paths), paths.platform ?? process.platform) ?? [],
  );

/** A kept Codex rules file keeps its entry in the permission record. */
const CODEX_RECORD_KEPT =
  "kept: codex's entry in Workit's permission record stays while its rules file is kept";

/** A file the plan cannot read: named with the reason, never its content. */
const unreadable = (file: string, existing: Existing): UninstallAction[] =>
  existing.kind === "malformed"
    ? [
        {
          kind: "unreadable",
          path: file,
          detail: `${existing.error}; fix or restore it, then run again`,
        },
      ]
    : [];

/** The same for a file that is not JSON: only whether it can be read. */
const unreadableText = (file: string): UninstallAction[] => {
  if (!existsSync(file)) return [];
  try {
    readFileSync(file);
    return [];
  } catch {
    return unreadable(file, { kind: "malformed", error: "not readable" });
  }
};

/** A row for a host CLI the plan needs and cannot find; `more` says what to do. */
const missingCommand = (
  name: "claude" | "codex",
  paths: UninstallPaths,
  more: string,
): UninstallAction[] =>
  paths.runHostCommand || findHostExecutable(name, permissionPathsOf(paths))
    ? []
    : [
        {
          kind: "missing-executable",
          path: name,
          detail: `${missingExecutable(name)}${more}, then run again`,
        },
      ];

/** What uninstall says about Workit's own config: it stays, named at its resolved path. */
export const configKeptNote = (
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string => `your Workit configuration in ${configDir(env, platform)} is always kept`;

/** Pure planner: reports the uninstall actions Apply would perform. Reads host
 *  config files but never writes; the Workit config dir is never an action target. */
export function planUninstall(paths: UninstallPaths = {}): UninstallPlan {
  const res = resolveUninstallPaths(paths);

  const ocExisting = readJsonRecord(res.opencodeConfig);
  const ocDirty =
    ocExisting.kind === "malformed" ||
    (ocExisting.kind === "record" &&
      openCodeCleaner(res.opencodeConfig, paths)(ocExisting.value).changed);
  const opencode: UninstallHostPlan = {
    host: "opencode",
    installed: ocDirty,
    actions:
      ocExisting.kind === "record" && ocDirty
        ? [
            {
              kind: "edit-json-remove",
              path: res.opencodeConfig,
              detail: "remove workit plugin entries from opencode.json",
            },
          ]
        : unreadable(res.opencodeConfig, ocExisting),
  };

  const settingsExisting = readJsonRecord(res.cursorSettings);
  const mcpExisting = readJsonRecord(res.cursorMcp);
  // A malformed host file is still planned: apply must surface the failure
  // (file untouched) instead of silently pretending the host is clean.
  const settingsDirty =
    settingsExisting.kind === "malformed" ||
    (settingsExisting.kind === "record" &&
      cleanCursorSettings(settingsExisting.value, res.cursorPluginDir).changed);
  const mcpDirty =
    mcpExisting.kind === "malformed" ||
    (mcpExisting.kind === "record" && cleanCursorMcp(mcpExisting.value).changed);
  const dirExists = existsSync(res.cursorPluginDir);
  const actions: UninstallAction[] = [
    ...unreadable(res.cursorSettings, settingsExisting),
    ...unreadable(res.cursorMcp, mcpExisting),
  ];
  if (settingsDirty && settingsExisting.kind === "record") {
    actions.push({
      kind: "edit-json-remove",
      path: res.cursorSettings,
      detail: "remove workit enabled_plugins/plugin_dirs entries from settings.json",
    });
  }
  if (mcpDirty && mcpExisting.kind === "record") {
    actions.push({
      kind: "edit-json-remove",
      path: res.cursorMcp,
      detail: "remove the workit MCP server registration from mcp.json",
    });
  }
  if (dirExists) {
    actions.push({
      kind: "remove-dir",
      path: res.cursorPluginDir,
      detail: "delete the local workit plugin directory",
    });
  }
  const cursor: UninstallHostPlan = {
    host: "cursor",
    installed: settingsDirty || mcpDirty || dirExists,
    actions,
  };

  const hostPaths = permissionPathsOf(paths);
  const codexConfig = path.join(res.codexHome, "config.toml");
  const codexNative = codexRemoval(res.codexHome);
  const codexFlatDir = existsSync(res.codexPluginDir);
  const codex: UninstallHostPlan = {
    host: "codex",
    installed: codexFlatDir || codexNative.steps.some((step) => step.args[1] === "remove"),
    actions: [
      ...unreadableText(codexConfig),
      ...(codexNative.steps.length > 0
        ? missingCommand("codex", paths, `; ${codexStillThere(res.codexHome)}`)
        : []),
      ...codexNative.steps.map((step) => ({
        kind: "host-command" as const,
        path: step.path,
        detail: `codex ${step.args.join(" ")}`,
        command: "codex" as const,
        args: step.args,
        cwd: null,
      })),
      ...codexNative.kept.map((part) => ({ kind: "keep-foreign" as const, ...part })),
      ...(codexFlatDir
        ? [
            {
              kind: "remove-dir" as const,
              path: res.codexPluginDir,
              detail: "remove Codex workit plugin dir",
            },
          ]
        : []),
      ...codexAgentFiles(res.codexHome).map((file) => ({
        kind: "remove-codex-agent" as const,
        path: file,
        detail: "remove the agent file Workit's Codex plugin copied",
      })),
    ],
  };

  const piActions: UninstallAction[] = [];
  let piInstalled = false;
  for (const [file, cleaner, detail] of [
    [res.piConfig, cleanPiConfig, "remove workit pi extension/skills entries"],
    [res.piSettings, cleanPiSettings, "remove the Workit Pi package from Pi's packages"],
  ] as const) {
    const existing = readJsonRecord(file);
    const dirty =
      existing.kind === "malformed" ||
      (existing.kind === "record" && cleaner(existing.value).changed);
    piInstalled ||= dirty;
    piActions.push(
      ...(existing.kind === "record" && dirty
        ? [{ kind: "edit-json-remove" as const, path: file, detail }]
        : unreadable(file, existing)),
    );
  }
  if (existsSync(res.piPackageDir)) {
    piInstalled = true;
    piActions.push({
      kind: "remove-dir",
      path: res.piPackageDir,
      detail: "delete the Workit Pi package Pi installed",
    });
  }
  const pi: UninstallHostPlan = { host: "pi", installed: piInstalled, actions: piActions };

  // Claude Code: one native `claude plugin uninstall <id> --scope <scope>`
  // per recorded Workit install that applies here (user scope, plus this
  // project's project/local scope, run from that project). A --plugin-dir
  // pin is never recorded.
  const { home, env } = hostPaths;
  const claudeInstalls = claudeWorkitInstalls(home, env, paths.cwd ?? process.cwd());
  const claudeNative = claudeRemoval(home, env, claudeInstalls);
  const claudeRegistry = path.join(claudeConfigDir(home, env), "plugins", "installed_plugins.json");
  const marketplaces = claudeMarketplacesFile(home, env);
  const registryUnreadable = [
    ...unreadable(claudeRegistry, readJsonRecord(claudeRegistry)),
    ...unreadable(marketplaces, readJsonRecord(marketplaces)),
  ];
  // The host command needs `claude`: the plan says so now, not apply later.
  const claudeMissing =
    claudeInstalls.length > 0 || claudeNative.steps.length > 0
      ? missingCommand("claude", paths, "; install Claude Code or put claude on PATH")
      : [];
  const claude: UninstallHostPlan = {
    host: "claude-code",
    installed: claudeInstalls.length > 0 || registryUnreadable.length > 0,
    actions: [
      ...registryUnreadable,
      ...claudeMissing,
      ...claudeInstalls.map((install) => ({
        kind: "host-command" as const,
        path: install.installPath,
        detail: `claude plugin uninstall ${install.id} --scope ${install.scope}${
          install.projectPath ? ` (in ${install.projectPath})` : ""
        }`,
        command: "claude" as const,
        args: ["plugin", "uninstall", install.id, "--scope", install.scope],
        cwd: install.projectPath,
      })),
      // After the plugin, and from the home: a project's own settings stay out of it.
      ...claudeNative.steps.map((step) => ({
        kind: "host-command" as const,
        path: step.path,
        detail: `claude ${step.args.join(" ")}`,
        command: "claude" as const,
        args: step.args,
        cwd: home,
      })),
      ...claudeNative.kept.map((part) => ({ kind: "keep-foreign" as const, ...part })),
    ],
  };

  // Workit's permission blocks (issue #297). They do not mark a host as
  // installed: detection counts plugin registrations only.
  for (const [plan, host, file] of [
    [claude, "claude-code", res.claudeSettings],
    [cursor, "cursor", res.cursorCliConfig],
  ] as const) {
    const existing = readJsonRecord(file);
    plan.actions.push(...unreadable(file, existing));
    if (existing.kind !== "record") continue;
    if (!permissionCleaner(host, file, paths)(existing.value).changed) continue;
    plan.actions.push({
      kind: "edit-json-remove",
      path: file,
      detail: `remove Workit's permission block from ${path.basename(file)}`,
    });
  }
  if (existsSync(res.codexRules)) {
    const rules = codexRulesState(res.codexRules);
    codex.actions.push(
      {
        only: {
          kind: "remove-file" as const,
          path: res.codexRules,
          detail: "remove Workit's Codex rules file",
        },
        some: {
          kind: "remove-rules" as const,
          path: res.codexRules,
          detail: "remove Workit's rules; the lines you added or changed stay",
        },
        none: {
          kind: "keep-foreign" as const,
          path: res.codexRules,
          detail: codexRulesKept(res.codexRules),
        },
        unreadable: {
          kind: "unreadable" as const,
          path: res.codexRules,
          detail: "not readable; fix or restore it, then run again",
        },
      }[rules],
    );
  }

  // The ownership record names what Workit added to this file. A host's entry
  // is forgotten once its block or rules file goes, or is already gone (the
  // entry may be all that is left of the host); it stays with a kept rules file.
  const owned = readOwnership(permissionPathsOf(paths)).hosts;
  const record = ownershipFile(permissionPathsOf(paths));
  for (const [plan, host, file] of [
    [claude, "claude-code", res.claudeSettings],
    [cursor, "cursor", res.cursorCliConfig],
    [codex, "codex", res.codexRules],
    [opencode, "opencode", res.opencodeConfig],
  ] as const) {
    if (owned[host]?.file !== file) continue;
    const kept = plan.actions.some((a) => a.kind === "keep-foreign" && a.path === file);
    plan.actions.push(
      kept
        ? { kind: "keep-foreign", path: record, detail: CODEX_RECORD_KEPT }
        : {
            kind: "forget-ownership",
            path: record,
            detail: `forget ${host}'s entry in Workit's permission record`,
            permissionHost: host,
          },
    );
  }

  // The ytrack skill directories Workit recorded installing, and only those,
  // each at exactly its host's `<skills root>/ytrack` with no symlink on the
  // way: any other recorded path is reported and never removed. Like the
  // permission blocks, they do not mark a host as installed.
  const byHost = { opencode, cursor, codex, pi, "claude-code": claude };
  for (const install of readYtrackSkillRecord(stateDirOf(paths))) {
    const plan = Object.hasOwn(byHost, install.host) ? byHost[install.host] : null;
    if (!plan) continue;
    const [root, skillHome] = skillRootOf(install.host, paths);
    if (ytrackOwnsCopy(install.host, skillHome)) {
      plan.actions.push({ kind: "keep-foreign", path: install.path, detail: YTRACK_KEEPS_COPY });
      continue;
    }
    // The same verdict apply reaches: a kept directory is a kept row, an absent one only forgets the record.
    const removal = ytrackSkillRemoval(install, { root, home: skillHome });
    plan.actions.push(
      removal.kind === "keep"
        ? { kind: "keep-foreign", path: install.path, detail: removal.detail }
        : {
            kind: "remove-ytrack-skill",
            path: install.path,
            detail: removal.detail,
            host: install.host,
          },
    );
  }

  // A host with a file that cannot be read, or a command that cannot run, is
  // left untouched: its plan is those rows alone, so the preview lists no
  // removal apply would not do.
  for (const plan of Object.values(byHost)) {
    const blocked = plan.actions.filter(
      (action) => action.kind === "unreadable" || action.kind === "missing-executable",
    );
    if (blocked.length > 0)
      plan.actions = blocked.map((action) => ({
        ...action,
        detail: `${action.detail}: ${plan.host} is left untouched until then`,
      }));
  }

  const cliActions: UninstallAction[] = planOwnedRemoval(cliEnvOf(paths), paths.platform).map(
    (step) =>
      step.kind === "remove"
        ? {
            kind: "remove-owned-cli",
            path: step.path,
            detail: step.detail,
            part: step.part,
          }
        : { kind: "keep-foreign", path: step.path, detail: step.detail },
  );
  // The shell completion scripts setup/upgrade wrote belong to the CLI; a
  // file of someone else's at their place stays, and the plan says so.
  const ownedScripts = new Set(
    ownedCompletionFiles(cliEnvOf(paths), paths.platform ?? process.platform),
  );
  for (const file of completionPlaces(paths))
    if (ownedScripts.has(file))
      cliActions.push({
        kind: "remove-completion",
        path: file,
        detail: "remove Workit's shell completion script",
      });
    else if (existsSync(file))
      cliActions.push({
        kind: "keep-foreign",
        path: file,
        detail: COMPLETION_NOT_OURS,
      });
  const cli: UninstallHostPlan = {
    host: "cli",
    installed: cliActions.some((action) => action.kind === "remove-owned-cli"),
    actions: cliActions,
  };

  const agyEnv = paths.env ?? (paths.home ? {} : process.env);
  const agyPaths = installedAntigravityPaths(home, agyEnv);
  const antigravity: UninstallHostPlan = {
    host: "antigravity",
    installed: agyPaths.length > 0,
    actions: agyPaths.map((pluginPath) => ({
      kind: "remove-dir" as const,
      path: pluginPath,
      detail:
        pluginPath === antigravityWorkitPluginDir(home, agyEnv)
          ? "remove Workit's Antigravity plugin directory"
          : "remove Workit's T3 Code Antigravity plugin link",
    })),
  };

  return { hosts: [opencode, cursor, codex, pi, claude, antigravity, cli] };
}

// CA-14 traversal guard: rm -rf is permitted ONLY on exact resolved Workit
// plugin directories (Cursor's local plugin dir, or Antigravity's canonical
// plugin dir and its T3 Code provider links). Any other path fails closed.
const canonicalRemoveDirAllowed = (
  actionPath: string,
  res: ResolvedUninstall,
  paths?: UninstallPaths,
): boolean => {
  const env = paths?.env ?? (paths?.home ? {} : process.env);
  const home = paths?.home ?? env.HOME ?? os.homedir();
  const agyCanonical = path.resolve(antigravityWorkitPluginDir(home, env));
  const agyAllowed = [
    agyCanonical,
    ...t3AntigravityPluginDirs(home, env).map((dir) => path.resolve(dir, "workit")),
  ];
  const agyMatch = agyAllowed.find((candidate) => candidate === actionPath);
  if (
    agyMatch &&
    path.basename(actionPath) === "workit" &&
    path.basename(path.dirname(actionPath)) === "plugins" &&
    path.basename(path.dirname(path.dirname(actionPath))) === "config"
  ) {
    try {
      const parentReal = realpathSync(path.dirname(actionPath));
      if (
        path.basename(parentReal) !== "plugins" ||
        path.basename(path.dirname(parentReal)) !== "config"
      ) {
        return false;
      }
      const stat = lstatSync(actionPath);
      if (stat.isSymbolicLink()) return true;
      const targetReal = realpathSync(actionPath);
      return path.basename(targetReal) === "workit" && path.dirname(targetReal) === parentReal;
    } catch {
      return true;
    }
  }
  const expected = path.resolve(res.cursorPluginDir);
  if (
    !(
      actionPath === expected &&
      path.basename(expected) === "workit" &&
      path.basename(path.dirname(expected)) === "local" &&
      path.basename(path.dirname(path.dirname(expected))) === "plugins"
    )
  ) {
    return false;
  }
  try {
    return realpathSync(actionPath) === realpathSync(expected);
  } catch {
    return true;
  }
};

/**
 * Remove Workit's entries from one host config file, under its lock and from
 * the bytes read there. The file is replaced whole, so a kill leaves the old or
 * the new one; one that another program changed meanwhile is refused. The old
 * file is copied to `backups` first.
 */
const applyEditJsonRemove = (
  target: string,
  cleaner: JsonCleaner,
  backups: string,
): { status: UninstallResultStatus; detail?: string } => {
  const absent = { status: "skipped" as const, detail: "file already absent" };
  if (!existsSync(target)) return absent;
  const backup = backupCopy(backups, target);
  try {
    const refused = writeRefusal(target);
    if (refused) throw new Error(refused);
    return editConfigFile(target, ({ raw, write }) => {
      if (raw === null) return absent;
      const existing = parseJsonRecord(raw);
      if (existing.kind === "malformed")
        return { status: "failed", detail: `${existing.error} — file untouched` };
      const { next, changed } = cleaner(existing.value);
      // Only-if-changed: byte-preserving when there is nothing to remove.
      if (!changed) return { status: "skipped", detail: "no workit entries present" };
      const serialized = serializeLike(raw, next);
      if (raw === serialized) return { status: "skipped", detail: "already clean" };
      const readOnly = readOnlyRefusal(target);
      if (readOnly) throw new Error(readOnly);
      openBackup(backups);
      write(serialized, backup);
      stampBackup(backups);
      return { status: "edited", detail: `the file as it was: ${backup}` };
    });
  } catch (error) {
    if (dropUnchanged(backups, [target])) stampBackup(backups);
    return {
      status: "failed",
      detail: `${target} not written: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

type HostCommandAction = Extract<UninstallAction, { kind: "host-command" }>;

const CLAUDE_UNINSTALL =
  /^plugin uninstall (workit@[A-Za-z0-9._-]+) --scope (user|project|local)$/u;
const CLAUDE_MARKETPLACE = /^plugin marketplace remove workit$/u;
const CODEX_REMOVE =
  /^plugin (?:remove workit@[A-Za-z0-9._-]+|marketplace remove [A-Za-z0-9._-]+)$/u;

/**
 * Whether the host still has what a reviewed command removes; null for any
 * other argv, so a tampered plan cannot run an arbitrary command.
 */
const hostCommandPending = (
  action: HostCommandAction,
  res: ResolvedUninstall,
  paths: UninstallPaths,
): (() => boolean) | null => {
  const { home, env } = permissionPathsOf(paths);
  const line = action.args.join(" ");
  if (action.command === "codex")
    return CODEX_REMOVE.test(line) && action.cwd === null
      ? () => codexRemoval(res.codexHome).steps.some((step) => step.args.join(" ") === line)
      : null;
  if (CLAUDE_MARKETPLACE.test(line))
    return action.cwd === home ? () => claudeRemoval(home, env, []).steps.length > 0 : null;
  const [, id, scope] = CLAUDE_UNINSTALL.exec(line) ?? [];
  // user scope runs anywhere; project/local only from their project.
  if (!id || (scope === "user") !== (action.cwd === null)) return null;
  return () =>
    claudeWorkitInstalls(home, env, action.cwd).some(
      (install) =>
        install.id === id &&
        install.scope === scope &&
        (install.projectPath === null
          ? action.cwd === null
          : path.resolve(install.projectPath) === path.resolve(action.cwd ?? "")),
    );
};

/** Runs a reviewed host command, unless what it removes is gone already. */
const applyHostCommand = (
  action: HostCommandAction,
  res: ResolvedUninstall,
  paths: UninstallPaths,
): { status: UninstallResultStatus; detail?: string } => {
  const pending = hostCommandPending(action, res, paths);
  if (!pending)
    return {
      status: "failed",
      detail: `refusing unreviewed host command: ${action.args.join(" ")}`,
    };
  const gone = { status: "skipped" as const, detail: `already gone: ${action.detail}` };
  if (!pending()) return gone;
  const { home, env } = permissionPathsOf(paths);
  const codex = action.command === "codex";
  const failed = (why: string) => ({
    status: "failed" as const,
    detail: codex ? `${why}; ${codexStillThere(res.codexHome)}` : why,
  });
  const cwd = action.cwd === null ? {} : { cwd: action.cwd };
  const purpose = `Remove Workit from ${codex ? "Codex" : "Claude Code"} (${action.detail})`;
  let result: ReturnType<HostCommandRunner>;
  if (paths.runHostCommand)
    result = paths.runHostCommand({ command: action.command, args: action.args, ...cwd, purpose });
  else {
    const refused = hostCommandRefusal(home, purpose, env);
    if (refused) return { status: "failed", detail: refused };
    try {
      const step = hostCommand(action.command, action.args, { home, env, ...cwd });
      result = runHostCommand({ ...step, purpose }, { home, env });
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
  }
  if (result.exitCode !== 0)
    // Another run may have removed it meanwhile.
    return pending() ? failed(result.stderr.trim() || `exit ${result.exitCode}`) : gone;
  // Codex answers 0 for a plugin it does not know: its files say whether it is gone.
  if (codex && !paths.runHostCommand && pending())
    return failed(`\`${action.detail}\` succeeded and changed nothing`);
  return { status: "removed", detail: action.detail };
};

/** Runs one reviewed action. */
function applyAction(
  action: UninstallAction,
  res: ResolvedUninstall,
  paths: UninstallPaths,
  backups: string,
): { status: UninstallResultStatus; detail?: string } {
  let status: UninstallResultStatus;
  let detail: string | undefined;
  if (action.kind === "keep-foreign") {
    status = "skipped";
    detail = action.detail;
  } else if (action.kind === "unreadable" || action.kind === "missing-executable") {
    status = "failed";
    detail = action.detail;
  } else if (action.kind === "forget-ownership") {
    // The record stays while the file still holds Workit's rules.
    const kept =
      action.permissionHost === "codex" &&
      existsSync(res.codexRules) &&
      codexRulesState(res.codexRules) !== "none";
    if (!kept) forgetOwnership(action.permissionHost, permissionPathsOf(paths));
    status = kept ? "skipped" : "edited";
    detail = kept ? CODEX_RECORD_KEPT : undefined;
  } else if (action.kind === "remove-completion") {
    // This row's file only: another row's file is that row's to report.
    const platform = paths.platform ?? process.platform;
    const ours = ownedCompletionFiles(cliEnvOf(paths), platform).includes(action.path);
    const removed = ours && removeCompletion(action.path, cliEnvOf(paths), platform);
    if (removed) status = "removed";
    else if (!existsSync(action.path)) {
      status = "skipped";
      detail = "already absent";
    } else if (ours) {
      status = "failed";
      detail = `${action.path} could not be removed`;
    } else {
      status = "skipped";
      detail = COMPLETION_NOT_OURS;
    }
  } else if (action.kind === "remove-ytrack-skill") {
    const recorded = readYtrackSkillRecord(stateDirOf(paths)).find(
      (install) => install.host === action.host && install.path === action.path,
    );
    const [root, home] = skillRootOf(action.host, paths);
    const outcome = recorded
      ? removeYtrackSkill(recorded, stateDirOf(paths), { root, home })
      : {
          status: "skipped" as const,
          detail: "no longer recorded as Workit's",
        };
    status = outcome.status;
    detail = outcome.detail;
  } else if (action.kind === "remove-owned-cli") {
    const outcome = applyOwnedRemoval(action, cliEnvOf(paths), paths.platform);
    status = outcome.status;
    detail = outcome.detail;
  } else if (
    (action.kind === "remove-file" || action.kind === "remove-rules") &&
    codexRulesState(action.path) === "none"
  ) {
    status = "skipped";
    detail = codexRulesKept(action.path);
  } else if (action.kind === "remove-file" || action.kind === "remove-rules") {
    try {
      const removed = removeCodexRules(action.path, permissionPathsOf(paths));
      if (removed) status = existsSync(action.path) ? "edited" : "removed";
      else status = "failed";
      detail = removed ? undefined : `${action.path} is not Workit's Codex rules file`;
    } catch (error) {
      status = "failed";
      detail = error instanceof Error ? error.message : String(error);
    }
  } else if (action.kind === "remove-codex-agent") {
    const inAgents = path.dirname(action.path) === path.join(res.codexHome, "agents");
    if (inAgents && isWorkitCodexAgent(action.path)) {
      try {
        rmSync(action.path, { force: true });
        status = "removed";
      } catch (error) {
        status = "failed";
        detail = error instanceof Error ? error.message : String(error);
      }
    } else {
      status = "skipped";
      detail = "no longer the agent file Workit wrote";
    }
  } else if (action.kind === "host-command") {
    const outcome = applyHostCommand(action, res, paths);
    status = outcome.status;
    detail = outcome.detail;
  } else if (action.kind === "remove-dir") {
    // Resolve before comparing so ".."/symlink tricks can never widen the rm.
    const resolved = path.resolve(action.path);
    const allowed =
      canonicalRemoveDirAllowed(resolved, res, paths) ||
      (resolved === path.resolve(res.codexPluginDir) &&
        path.basename(resolved) === "workit" &&
        path.basename(path.dirname(resolved)) === "plugins") ||
      (resolved === path.resolve(res.piPackageDir) &&
        path.basename(resolved) === "pi" &&
        path.basename(path.dirname(resolved)) === "@workit-dev" &&
        path.basename(path.dirname(path.dirname(resolved))) === "node_modules");
    if (!allowed) {
      status = "failed";
      detail = `refusing to remove non-canonical plugin directory: ${resolved}`;
    } else if (!existsSync(resolved)) {
      status = "skipped";
      detail = "directory already absent";
    } else {
      try {
        rmSync(resolved, { recursive: true, force: true });
        status = "removed";
      } catch (error) {
        status = "failed";
        detail = error instanceof Error ? error.message : String(error);
      }
    }
  } else {
    const cleaner = jsonCleanerFor(action.path, res, paths);
    if (cleaner === null) {
      status = "failed";
      detail = `${action.path} is not a recognized uninstall target for this host`;
    } else {
      const outcome = applyEditJsonRemove(action.path, cleaner, backups);
      status = outcome.status;
      detail = outcome.detail;
    }
  }
  return { status, detail };
}

/** The plan's files that cannot be read now: their host is left untouched. */
const unreadableNow = (actions: readonly UninstallAction[]): Map<UninstallAction, string> => {
  const found = new Map<UninstallAction, string>();
  for (const action of actions) {
    if (action.kind === "unreadable" || action.kind === "missing-executable")
      found.set(action, action.detail);
    else if (action.kind === "edit-json-remove") {
      const existing = readJsonRecord(action.path);
      if (existing.kind === "malformed")
        found.set(action, `${existing.error}; fix or restore it, then run again`);
    }
  }
  return found;
};

/** Applies ONLY the reviewed plan actions with the given path options. Each
 *  planned action yields exactly one result entry. A host with a file that
 *  cannot be read is left untouched; within a host the host command runs
 *  first, and a failed step stops the steps after it (CA-13). */
export function applyUninstall(plan: UninstallPlan, paths: UninstallPaths = {}): UninstallResult {
  const res = resolveUninstallPaths(paths);
  const entries: UninstallResultEntry[] = [];
  const skipped: UninstallHost[] = [];
  // Beside upgrade's config backups, one folder per run.
  const backups = backupFolder(stateDirOf(paths), "uninstall");
  for (const hostPlan of plan.hosts) {
    const host = hostPlan.host;
    const blocked = unreadableNow(hostPlan.actions);
    if (blocked.size > 0) {
      skipped.push(host);
      const files = [...blocked.keys()].map((action) => action.path).join(", ");
      for (const action of hostPlan.actions)
        entries.push({
          host,
          path: action.path,
          ...(blocked.has(action)
            ? { status: "failed" as const, detail: blocked.get(action) }
            : {
                status: "not-run" as const,
                detail: `${host} left untouched until ${files} can be read`,
              }),
        });
      continue;
    }
    const ordered = hostPlan.actions.toSorted(
      (a, b) => Number(b.kind === "host-command") - Number(a.kind === "host-command"),
    );
    let failed = false;
    for (const action of ordered) {
      const outcome: { status: UninstallResultStatus; detail?: string } = failed
        ? { status: "not-run", detail: `an earlier step for ${host} failed` }
        : applyAction(action, res, paths, backups);
      if (outcome.status === "failed") failed = true;
      entries.push({ host, path: action.path, ...outcome });
    }
  }
  return {
    ok: entries.every((e) => e.status !== "failed" && e.status !== "not-run"),
    entries,
    skipped,
  };
}

/** The picker's last line: done, done with problems, or (every row kept) what was kept. */
export const uninstallOutcomeLine = (result: UninstallResult): string => {
  if (!result.ok) return "Uninstall finished with problems.";
  if (result.entries.some((entry) => entry.status !== "skipped")) return "Uninstall complete.";
  return `Nothing removed: kept ${result.entries.map((entry) => entry.path).join(", ")} (each row above says why).`;
};
