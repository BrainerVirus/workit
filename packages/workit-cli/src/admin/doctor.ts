// Shared offline doctor (DG-07/CA-09). One host-neutral engine checks the
// installed Workit surfaces — pins, versions, assets, launchers, runtimes,
// utilities, registrations, config, workspace match, credential metadata, and
// log writability — with no network access except the optional registry probe
// behind the stale-install comparison (CA-04) and fail-open provider CLI
// identity probes. Credentials are handled by gh/glab; token values never enter
// the report, any fix text, or any log event.
import antigravityHooks from "../../../workit-antigravity/hooks.json" with { type: "json" };
import {
  antigravityWorkitPluginDir,
  antigravityWorkitVersion,
  isWorkitAntigravityPluginDir,
  missingT3AntigravityLinks,
  t3AntigravityPluginDirs,
} from "./antigravity-install";
import { codexContentHash, codexTrustBaseline } from "./codex-trust";
import { findHostExecutable } from "./host-install";
import { checkT3Code } from "./t3-code-check";
import {
  personSteps,
  personStepsIn,
  posixLine,
  shellQuote,
  workitWords,
} from "@workit-dev/core/src/core/person-command";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "./guarded-fs";
import {
  configuredGrants,
  entryMismatch,
  remoteFindings,
  sealStatus,
} from "@workit-dev/core/src/autonomy";
import { SUPPORT_MATRIX } from "@workit-dev/core/src/core/support-matrix";
import { inspectMetadataLock } from "@workit-dev/core/src/core/store-lock";
import { isEphemeralCachePath } from "@workit-dev/core/src/core/runtime-identity";
import { EVENT } from "@workit-dev/core/src/core/boundary";
import {
  describeReleaseTracks,
  releaseTracksReport,
} from "@workit-dev/core/src/core/release-tracks";
import { releasePackagesDoctor } from "@workit-dev/core/src/core/release-packages";
import { shippedChangelogFinding } from "@workit-dev/core/src/core/changelog-roll";
import { repoBranchPreset } from "@workit-dev/core/src/core/branch-policy";
import {
  getDiagnosticLogger,
  isConfigObject,
  readConfigFromDir,
} from "@workit-dev/core/src/core/config";
import {
  CONFIG_SCHEMA_BASE_URL,
  configSchemaIssues,
  type ConfigSchemaFile,
} from "@workit-dev/core/src/core/config-schemas";
import { openWords } from "@workit-dev/core/src/core/old-requests";
import { hookNodeReport } from "./hook-node";
import { resolveStateDir } from "@workit-dev/core/src/core/logger";
import {
  LEGACY_MARKER_INFIX,
  configDir as workitConfigDir,
  folderStoreDir,
  isRealDir,
  legacyDirs,
  legacyWorktreesDir,
  stateDir as workitStateDir,
  worktreesDir,
} from "@workit-dev/core/src/core/workit-paths.mjs";
import {
  CHECKS_FILE,
  LEGACY_CHECKS_FILE,
  checkRoot,
  ensureWorkitDir,
} from "@workit-dev/core/src/check-config";
import { isCompiled } from "@workit-dev/core/src/core/compiled";
import {
  findProgram,
  PROGRAM_ENV,
  PROGRAM_TARGETS,
  programOn,
  programPackage,
  programTarget,
} from "@workit-dev/core/src/core/program-bin.mjs";
import { probeScope, type ScopeProbe } from "@workit-dev/core/src/core/heavy-scope";
import {
  describeSource,
  readPressure,
  type PressureReading,
} from "@workit-dev/core/src/core/pressure";
import { repoDir } from "@workit-dev/core/src/core/repo-paths";
import { strayEntries } from "@workit-dev/core/src/store/folder-store";
import { CHECKOUT_LEFTOVERS } from "@workit-dev/core/src/core/checkout-leftovers";
import { REMOVED_FILES, REMOVED_NAMES } from "../removed-names";
import { OPENCODE_NPM_PIN, isCurrentWorkitPlugin } from "./registration";
import {
  readWorkspacesResult,
  resolveWorkspaceFrom,
  resolveWorkspacePolicy,
  workspaceOverlaps,
  workspaceTrailers,
  type WorkspaceConfig,
} from "@workit-dev/core/src/core/workspaces";
import {
  exhaustedProviders,
  shortTime,
  untilText,
  inOwnWords,
} from "@workit-dev/core/src/core/model-fallback";
import { gitDirs, sourceCheckoutOf } from "@workit-dev/core/src/git/facts";
import {
  roleModelIssues,
  sharedModelHosts,
  whenUsedUp,
} from "@workit-dev/core/src/core/role-models";
import {
  CLAUDE_MARKETPLACE_NAME,
  claudeConfigDir,
  claudeWorkitInstalls,
  hostCommand,
  openCodeInstalledPlugin,
  openCodeInstalledPluginRoots,
  type ClaudeWorkitInstall,
} from "./host-install";
import { WORKIT_METHOD_SKILLS } from "@workit-dev/core/src/core/skill-manifests";
import {
  SESSION_HOOK_NAME,
  helperIn,
  inspectSessionHook,
  installSessionHook,
  removeSessionHook,
  workitHookIn,
  type SessionHookInstall,
  type SessionHookRemoval,
  type SessionHookStatus,
} from "@workit-dev/core/src/git/session-hook";
import {
  findUnstagedBackups,
  type BackupFileState,
} from "@workit-dev/core/src/git/unstaged-backups";
import { readHookRuns, type HookRun } from "@workit-dev/core/src/hooks/hook-runs";
import {
  NATIVE_BIN_ENV,
  NATIVE_ENV,
  NATIVE_HOOK_ENV,
  nativeHookToggle,
  nativePlatformPackage,
  probeNativeBinary,
  readNativeFallbacks,
  resolveNativeBinary,
} from "@workit-dev/core/src/core/native-bin";
import {
  NATIVE_WASM_ENV,
  NATIVE_WASM_PATH_ENV,
  nativeWasmToggle,
  resolveWkWasmPath,
} from "@workit-dev/core/src/core/wk-wasm-optin";
import {
  NATIVE_STORE_ENV,
  nativeStoreDoctor,
  nativeStoreToggle,
  storeDir as workitStoreDir,
} from "@workit-dev/core/src/core/native-store";
import { issueTrackerOf } from "@workit-dev/core/src/core/vcs-config";
import {
  YTRACK_INSTALL,
  findYtrack,
  ytrackHostAuth,
  ytrackHostName,
  ytrackLogin,
  ytrackRunner,
  ytrackAuthPathsCommand,
  ytrackStatus,
  type YtrackStatus,
} from "@workit-dev/core/src/core/youtrack-ytrack";
import { pathWants, reviewYtrackPaths } from "@workit-dev/core/src/core/youtrack-paths";
import { unscopedAutoWrites } from "@workit-dev/core/src/doctor-youtrack";
import {
  listYtrackSkill,
  youTrackInUse,
  YTRACK_SKILL_LIST_SINCE,
  YTRACK_UPGRADE,
  ytrackSkillCommand,
} from "@workit-dev/core/src/core/ytrack-skill";
import {
  describeInstall,
  hostLauncherOf,
  isForeignFile,
  listInstalls,
  pathWorkits,
  persistentPath,
  type FoundInstall,
} from "../install/discover";
import {
  isLegacyClaudePlugin,
  LEGACY_SCOPE,
  LEGACY_SCOPE_FIX,
  legacyName,
  legacyScopeInstalls,
} from "../install/legacy-scope";
import { removalCommand, type MigrationCopy } from "../install/migrate";
import { isOwnedLauncher } from "../install/owned";
import { CLI_FIX, planPath } from "../install/path-plan";
import { ownedPaths, ownedVersion, realpathOr } from "../install/paths";
import { onMusl } from "../install/program";
import { readUpdateCache, readUpdatesMode } from "../update-settings";
import {
  CODEX_AGENT_MARKER,
  CODEX_LEGACY_MARKETPLACE,
  CODEX_MARKETPLACE,
  codexHomeDir,
  codexPluginDoubt,
  codexWorkitPlugins,
  readTomlTables,
} from "../upgrade/codex-marketplace";
import {
  grantedCommands,
  nativeDenyHealth,
  permissionCoverage,
  permissionHealth,
  permissionTarget,
  type SetupPermissionHost,
} from "./host-permissions";
import { askGit, gitStops, stoppedText, whenAnswered } from "@workit-dev/core/src/git/run";

type DoctorHost = "cli" | "opencode";

type DoctorCheckId =
  | "runtime"
  | "hook_node"
  | "legacy_dirs"
  | "versions"
  | "codex_pin"
  | "codex_hooks"
  | "codex_agents"
  | "opencode_version"
  | "claude_plugin"
  | "antigravity_plugin"
  | "t3_code"
  | "claude_session_plugin"
  | "codex_session_plugin"
  | "hook_issued_sessions"
  | "workit_on_path"
  | "cli_installs"
  | "version_mix"
  | "legacy_scope"
  | "assets"
  | "launcher"
  | "plugin_files"
  | "utility"
  | "stale_pin"
  | "stale_install"
  | "registry_unreachable"
  | "duplicate_registration"
  | "malformed_config"
  | "workspace_mismatch"
  | "workspace_lock"
  | "session_hook"
  | "youtrack"
  | "youtrack_writes"
  | "ytrack_skill"
  | "ytrack_paths"
  | "github_identity"
  | "gitlab_identity"
  | "log_writable"
  | "heavy_scope"
  | "pressure_gate"
  | "hook_deadline"
  | "grant_endpoint"
  | "grant_remotes"
  | "grant_seal"
  | "hook_runs"
  | "claude_grant_rules"
  | "codex_grant_rules"
  | "checks_config"
  | "workit_notes"
  | "removed_settings"
  | "removed_requests"
  | "stray_workit"
  | "config_schema"
  | "release_packages"
  | "changelog_released"
  | "model_limits"
  | "helper_models"
  | "updates"
  | "claude_permissions"
  | "codex_permissions"
  | "native_deny"
  | "native_runtime"
  | "compiled_program"
  | "git_answers"
  | "unstaged_backups";

/** `info` is a true fact that needs no action (a normal install has no dev
 *  checkout, a newer host CLI than qualified); it counts as passed. */
type DoctorCheckStatus = "pass" | "info" | "warn" | "fail";

export type DoctorCheck = {
  id: DoctorCheckId;
  status: DoctorCheckStatus;
  /** Bounded, path-level detail. Never contains credential values. */
  detail: string;
  fix?: string;
};

type DoctorFix = { id: DoctorCheckId; fix: string };

type DoctorSummary = {
  passed: number;
  warned: number;
  failed: number;
  total: number;
};

export type DoctorReport = {
  ok: boolean;
  exitCode: number;
  /** False when the doctor consulted the npm registry (local-dist version probe). */
  offline: boolean;
  host: DoctorHost;
  checked_at: string;
  summary: DoctorSummary;
  checks: DoctorCheck[];
  fixes: DoctorFix[];
};

export type DoctorOptions = {
  host?: DoctorHost;
  /** The running workit CLI's version (the verb passes it; admin/ never imports
   *  the CLI package.json, so it also runs copied out of the package). */
  cliVersion?: string;
  home?: string;
  configDir?: string;
  stateDir?: string;
  /** Checkout containing packages/ (monorepo or share clone). */
  dev?: string;
  cwd?: string;
  /** Workit store root for the lock check (default: WORKIT_WORKSPACE_ROOT, then cwd). */
  workspaceRoot?: string;
  opencodeConfig?: string;
  /** OpenCode npm `@latest` package cache root (test seam). */
  opencodePackageCacheDir?: string;
  /** Codex home (default: CODEX_HOME, then ~/.codex). */
  codexHome?: string;
  env?: NodeJS.ProcessEnv;
  /** Installer run: only registration/config checks count toward exitCode. */
  installer?: boolean;
  /** The heavy-check scope probe (test seam; default starts a real throwaway scope). */
  scopeProbe?: (env: NodeJS.ProcessEnv) => ScopeProbe;
  /** The heavy-check pressure gate's reading (test seam; default reads PSI or samples the load). */
  pressureProbe?: () => PressureReading;
  /** Running `claude` processes (test seam; default reads `ps`; null = unreadable). */
  claudeProcesses?: () => ClaudeProcess[] | null;
  /** Running Codex app-server and CLI processes (test seam; default reads `ps`; null = unreadable). */
  codexProcesses?: () => ClaudeProcess[] | null;
  /** The directories on PATH in a new terminal, null when unknown (default: this one's). */
  loginPath?: () => string[] | null;
  /** `upgrade`: only the version, asset, agent and permission checks `workit upgrade` can fix. */
  only?: "upgrade";
  /** The platform the location rows resolve for (test seam; default process.platform). */
  platform?: NodeJS.Platform;
};

export type ClaudeProcess = { pid: number; startedMs: number; args: string };

type Resolved = {
  host: DoctorHost;
  home: string;
  configDir: string;
  stateDir: string;
  /** The dirs the caller passed (a fixture); unset, readers resolve them from env like the CLI. */
  explicitDirs: { config?: string; state?: string };
  cwd: string;
  workspaceRoot: string;
  dev: string | null;
  opencodeConfig: string;
  /** Explicit OpenCode package cache (test seam); null reads OpenCode's own cache. */
  opencodePackageCacheDir: string | null;
  /** Where hook processes record runs and deadline skips (core's
   *  resolveStateDir, unless a state dir is given). */
  hookStateDir: string;
  platform: NodeJS.Platform;
  codexHome?: string;
  env: NodeJS.ProcessEnv;
  installer: boolean;
  cliVersion: string | null;
  scopeProbe: (env: NodeJS.ProcessEnv) => ScopeProbe;
  pressureProbe: () => PressureReading;
  claudeProcesses: () => ClaudeProcess[] | null;
  codexProcesses: () => ClaudeProcess[] | null;
  loginPath?: () => string[] | null;
};

const findDevFromCwd = (cwd: string): string | null => {
  let dir = path.resolve(cwd);
  while (true) {
    if (existsSync(path.join(dir, "packages", "workit-core", "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
};

/** Running processes whose command `match`es, with their start time, from `ps` (Linux and macOS); null when unreadable. */
const listProcessesMatching = (match: (args: string) => boolean): ClaudeProcess[] | null => {
  const r = spawnSync("ps", ["-eo", "pid=,lstart=,args="], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  const found: ClaudeProcess[] = [];
  for (const row of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(row);
    if (!m || !match(m[3])) continue;
    const startedMs = Date.parse(m[2]);
    if (Number.isFinite(startedMs)) found.push({ pid: Number(m[1]), startedMs, args: m[3] });
  }
  return found;
};

/** `ps` lstart has one-second resolution: a process that started in the same
 *  second as an install (the daemon `workit upgrade` restarts) reads up to a
 *  second early, so a start within this slack of the install counts as after it. */
const PS_START_SLACK_MS = 2000;
const startedBefore = (proc: ClaudeProcess, installedMs: number): boolean =>
  proc.startedMs + PS_START_SLACK_MS < installedMs;

/** Running `claude` processes with their start time. */
const listClaudeProcesses = (): ClaudeProcess[] | null =>
  listProcessesMatching((args) => /^(\S*\/)?claude(\s|$)/.test(args));

/** Running Codex CLI and app-server processes (`codex` or `node .../codex.js`); the pid-update-loop watcher loads no plugin. */
const listCodexProcesses = (): ClaudeProcess[] | null =>
  listProcessesMatching(
    (args) =>
      /^(\S*\/)?codex(\.js)?(\s|$)|^(\S*\/)?node(js)?\s+(\S+\s+)*?\S*\/codex(\.js)?(\s|$)/.test(
        args,
      ) && !/\bdaemon\s+pid-update-loop\b/.test(args),
  );

const resolve = (options: DoctorOptions): Resolved => {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? os.homedir();
  const homeEnv = { ...env, HOME: home };
  const configDir = options.configDir ?? workitConfigDir(homeEnv, options.platform);
  const stateDir = options.stateDir ?? workitStateDir(homeEnv, options.platform);
  const cwd = options.cwd ?? process.cwd();
  // An empty WORKIT_DEV is unset: every row must agree on whether
  // there is a dev checkout (`""` read as one by some rows and none by others).
  const dev = options.dev?.trim() || env.WORKIT_DEV?.trim() || findDevFromCwd(cwd);
  return {
    explicitDirs: { config: options.configDir, state: options.stateDir },
    host: options.host ?? "cli",
    home,
    configDir,
    stateDir,
    cwd,
    workspaceRoot: options.workspaceRoot ?? env.WORKIT_WORKSPACE_ROOT ?? cwd,
    dev,
    opencodeConfig:
      options.opencodeConfig ??
      // As upgrade and OpenCode itself: XDG_CONFIG_HOME first, else ~/.config.
      path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode", "opencode.json"),
    opencodePackageCacheDir: options.opencodePackageCacheDir ?? null,
    hookStateDir: options.stateDir ?? (env.WORKIT_STATE_DIR || resolveStateDir()),
    platform: options.platform ?? process.platform,
    codexHome: options.codexHome,
    env,
    installer: options.installer ?? false,
    cliVersion: options.cliVersion ?? null,
    scopeProbe: options.scopeProbe ?? probeScope,
    pressureProbe: options.pressureProbe ?? (() => readPressure()),
    claudeProcesses: options.claudeProcesses ?? listClaudeProcesses,
    codexProcesses: options.codexProcesses ?? listCodexProcesses,
    loginPath: options.loginPath,
  };
};

const readJson = (p: string): Record<string, any> | null => {
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : null;
  } catch {
    return null;
  }
};

// AR-07/CA-37: a JSON file that parses but is not an object (null, scalar,
// array) is not a config file — the readers classify it malformed, so the
// doctor must flag it too (a parse-only gate would call it healthy = fail-open).
const parsesAsConfigObject = (p: string): boolean => {
  try {
    return isConfigObject(JSON.parse(readFileSync(p, "utf8")));
  } catch {
    return false;
  }
};

// V2 registers under `plugins`; the deprecated `plugin` key is still read so doctor can flag it.
const pluginEntries = (cfg: Record<string, any> | null): string[] => {
  const entries = [cfg?.plugins, cfg?.plugin].flatMap((value) =>
    Array.isArray(value) ? value : typeof value === "string" ? [value] : [],
  );
  return [
    ...new Set(
      entries.filter(
        (entry): entry is string => typeof entry === "string" && isCurrentWorkitPlugin(entry),
      ),
    ),
  ];
};

// win32 executables carry an .exe suffix (bun.exe, git.exe), so probe both
// names — statSync with the bare name would never find them.
const commandOnPath = (name: string, env: NodeJS.ProcessEnv): boolean =>
  findOnPath(process.platform === "win32" ? [name, `${name}.exe`] : [name], env) !== null;

/** Names a shell resolves for `name` on win32: one per PATHEXT extension
 * (npm installs global bins as `workit.cmd`). Elsewhere just `name`. */
const pathextNames = (name: string, env: NodeJS.ProcessEnv): string[] =>
  process.platform === "win32"
    ? (env.PATHEXT ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .filter(Boolean)
        .map((ext) => `${name}${ext.toLowerCase()}`)
    : [name];

/** Absolute path of the first executable among `names` on env.PATH, or null. */
const findOnPath = (names: string[], env: NodeJS.ProcessEnv): string | null => {
  const dirs = (env.PATH ?? process.env.PATH ?? "").split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    for (const candidateName of names) {
      const candidate = path.join(dir, candidateName);
      try {
        const st = statSync(candidate);
        if (process.platform !== "win32" && (st.mode & 0o111) === 0) continue;
        return candidate;
      } catch {
        /* keep scanning */
      }
    }
  }
  return null;
};

/** What to spawn for a command: Windows starts none by the name of its npm `.cmd`. */
const spawnable = (bin: string, args: string[], env: NodeJS.ProcessEnv): [string, string[]] => {
  if (process.platform === "win32" && !path.isAbsolute(bin))
    try {
      const found = hostCommand(bin, args, { env });
      return [found.command, found.args];
    } catch {
      // Not there, or no npm shim: the spawn itself says so.
    }
  return [bin, args];
};

const versionOf = (bin: string, env: NodeJS.ProcessEnv, timeout?: number): string | null => {
  const r = spawnSync(...spawnable(bin, ["--version"], env), {
    encoding: "utf8",
    env,
    timeout,
    // A program that ignores the polite signal would hold doctor for as long as it runs.
    killSignal: "SIGKILL",
  });
  if (r.error) return null;
  return (r.stdout ?? "").trim();
};

const semverAtLeast = (version: string, min: string): boolean => {
  const a = version
    .replace(/^v/, "")
    .split(".")
    .map((n) => Number(n) || 0);
  const b = min.split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return true;
};

const resolveBun = (env: NodeJS.ProcessEnv): string | null => {
  if (env.BUN && existsSync(env.BUN)) return env.BUN;
  for (const candidate of [
    // The doctor's own HOME (a temp home in tests), not the process owner's.
    path.join(env.HOME || os.homedir(), ".bun/bin/bun"),
    "/usr/local/bin/bun",
    "/usr/bin/bun",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return commandOnPath("bun", env) ? "bun" : null;
};

// Installation checks ---------------------------------------------------------

// The runtime that matters is the one running workit (process.execPath)
// against the CLI's engines floor (SUPPORT_MATRIX.node.minimum mirrors it). A
// different `node` first on PATH (a version manager's default) is reported, not
// failed: it does not run this CLI.
const checkRuntime = (res: Resolved): DoctorCheck => {
  if (isCompiled()) {
    const node = versionOf("node", res.env);
    // On Linux and macOS the hooks start without one too (bin/start.sh).
    const missed = node === null && res.platform === "win32";
    return {
      id: "runtime",
      status: missed ? "warn" : "pass",
      detail: `workit runs in its compiled program, without Node; ${node === null ? `no node is on PATH${missed ? ", and host hooks need one" : ""}` : `node on PATH is ${node}`}`,
      ...(missed
        ? { fix: `Put Node ${SUPPORT_MATRIX.node.minimum}+ on PATH (host hooks launch \`node\`)` }
        : {}),
    };
  }
  const running = `v${process.versions.node}`;
  const runningOk = semverAtLeast(running, SUPPORT_MATRIX.node.minimum);
  const pathNode = versionOf("node", res.env);
  const bun = resolveBun(res.env);
  const bunVersion = bun ? versionOf(bun, res.env) : null;
  const bunOk = bunVersion !== null;
  const needsBun = res.dev !== null;
  if (!runningOk) {
    return {
      id: "runtime",
      status: "fail",
      detail: `node ${SUPPORT_MATRIX.node.minimum}+ required (workit runs under ${running} at ${process.execPath})`,
      fix: `Install Node ${SUPPORT_MATRIX.node.minimum}+ (declared support: ${SUPPORT_MATRIX.node.minimum}/current)`,
    };
  }
  const pathNote =
    pathNode !== null && pathNode !== running
      ? `; node on PATH is ${pathNode}${semverAtLeast(pathNode, SUPPORT_MATRIX.node.minimum) ? "" : ` (below ${SUPPORT_MATRIX.node.minimum}; it does not run this CLI)`}`
      : "";
  if (pathNode === null) {
    // Host hooks start `node` from PATH.
    return {
      id: "runtime",
      status: "warn",
      detail: `workit runs under node ${running}, but no node is on PATH for host hooks`,
      fix: `Put Node ${SUPPORT_MATRIX.node.minimum}+ on PATH (host hooks launch \`node\`)`,
    };
  }
  if (!bunOk && needsBun) {
    return {
      id: "runtime",
      status: "fail",
      detail: `bun not found on PATH (dev checkout requires the pinned toolchain ${SUPPORT_MATRIX.bun})`,
      // react-doctor-disable-next-line react-doctor/plugin-update-trust-risk -- display text only: `fix` is printed (verbs/doctor.ts, --json `fixes`), never executed; workit downloads and runs nothing here.
      fix: `Install bun ${SUPPORT_MATRIX.bun} (curl -fsSL https://bun.sh/install | bash)`,
    };
  }
  const pathOld = !semverAtLeast(pathNode, SUPPORT_MATRIX.node.minimum);
  return {
    id: "runtime",
    status: bunOk && !pathOld ? "pass" : "info",
    detail: `node ${running} (>=${SUPPORT_MATRIX.node.minimum})${pathNote}, ${bunOk ? `bun ${bunVersion}` : "no bun (needed only for a dev checkout)"}`,
  };
};

type HookEntry = {
  host: string;
  entry: string;
  args: string[];
  payload: object;
};

/** Every installed hook launcher this doctor can run: Claude Code and Codex. */
const installedHookEntries = (res: Resolved, cwd: string): HookEntry[] => {
  const entries: HookEntry[] = [];
  const prompt = { session_id: "workit-doctor-probe", cwd, prompt: "" };
  for (const install of claudeWorkitInstalls(res.home, res.env, res.cwd)) {
    const entry = path.join(install.installPath, "bin", "workit-hook.mjs");
    if (existsSync(entry))
      entries.push({
        host: "claude_code",
        entry,
        args: [],
        payload: { hook_event_name: "UserPromptSubmit", ...prompt },
      });
  }
  for (const install of codexWorkitInstalls(res)) {
    const entry = install.root ? path.join(install.root, "dist", "workit-hook.js") : "";
    if (entry && existsSync(entry))
      entries.push({
        host: "codex",
        entry,
        args: [],
        payload: {
          hook_event_name: "UserPromptSubmit",
          turn_id: "workit-doctor",
          ...prompt,
        },
      });
  }
  return entries;
};

/** How bin/start.sh begins the failure it records when nothing here can run a hook. */
const NO_NODE = "no Node ";

/** Why one hook run is not a valid answer, or null when it is. */
const hookRunProblem = (run: ReturnType<typeof spawnSync>, failures: HookRun[]): string | null => {
  if (failures.length > 0) return failures.map((f) => f.failure).join("; ");
  if (run.error) return run.error.message;
  if (run.status !== 0 && run.status !== 2) {
    const stderr =
      String(run.stderr ?? "")
        .trim()
        .split("\n")
        .at(-1) ?? "";
    return `exited ${run.status ?? `on ${run.signal ?? "a signal"}`}${stderr ? `: ${stderr.slice(0, 300)}` : ""}`;
  }
  try {
    const answer: unknown = JSON.parse(String(run.stdout ?? "").trim() || "null");
    if (answer !== null && typeof answer === "object" && !Array.isArray(answer)) return null;
  } catch {
    // reported below
  }
  return `answered ${JSON.stringify(
    String(run.stdout ?? "")
      .trim()
      .slice(0, 120),
  )}, not a JSON object`;
};

/**
 * Runs each installed hook launcher once, as the host would: bin/start.sh, or the
 * PATH `node` on Windows and for an older plugin, started in the doctor's working
 * directory (where a version manager picks the repo's pinned Node), one harmless
 * event on stdin, the Rust binary left out, and a scratch state
 * dir (holding only the recorded node.json) so the probe writes nothing real.
 * A hook that records a failure row, exits other than 0 or 2, or answers
 * anything but a JSON object did not run.
 */
const runInstalledHooks = (res: Resolved): { ran: string[]; failed: string[] } => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "workit-doctor-hooks-"));
  const out = { ran: [] as string[], failed: [] as string[] };
  try {
    const entries = installedHookEntries(res, scratch);
    entries.forEach((hook, index) => {
      const state = path.join(scratch, `state-${index}`);
      mkdirSync(state, { recursive: true });
      try {
        copyFileSync(path.join(res.hookStateDir, "node.json"), path.join(state, "node.json"));
      } catch {
        // No recorded node: the launcher scans as it would in the host.
      }
      const env: NodeJS.ProcessEnv = {
        ...res.env,
        HOME: res.home,
        WORKIT_STATE_DIR: state,
      };
      delete env.CLAUDE_ENV_FILE;
      delete env.WORKIT_HOOK_REEXEC;
      const start = path.join(path.dirname(path.dirname(hook.entry)), "bin", "start.sh");
      const byShell = process.platform !== "win32" && existsSync(start);
      // The Rust binary answers this event itself: that would say nothing about the rest.
      if (byShell) env.WORKIT_NATIVE_HOOK = "0";
      if (hook.host === "claude_code") env.CLAUDE_PLUGIN_ROOT = path.dirname(path.dirname(start));
      const [command, args] = byShell
        ? ["/bin/sh", [start, hook.host.replace("_", "-")]]
        : ["node", [hook.entry, ...hook.args]];
      const run = spawnSync(command, args, {
        cwd: res.cwd,
        input: JSON.stringify(hook.payload),
        encoding: "utf8",
        env,
        timeout: 40_000,
        windowsHide: true,
      });
      // No node on PATH: the base hook_node row already says so.
      if (run.error && "code" in run.error && run.error.code === "ENOENT") return;
      const failures = readHookRuns(state).filter(
        (row) => row.failure !== undefined && row.event !== PROGRAM_FALLBACK,
      );
      // The same from start.sh, which then found neither a Node nor the compiled program.
      if (failures.some((row) => row.failure?.startsWith(NO_NODE))) return;
      const problem = hookRunProblem(run, failures);
      if (problem) out.failed.push(`${hook.host} ${hook.entry}: ${problem}`);
      else out.ran.push(hook.host);
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return out;
};

// Claude Code and Codex start their hooks with the PATH `node`, after the Rust
// binary and the compiled program (bin/start.sh), which need none. Below the
// floor the launchers look for a newer one themselves (a recorded node, then a
// version-manager scan); with none they fail open and every verdict fails with
// no_session, so this is the one place that says so. Then each installed hook
// launcher runs once (runInstalledHooks): a hook that does not answer fails.
const checkHookNode = (res: Resolved): DoctorCheck => {
  const base = hookNodeBase(res);
  const hooks = runInstalledHooks(res);
  if (hooks.failed.length > 0)
    return {
      id: "hook_node",
      status: "fail",
      detail: `${hooks.failed.length} installed hook${hooks.failed.length === 1 ? "" : "s"} did not run under the node this directory resolves (they fail open, so the host runs with Workit off): ${hooks.failed.join("; ")}. ${base.detail}`,
      fix:
        base.fix ??
        "Reinstall the hosts' plugins with `workit upgrade`, then re-run `workit doctor` from this directory",
    };
  if (hooks.ran.length === 0) return base;
  // Without a Node they ran all the same: on the compiled program.
  if (base.status === "warn")
    return {
      id: "hook_node",
      status: "pass",
      detail: `no Node ${SUPPORT_MATRIX.node.minimum}+ here, and none is needed: installed hooks ran on the compiled program: ${hooks.ran.join(", ")}`,
    };
  return {
    ...base,
    detail: `${base.detail}; installed hooks ran: ${hooks.ran.join(", ")}`,
  };
};

const hookNodeBase = (res: Resolved): DoctorCheck => {
  const floor = SUPPORT_MATRIX.node.minimum;
  const report = hookNodeReport(
    { ...res.env, HOME: res.home, WORKIT_STATE_DIR: res.stateDir },
    versionOf("node", res.env),
  );
  if (report.pathOk)
    return {
      id: "hook_node",
      status: "pass",
      detail: `hooks run on the PATH node ${report.pathVersion} (>=${floor})`,
    };
  const found = report.pathVersion ?? "none on PATH";
  if (report.resolved)
    return {
      id: "hook_node",
      status: "info",
      detail: `PATH node is ${found} (below ${floor}); hooks re-run on ${report.resolved.path}${report.resolved.version ? ` (${report.resolved.version})` : ""}, from ${{ env: "WORKIT_NODE", recorded: "the node recorded by workit setup", scan: "a version-manager scan" }[report.resolved.source]}`,
    };
  return {
    id: "hook_node",
    status: "warn",
    detail: `PATH node is ${found} (below ${floor}) and no Node ${floor}+ was found: Claude Code and Codex hooks are off (they fail open; verdicts fail with no_session)`,
    fix: `Install Node ${floor} (fnm install ${floor}), or run \`workit setup\` from a Node ${floor} shell so Workit records it, or set WORKIT_NODE to a Node ${floor}+ binary`,
  };
};

/** The command that finishes a move migrateLegacyDirs could not make (the new dir already exists). */
const legacyFinishCommand = (
  entry: { legacy: string; target: string },
  platform: NodeJS.Platform,
  stamp: string,
): string => {
  const moved = `${entry.legacy}${LEGACY_MARKER_INFIX}${stamp}`;
  if (platform === "win32")
    return `in PowerShell: robocopy "${entry.legacy}" "${entry.target}" /E /XC /XN /XO; Rename-Item -LiteralPath "${entry.legacy}" -NewName "${path.basename(moved)}"; Get-Item -LiteralPath "${moved}"`;
  return `cp -Rn ${shellQuote(`${entry.legacy}/.`)} ${shellQuote(`${entry.target}/`)} && mv ${shellQuote(entry.legacy)} ${shellQuote(moved)} && ls -d ${shellQuote(moved)}`;
};

/**
 * The pre-move worktree root (`~/.cache/workit-wt`) while anything is left in
 * it. Never moved: a session may be using a worktree there; gc sweeps merged ones.
 */
const oldWorktreeRoot = (env: NodeJS.ProcessEnv, platform: string): string | null => {
  const old = legacyWorktreesDir(env);
  let left: string[];
  try {
    left = readdirSync(old);
  } catch {
    return null;
  }
  if (left.length === 0) return null;
  return `${old} still holds worktrees (${left.length} repo dir${left.length === 1 ? "" : "s"}) from before they moved to ${worktreesDir(env, platform)}; Workit leaves them in place and \`workit gc --worktrees --apply\` removes merged ones`;
};

/** Pre-XDG Workit directories: a leftover one (with the command that finishes it) or a finished move. */
const checkLegacyDirs = (res: Resolved): DoctorCheck => {
  const env = { ...res.env, HOME: res.home };
  const worktrees = oldWorktreeRoot(env, res.platform);
  const entries = legacyDirs(env, res.platform);
  const leftover = entries.filter((entry) => isRealDir(entry.legacy));
  if (leftover.length > 0) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "Z");
    return {
      id: "legacy_dirs",
      status: "warn",
      detail: leftover
        .map(
          (entry) =>
            `${entry.legacy} is a pre-XDG Workit ${entry.kind} dir left beside ${entry.target}`,
        )
        .concat(worktrees ?? [])
        .join("; "),
      fix: leftover.map((entry) => legacyFinishCommand(entry, res.platform, stamp)).join("\n"),
    };
  }
  const markers = entries.flatMap((entry) => {
    const prefix = `${path.basename(entry.legacy)}${LEGACY_MARKER_INFIX}`;
    try {
      return readdirSync(path.dirname(entry.legacy))
        .filter((name) => name.startsWith(prefix))
        .map((name) => `${entry.legacy} moved to ${entry.target} (${name.slice(prefix.length)})`);
    } catch {
      return [];
    }
  });
  const notes = [...markers, ...(worktrees ? [worktrees] : [])];
  if (notes.length > 0) return { id: "legacy_dirs", status: "info", detail: notes.join("; ") };
  return {
    id: "legacy_dirs",
    status: "pass",
    detail: "no pre-XDG Workit directories",
  };
};

const checkVersions = (res: Resolved): DoctorCheck => {
  if (!res.dev) {
    return {
      id: "versions",
      status: "info",
      detail: "installed package, not a dev checkout — version parity applies to checkouts only",
    };
  }
  const corePkg = readJson(path.join(res.dev, "packages/workit-core/package.json"));
  if (!corePkg) {
    return {
      id: "versions",
      status: "warn",
      detail: "dev checkout has no workit-core manifest — skipping version parity",
    };
  }
  const refs = new Set<string>();
  for (const name of ["workit-opencode", "workit-cli"]) {
    const pkg = readJson(path.join(res.dev, "packages", name, "package.json"));
    // Adapters bundle core into dist/, so it is a devDependency (N19).
    const dep =
      pkg?.dependencies?.["@workit-dev/core"] ?? pkg?.devDependencies?.["@workit-dev/core"];
    if (typeof dep === "string") refs.add(dep);
  }
  if (refs.size === 0) {
    return {
      id: "versions",
      status: "warn",
      detail: "no adapter core references found in the dev checkout",
    };
  }
  const problems: string[] = [];
  if (refs.size > 1) {
    problems.push(`adapters pin different core versions: ${[...refs].join(", ")}`);
  }
  const opencodePkg = readJson(path.join(res.dev, "packages/workit-opencode/package.json"));
  const sdk =
    opencodePkg?.dependencies?.["@opencode/plugin"] ??
    opencodePkg?.devDependencies?.["@opencode/plugin"];
  const sdkVersion = typeof sdk === "string" ? (sdk.match(/^\d+(?:\.\d+){0,2}/) ?? [])[0] : null;
  if (sdkVersion && !semverAtLeast(sdkVersion, SUPPORT_MATRIX.opencode.minimum)) {
    problems.push(
      `@opencode/plugin ${sdk} is older than the supported minimum ${SUPPORT_MATRIX.opencode.minimum}`,
    );
  }
  if (problems.length === 0) {
    return {
      id: "versions",
      status: "pass",
      detail: `adapter core references consistent (${[...refs].join(", ")})`,
    };
  }
  return {
    id: "versions",
    status: "fail",
    detail: problems.join("; "),
    fix: "Align every adapter to the same @workit-dev/core version (rewrite-workspace-deps.ts) or reinstall",
  };
};

/** Repair text for an OpenCode older than the V2 minimum. */
export const OPENCODE_V1_FIX = `OpenCode < ${SUPPORT_MATRIX.opencode.minimum} cannot load Workit (V2 plugin API only): upgrade OpenCode to ${SUPPORT_MATRIX.opencode.minimum}+`;

/**
 * The installed OpenCode CLI must speak the V2 plugin API (Workit 3 retired
 * the V1 `server()` entry). Bounded probe; an absent CLI is not an error.
 */
const checkOpencodeVersion = (res: Resolved): DoctorCheck => {
  const minimum = SUPPORT_MATRIX.opencode.minimum;
  if (!commandOnPath("opencode", res.env))
    return {
      id: "opencode_version",
      status: "pass",
      detail: "opencode CLI not on PATH — skipping version check",
    };
  // OpenCode writes a log under its data dir even for --version: point its XDG
  // dirs at a throwaway directory so the doctor never writes into the home.
  const scratch = mkdtempSync(path.join(os.tmpdir(), "workit-doctor-opencode-"));
  let raw: string | null;
  try {
    raw = versionOf(
      "opencode",
      {
        ...res.env,
        XDG_DATA_HOME: path.join(scratch, "data"),
        XDG_STATE_HOME: path.join(scratch, "state"),
        XDG_CACHE_HOME: path.join(scratch, "cache"),
      },
      5_000,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const installed = raw ? ((raw.match(/\d+\.\d+\.\d+/) ?? [])[0] ?? null) : null;
  if (installed === null)
    return {
      id: "opencode_version",
      status: "warn",
      detail: `could not read the installed opencode version — Workit needs OpenCode ${minimum}+`,
      fix: OPENCODE_V1_FIX,
    };
  if (semverAtLeast(installed, minimum))
    return {
      id: "opencode_version",
      status: "pass",
      detail: `opencode ${installed} supports the V2 plugin API (minimum ${minimum})`,
    };
  return {
    id: "opencode_version",
    status: "fail",
    detail: `opencode ${installed} is older than the supported minimum ${minimum}`,
    fix: OPENCODE_V1_FIX,
  };
};

// The Codex CLI is a qualification host, not a runtime dependency: evidence
// covers exactly SUPPORT_MATRIX.codex.cli. A newer install keeps working and is
// reported as info; only an older one than the evidence warns.
const checkCodexPin = (res: Resolved): DoctorCheck => {
  const qualified = SUPPORT_MATRIX.codex.cli;
  if (!commandOnPath("codex", res.env))
    return {
      id: "codex_pin",
      status: "pass",
      detail: "codex CLI not on PATH — skipping pin check",
    };
  const raw = versionOf("codex", res.env);
  const installed = raw ? ((raw.match(/\d+\.\d+\.\d+/) ?? [])[0] ?? null) : null;
  if (installed === null)
    return {
      id: "codex_pin",
      status: "warn",
      detail: `could not parse the installed codex version — cannot confirm the qualified ${qualified}`,
      fix: `Reinstall the qualified Codex CLI ${qualified} or record fresh qualification evidence`,
    };
  if (installed === qualified)
    return {
      id: "codex_pin",
      status: "pass",
      detail: `codex CLI ${installed} matches the qualified pin`,
    };
  // A host CLI newer than the evidence is the normal drift of an updating
  // install: say which version was qualified, ask for nothing.
  if (semverAtLeast(installed, qualified))
    return {
      id: "codex_pin",
      status: "info",
      detail: `codex CLI ${installed} is newer than the qualified ${qualified}`,
    };
  return {
    id: "codex_pin",
    status: "warn",
    detail: `codex CLI ${installed} is older than the qualified ${qualified}`,
    fix: `Reinstall the qualified Codex CLI ${qualified} or record fresh qualification evidence`,
  };
};

// Codex plugin install ---------------------------------------------------------
// Verified against codex-cli 0.160.1 on scratch homes: `codex plugin add`
// records `[plugins."<plugin>@<marketplace>"] enabled = true` in
// `$CODEX_HOME/config.toml` and installs under
// `$CODEX_HOME/plugins/cache/<marketplace>/<plugin>/<version>`.

type CodexWorkitInstall = {
  id: string;
  marketplace: string;
  root: string | null;
  version: string | null;
  configFile: string;
};

const codexHomeOf = (res: Resolved): string => res.codexHome ?? codexHomeDir(res.home, res.env);

/** Enabled `workit@<marketplace>` plugins and their newest cached install. */
const codexWorkitInstalls = (res: Resolved): CodexWorkitInstall[] => {
  const codexHome = codexHomeOf(res);
  return codexWorkitPlugins(codexHome)
    .filter(
      (plugin) =>
        plugin.enabled &&
        // The user's own `workit` under the earlier name is not a move to finish.
        (plugin.marketplace !== CODEX_LEGACY_MARKETPLACE ||
          codexPluginDoubt(codexHome, plugin) === null),
    )
    .map(({ id, marketplace, cache, versions }) => {
      const version = versions.reduce<string | null>(
        (best, v) => (best && semverAtLeast(best, v) ? best : v),
        null,
      );
      return {
        id,
        marketplace,
        root: version ? path.join(cache, version) : null,
        version,
        configFile: path.join(codexHome, "config.toml"),
      };
    });
};

/** The command that reinstalls one; under the old marketplace name, the move to the new one. */
const codexReinstall = ({ id, marketplace }: CodexWorkitInstall): string =>
  marketplace === CODEX_LEGACY_MARKETPLACE
    ? "workit upgrade --hosts=codex"
    : personSteps([
        ["codex", "plugin", "remove", id],
        ["codex", "plugin", "add", id],
      ]);

const snakeEvent = (event: string): string =>
  event.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/**
 * The hash codex-cli 0.160.1 records as `trusted_hash` for one command hook:
 * sha256 of the compact, key-sorted JSON `{event_name, hooks: [{async,
 * command, timeout, type}], matcher?}` with Codex's defaults (async false,
 * timeout 600). Derived and checked against `hooks/list` from `codex
 * app-server` for every workit hook. Null for a handler shape it was not
 * checked against: the doctor then only checks that a trust entry exists.
 */
const codexHookHash = (event: string, matcher: unknown, handler: Record<string, unknown>) => {
  // Codex hashes the command of its own system, as `command` (codex-rs/hooks discovery.rs).
  const command =
    process.platform === "win32" ? (handler.commandWindows ?? handler.command) : handler.command;
  if (
    handler.type !== "command" ||
    typeof command !== "string" ||
    Object.keys(handler).some(
      (k) => !["type", "command", "commandWindows", "timeout", "async"].includes(k),
    )
  )
    return null;
  const hook = {
    async: handler.async ?? false,
    command,
    timeout: handler.timeout ?? 600,
    type: "command",
  };
  const body = {
    event_name: snakeEvent(event),
    hooks: [hook],
    ...(typeof matcher === "string" ? { matcher } : {}),
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`;
};

type CodexHookTrust = {
  key: string;
  hash: string | null;
  state: "trusted" | "untrusted" | "modified" | "disabled";
};

const codexHookTrust = (
  install: CodexWorkitInstall,
  tables: Map<string, Record<string, string | boolean>>,
): CodexHookTrust[] | null => {
  const hooks = install.root
    ? readJson(path.join(install.root, "hooks", "hooks.json"))?.hooks
    : null;
  if (!hooks || typeof hooks !== "object") return null;
  const content = codexContentHash(install.root!);
  const baseline = codexTrustBaseline(install.configFile, install.id);
  /** Whether Codex compares another plugin than this one: any of its files changed. */
  const otherFiles = (state: Record<string, string | boolean> | undefined): boolean => {
    const expected = state?.trusted_content_hash ?? baseline;
    return content !== null && typeof expected === "string" && expected !== content;
  };
  const result: CodexHookTrust[] = [];
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((group: any, g: number) => {
      const handlers: unknown[] = Array.isArray(group?.hooks) ? group.hooks : [];
      handlers.forEach((handler, h) => {
        const key = `${install.id}:hooks/hooks.json:${snakeEvent(event)}:${g}:${h}`;
        const hash = codexHookHash(
          event,
          group?.matcher,
          (handler ?? {}) as Record<string, unknown>,
        );
        const state = tables.get(["hooks", "state", key].join("\0"));
        const trusted = typeof state?.trusted_hash === "string" ? state.trusted_hash : null;
        result.push({
          key,
          hash,
          state:
            state?.enabled === false
              ? "disabled"
              : trusted === null
                ? "untrusted"
                : (hash !== null && trusted !== hash) || otherFiles(state)
                  ? "modified"
                  : "trusted",
        });
      });
    });
  }
  return result;
};

/** How `codex_hooks` begins while hooks wait for the person; `workit upgrade` reads it. */
export const CODEX_HOOKS_WAIT =
  "Codex skips Workit's hooks until you trust them, so no Workit check runs there";

/**
 * Codex skips plugin hooks until the user trusts the current definition
 * (developers.openai.com/codex/plugins/build). codex-cli 0.160.1 records trust
 * in config.toml as `[hooks.state."<plugin>:hooks/hooks.json:<event>:<group>:<handler>"]
 * trusted_hash = "sha256:…"`; `/hooks` in the TUI and the startup "Hooks need
 * review" prompt write it. Since October 2026 a `trusted_content_hash` stands beside it
 * (codex-trust.ts). An untrusted, changed or disabled workit hook warns.
 */
const checkCodexHooks = (res: Resolved): DoctorCheck => {
  const installs = codexWorkitInstalls(res);
  if (installs.length === 0)
    return {
      id: "codex_hooks",
      status: "pass",
      detail: "no Workit Codex plugin enabled — skipping",
    };
  const tables = readTomlTables(installs[0].configFile);
  const problems: string[] = [];
  const toTrust: CodexHookTrust[] = [];
  let reinstall: string | undefined;
  let total = 0;
  for (const install of installs) {
    const trust = codexHookTrust(install, tables);
    if (!trust) {
      problems.push(`${install.id}: no installed hooks/hooks.json`);
      reinstall ??= codexReinstall(install);
      continue;
    }
    total += trust.length;
    for (const state of ["untrusted", "modified", "disabled"] as const) {
      const hit = trust.filter((t) => t.state === state);
      if (hit.length > 0)
        problems.push(
          `${install.id}: ${hit.length} of ${trust.length} hooks ${state === "modified" ? "changed since trusted" : state} (${hit.map((t) => t.key.split(":")[2]).join(", ")})`,
        );
    }
    toTrust.push(...trust.filter((t) => t.state !== "trusted"));
  }
  if (problems.length === 0)
    return {
      id: "codex_hooks",
      status: "pass",
      detail: `${total} Workit Codex plugin hooks trusted (${installs.map((i) => `${i.id} ${i.version ?? "?"}`).join(", ")})`,
    };
  // Trust goes through Codex's own review: pasted config lines would bypass
  // it and duplicate an existing [hooks.state."…"] table, which breaks config.toml.
  const disabled = toTrust.some((t) => t.state === "disabled");
  const fix =
    reinstall ??
    `Start \`codex\`, run \`/hooks\` and ${disabled ? "enable and " : ""}trust the workit hooks (or pick "Trust all and continue" when Codex asks you to review hooks at startup)`;
  return {
    id: "codex_hooks",
    status: "warn",
    detail: `${toTrust.some((t) => t.state !== "disabled") ? CODEX_HOOKS_WAIT : "Codex does not run Workit's hooks"} — ${problems.join("; ")}`,
    fix,
  };
};

const AGENT_MARKER_VERSION = /^# Generated by Workit (\d+\.\d+\.\d+)\b/;
const agentMarkerVersion = (text: string): string | null =>
  AGENT_MARKER_VERSION.exec(text)?.[1] ?? null;
/** The agent as the launcher copies it: the marker names the plugin version (scripts/agents.ts). */
const stampCodexAgent = (content: string, version: string | null): string =>
  version && content.startsWith(CODEX_AGENT_MARKER) && !agentMarkerVersion(content)
    ? `${CODEX_AGENT_MARKER} ${version}${content.slice(CODEX_AGENT_MARKER.length)}`
    : content;

/**
 * codex-cli 0.160.1 plugins cannot register agents, so the Workit plugin's MCP
 * launcher copies its agents/*.toml into `$CODEX_HOME/agents/`, where Codex
 * reads custom agents at session start. Missing or outdated copies warn.
 */
const checkCodexAgents = (res: Resolved): DoctorCheck => {
  const installs = codexWorkitInstalls(res);
  if (installs.length === 0)
    return {
      id: "codex_agents",
      status: "pass",
      detail: "no Workit Codex plugin enabled — skipping",
    };
  const agentsDir = path.join(codexHomeOf(res), "agents");
  const problems: string[] = [];
  const fixes: string[] = [];
  const installed: string[] = [];
  for (const install of installs) {
    const source = install.root ? path.join(install.root, "agents") : null;
    const files =
      source && existsSync(source)
        ? readdirSync(source)
            .filter((f) => f.endsWith(".toml"))
            .toSorted()
        : [];
    if (files.length === 0) {
      problems.push(`${install.id} ${install.version ?? "?"} bundles no agents`);
      fixes.push(codexReinstall(install));
      continue;
    }
    const install_fix =
      install.marketplace === CODEX_LEGACY_MARKETPLACE
        ? codexReinstall(install)
        : `node ${JSON.stringify(path.join(install.root!, "dist", "launch-mcp.js"))} --install-agents, then start a new Codex session`;
    const pluginVersion = readJson(path.join(install.root!, "package.json"))?.version;
    const version =
      typeof pluginVersion === "string" ? (pluginVersion.match(SEMVER)?.[0] ?? null) : null;
    let stale = false;
    for (const file of files) {
      const dest = path.join(agentsDir, file);
      const want = stampCodexAgent(readFileSync(path.join(source!, file), "utf8"), version);
      let link = false;
      try {
        link = lstatSync(dest).isSymbolicLink();
      } catch {
        link = false;
      }
      if (link) {
        problems.push(`${dest} is a symlink (the plugin never writes through one)`);
        fixes.push(`replace the symlink ${dest} with a file or remove it, then run ${install_fix}`);
        continue;
      }
      let have: string | null = null;
      try {
        have = readFileSync(dest, "utf8");
      } catch {
        have = null;
      }
      const written = have === null ? null : agentMarkerVersion(have);
      // A newer plugin version wrote it: the launcher keeps it, so does the doctor.
      const newer = written !== null && version !== null && versionBehind(version, written);
      if (have === want || newer) {
        installed.push(file.replace(/\.toml$/, ""));
        continue;
      }
      if (have !== null && !have.startsWith(CODEX_AGENT_MARKER)) {
        problems.push(`${dest} is a user agent that shadows ${install.id}'s ${file}`);
        fixes.push(`rename or remove ${dest}, then run ${install_fix}`);
        continue;
      }
      problems.push(`${dest} ${have === null ? "missing" : "outdated"}`);
      stale = true;
    }
    if (stale) fixes.push(install_fix);
  }
  if (problems.length === 0)
    return {
      id: "codex_agents",
      status: "pass",
      detail: `Codex agents ${installed.join(", ")} installed in ${agentsDir}`,
    };
  return {
    id: "codex_agents",
    status: "warn",
    detail: problems.join("; "),
    fix: [...new Set(fixes)].join("; "),
  };
};

const assetPathsFor = (host: DoctorHost, dev: string): string[] => {
  const pkg = path.join(dev, "packages", `workit-${host}`);
  switch (host) {
    case "opencode": {
      // A source checkout has no generated assets/skills copy (git-ignored);
      // the plugin then reads the canonical core skills, so check those.
      const packaged = path.join(pkg, "assets", "skills");
      const root = existsSync(packaged)
        ? packaged
        : path.join(dev, "packages", "workit-core", "skills");
      return WORKIT_METHOD_SKILLS.map((skill) => path.join(root, skill, "SKILL.md"));
    }
    case "cli":
      return [path.join(pkg, "assets", "templates", "spec-template.md")];
  }
};

// The CLI doctor is comprehensive: it verifies every host package, while the
// host tools verify only their own package.
const hostsFor = (host: DoctorHost): DoctorHost[] =>
  host === "cli" ? ["opencode", "cli"] : [host];

const checkAssets = (res: Resolved): DoctorCheck => {
  const dev = res.dev;
  if (!dev)
    return {
      id: "assets",
      status: "info",
      detail:
        "installed package — the host plugins load their published assets, no checkout to compare",
    };
  const missing = hostsFor(res.host).flatMap((h) =>
    assetPathsFor(h, dev)
      .filter((p) => !existsSync(p))
      .map((p) => `${h}: ${p}`),
  );
  if (missing.length === 0)
    return {
      id: "assets",
      status: "pass",
      detail: `${res.host} assets present`,
    };
  return {
    id: "assets",
    status: "fail",
    detail: `missing assets: ${missing.join(", ")}`,
    fix: "Reinstall or rebuild the workit package (missing assets under packages/workit-<host>)",
  };
};

const launcherSlotsFor = (host: DoctorHost, dev: string): string[][] => {
  const pkg = path.join(dev, "packages", `workit-${host}`);
  switch (host) {
    case "opencode":
      return [[path.join(pkg, "src", "plugin.ts"), path.join(pkg, "dist", "plugin.js")]];
    case "cli":
      return [[path.join(pkg, "src", "index.tsx"), path.join(pkg, "dist", "index.js")]];
  }
};

const checkLauncher = (res: Resolved): DoctorCheck => {
  const dev = res.dev;
  if (!dev)
    return {
      id: "launcher",
      status: "info",
      detail: "installed package — launchers ship inside each host plugin, no checkout to check",
    };
  const missing = hostsFor(res.host).flatMap((h) =>
    launcherSlotsFor(h, dev)
      .filter((slot) => !slot.some((p) => existsSync(p)))
      .map((slot) => `${h}: ${slot.join(" or ")}`),
  );
  if (missing.length > 0)
    return {
      id: "launcher",
      status: "fail",
      detail: `missing launcher entry: ${missing.join("; ")}`,
      fix: "Rebuild the workit packages (bun run build)",
    };
  return {
    id: "launcher",
    status: "pass",
    detail: `${res.host} launcher entries present`,
  };
};

// A host config that registers the Workit plugin whose files are gone loads
// nothing, silently; one still under the old Codex marketplace name is a move
// that was interrupted (upgrade removes that plugin last). Read-only: the config and the directory, nothing run.
const checkPluginFiles = (res: Resolved): DoctorCheck => {
  const problems: string[] = [];
  const fixes: string[] = [];
  for (const install of codexWorkitInstalls(res)) {
    if (install.marketplace === CODEX_LEGACY_MARKETPLACE) {
      // The move removes the old marketplace first and its plugin last.
      const moving = !readTomlTables(install.configFile).has(
        ["marketplaces", CODEX_LEGACY_MARKETPLACE].join("\0"),
      );
      problems.push(
        moving
          ? `Codex still has ${install.id}: the move to workit@workit has not finished`
          : `Codex's ${install.id} is still under Workit's earlier marketplace name; the upgrade moves it to workit@workit`,
      );
      fixes.push(codexReinstall(install));
      continue;
    }
    if (install.root) continue;
    problems.push(
      `Codex enables ${install.id} in ${install.configFile}, but no plugin files are cached for it`,
    );
    fixes.push("workit install --hosts=codex");
  }
  if (problems.length === 0)
    return {
      id: "plugin_files",
      status: "pass",
      detail: "no registered Workit host plugin is missing its files",
    };
  return {
    id: "plugin_files",
    status: "warn",
    detail: problems.join("; "),
    fix: fixes.join("; "),
  };
};

const checkUtility = (res: Resolved): DoctorCheck => {
  const git = commandOnPath("git", res.env);
  if (!git) {
    return {
      id: "utility",
      status: "fail",
      detail: "git not found in PATH — installers, PRs and verification require it",
      fix: "Install git and ensure it is on PATH",
    };
  }
  // flock serves only sync-runtime.sh, the dev checkout's runtime sync; a
  // published install never runs it.
  if (res.dev && process.platform !== "win32" && !commandOnPath("flock", res.env)) {
    return {
      id: "utility",
      status: "warn",
      detail: "flock not found — the dev checkout's sync-runtime requires it for locking",
      fix:
        process.platform === "darwin"
          ? "brew install flock (Homebrew's util-linux is keg-only and leaves flock off PATH)"
          : "Install util-linux (flock)",
    };
  }
  return {
    id: "utility",
    status: "pass",
    detail: res.dev ? "git and flock on PATH" : "git on PATH",
  };
};

/** file:// pins into package-manager ephemeral caches (pnpm dlx, npx). */
const isFragileCachePin = (entry: string): boolean => {
  const n = entry.replaceAll("\\", "/").toLowerCase();
  if (!n.startsWith("file:")) return false;
  return isEphemeralCachePath(entry);
};

const staleEntry = (entry: string): "ok" | "stale" | "missing-file" | "fragile-cache" => {
  if (!entry) return "stale";
  if (entry.includes("git+file")) return "stale";
  if (isFragileCachePin(entry)) return "fragile-cache";
  if (entry.startsWith("file:")) {
    const target = entry.replace(/^file:\/\//, "").replace(/^file:/, "");
    return existsSync(target) ? "ok" : "missing-file";
  }
  // Registry package names (e.g. @workit-dev/opencode) are the
  // published pin shape — OpenCode resolves them; not labelled stale.
  return "ok";
};

const checkStalePin = (res: Resolved): DoctorCheck => {
  if (!existsSync(res.opencodeConfig)) {
    return {
      id: "stale_pin",
      status: "pass",
      detail: "no opencode config — not registered",
    };
  }
  const cfg = readJson(res.opencodeConfig);
  const entries = pluginEntries(cfg);
  if (entries.length === 0) {
    return {
      id: "stale_pin",
      status: "fail",
      detail: "no workit plugin registered in the opencode config",
      fix: 'Run `workit init` and select OpenCode — pin "@workit-dev/opencode"',
    };
  }
  const first = staleEntry(entries[0]);
  if (first === "stale") {
    return {
      id: "stale_pin",
      status: "fail",
      detail: `stale workit pin: ${entries[0]}`,
      fix: "Run `workit init` (or install-opencode-plugin.sh for a checkout) — replace git+file pins",
    };
  }
  if (first === "fragile-cache") {
    return {
      id: "stale_pin",
      status: "fail",
      detail: `workit pin points at a package-manager cache path: ${entries[0]}`,
      fix: 'Run `workit init` and select OpenCode — pin should be "@workit-dev/opencode"',
    };
  }
  if (first === "missing-file") {
    return {
      id: "stale_pin",
      status: "fail",
      detail: `workit pin points at a missing file: ${entries[0]}`,
      fix: "Run `workit init` (or restore the checkout and re-run install-opencode-plugin.sh)",
    };
  }
  if (pluginEntries({ plugins: cfg?.plugins }).length === 0) {
    return {
      id: "stale_pin",
      status: "warn",
      detail: `workit is registered under the deprecated "plugin" key; move it to "plugins" (${entries[0]})`,
      fix: "workit setup --hosts=opencode",
    };
  }
  return { id: "stale_pin", status: "pass", detail: "opencode pin resolves" };
};

// OpenCode stale-install detection (CA-04). OpenCode npm pins
// (`@workit-dev/opencode` / `@…@latest`) freeze the first resolved version
// under `~/.cache/opencode/packages/@workit-dev/opencode@latest` and do not
// re-resolve on later launches. Doctor compares that cache to the published
// package and tells the user how to refresh it. The registry probe is the sole
// network read in the doctor: an unreachable registry fails open as a
// `registry_unreachable` warning, never a false `stale_install`. Exact
// `@version` pins and `file://` checkout pins skip the comparison.
// Test seams (no spawns on the canonical path): WORKIT_DOCTOR_STALE_REGISTRY_VERSION
// short-circuits the probe with the resolved latest version; the optional
// WORKIT_DOCTOR_STALE_REGISTRY_CMD replaces the `npm view` binary (a
// nonexistent path deterministically exercises the fail-open path).
const isFloatingOpenCodeNpmPin = (entry: string): boolean => {
  const s = entry.trim();
  return s === OPENCODE_NPM_PIN || s === `${OPENCODE_NPM_PIN}@latest`;
};

/** One lookup per package and doctor run: several checks compare the same package. */
const registryLatests = new WeakMap<Resolved, Map<string, string | null>>();
const registryLatestVersion = (res: Resolved, pkgName: string): string | null => {
  const seen = registryLatests.get(res) ?? new Map<string, string | null>();
  registryLatests.set(res, seen);
  const known = seen.get(pkgName);
  if (known !== undefined) return known;
  const latest = lookUpLatest(res, pkgName);
  seen.set(pkgName, latest);
  return latest;
};

const lookUpLatest = (res: Resolved, pkgName: string): string | null => {
  const seam = res.env.WORKIT_DOCTOR_STALE_REGISTRY_VERSION;
  if (typeof seam === "string" && seam) {
    return /^\d+(?:\.\d+){1,2}$/.test(seam) ? seam : null;
  }
  const cmd =
    res.env.WORKIT_DOCTOR_STALE_REGISTRY_CMD ?? (commandOnPath("npm", res.env) ? "npm" : null);
  if (!cmd) return null;
  try {
    const r = spawnSync(...spawnable(cmd, ["view", pkgName, "version"], res.env), {
      encoding: "utf8",
      timeout: 20_000,
      env: res.env,
    });
    const v = (r.stdout ?? "").trim().split(/\s+/)[0];
    return r.status === 0 && /^\d+(?:\.\d+){1,2}$/.test(v) ? v : null;
  } catch {
    return null;
  }
};

/** The workit-opencode version OpenCode cached for itself and the cache entry
 *  to remove for a re-resolve (the `<name>@<spec>` directory). */
const installedOpenCodeCache = (res: Resolved): { version: string; dir: string } | null => {
  if (res.opencodePackageCacheDir !== null) {
    const pkg = readJson(
      path.join(
        res.opencodePackageCacheDir,
        "node_modules",
        "@workit-dev",
        "opencode",
        "package.json",
      ),
    );
    return typeof pkg?.version === "string" && pkg.version
      ? { version: pkg.version, dir: res.opencodePackageCacheDir }
      : null;
  }
  const found = openCodeInstalledPlugin(res.home, res.env);
  if (!found) return null;
  // opencode@latest/[<stamp>/]node_modules/@workit-dev/opencode
  let dir = path.dirname(path.dirname(path.dirname(found.root)));
  if (path.basename(dir) !== "opencode@latest") dir = path.dirname(dir);
  return { version: found.version, dir };
};

/**
 * How to refresh OpenCode's Workit plugin (#792 item 57). `workit upgrade`
 * waits for OpenCode to load its plugins in the home directory, then updates.
 * By hand the command only works where OpenCode sees the global `plugins`
 * entry, and a never-used directory answers the first call with "Plugin is
 * not configured" while it loads them in the background: so the home
 * directory, and one retry. Run again after an upgrade: a release can reach
 * the registry minutes after the CLI it ships with.
 */
const OPENCODE_UPDATE_FIX = `workit upgrade (run it again if one just ran: the newer version was published after it read the registry); by hand, from your home directory, \`opencode plugin update ${OPENCODE_NPM_PIN}\`, a second time if the first says "Plugin is not configured"`;

/** OpenCode freezes the first `@latest` resolve in its package cache — detect lag. */
const checkStaleInstall = (res: Resolved): DoctorCheck & { registryProbed?: boolean } => {
  if (!existsSync(res.opencodeConfig)) {
    return {
      id: "stale_install",
      status: "pass",
      detail: "no opencode config — package cache not inspected",
    };
  }
  const entries = pluginEntries(readJson(res.opencodeConfig));
  if (entries.length === 0) {
    return {
      id: "stale_install",
      status: "pass",
      detail: "no workit opencode pin — package cache not inspected",
    };
  }
  const pin = entries[0];
  if (pin.startsWith("file:") || pin.startsWith("git+file:")) {
    return {
      id: "stale_install",
      status: "pass",
      detail: "opencode checkout pin — package cache not used for npm resolution",
    };
  }
  if (!isFloatingOpenCodeNpmPin(pin)) {
    return {
      id: "stale_install",
      status: "pass",
      detail: `opencode pin ${pin} is an exact version — not compared to registry latest`,
    };
  }
  const cache = installedOpenCodeCache(res);
  const installed = cache?.version ?? null;
  if (cache === null || installed === null) {
    return {
      id: "stale_install",
      status: "pass",
      detail: "opencode @latest package cache empty — OpenCode will resolve on next launch",
    };
  }
  const expected = registryLatestVersion(res, OPENCODE_NPM_PIN);
  if (expected === null) {
    return {
      id: "registry_unreachable",
      status: "warn",
      registryProbed: true,
      detail:
        "registry_unreachable: cannot compare OpenCode @latest cache against published workit-opencode",
      fix: `Retry when npm is reachable; to update, ${OPENCODE_UPDATE_FIX}`,
    };
  }
  if (!semverAtLeast(installed, expected)) {
    return {
      id: "stale_install",
      status: "fail",
      registryProbed: true,
      detail: `stale_install: OpenCode @latest cache has workit-opencode ${installed} behind published ${expected}`,
      fix: `${OPENCODE_UPDATE_FIX}; OpenCode 2.x loads it live, no restart. Without that verb, remove ${cache.dir} and relaunch OpenCode`,
    };
  }
  return {
    id: "stale_install",
    status: "pass",
    registryProbed: true,
    detail: `OpenCode @latest cache workit-opencode ${installed} matches published ${expected}`,
  };
};

const checkDuplicateRegistration = (res: Resolved): DoctorCheck => {
  const problems: string[] = [];
  if (existsSync(res.opencodeConfig)) {
    const cfg = readJson(res.opencodeConfig);
    const entries = pluginEntries(cfg);
    if (entries.length > 1)
      problems.push(`opencode registers ${entries.length} workit plugin entries`);
  }
  if (problems.length === 0) {
    return {
      id: "duplicate_registration",
      status: "pass",
      detail: "no duplicate registrations",
    };
  }
  return {
    id: "duplicate_registration",
    status: "fail",
    detail: problems.join("; "),
    fix: "Re-run install-opencode-plugin.sh to deduplicate registrations",
  };
};

const checkMalformedConfig = (res: Resolved): DoctorCheck => {
  const files: string[] = [];
  for (const name of ["config.json", "youtrack.json", "vcs.json", "workspaces.json"]) {
    const p = path.join(res.configDir, name);
    if (existsSync(p)) files.push(p);
  }
  if (existsSync(res.opencodeConfig)) files.push(res.opencodeConfig);
  const bad = files.filter((p) => !parsesAsConfigObject(p));
  if (bad.length === 0)
    return {
      id: "malformed_config",
      status: "pass",
      detail: "config files parse",
    };
  return {
    id: "malformed_config",
    status: "fail",
    detail: `malformed config: ${bad.join(", ")}`,
    fix: `Repair the malformed config in ${bad[0]}`,
  };
};

/**
 * Top-level keys an older Workit wrote that nothing reads any more: doctor
 * names them obsolete with the removal, never "unknown".
 */
const OBSOLETE_CONFIG_KEYS: Partial<Record<ConfigSchemaFile, Record<string, string>>> = {
  "config.json": {
    timezone:
      'the setup wizard wrote it through Workit 2.1.2 and nothing reads it since 2.1.3; a work item\'s day comes from youtrack.json "timezone", else TZ',
  },
};

const configFiles = (res: Resolved): Array<[ConfigSchemaFile, string]> => [
  ["config.json", path.join(res.configDir, "config.json")],
  ["workspaces.json", path.join(res.configDir, "workspaces.json")],
  ["vcs.json", res.env.WORKIT_VCS_CONFIG ?? path.join(res.configDir, "vcs.json")],
  ["youtrack.json", res.env.WORKIT_YOUTRACK_CONFIG ?? path.join(res.configDir, "youtrack.json")],
];

/**
 * Each config file checked against its published JSON Schema (#614), naming
 * the file and the JSON path of every bad value. A warning, never a failure:
 * Workit itself reads these values leniently and falls back.
 */
const checkConfigSchema = (res: Resolved): DoctorCheck => {
  const problems: string[] = [];
  const obsolete: string[] = [];
  for (const [name, file] of configFiles(res)) {
    const parsed = existsSync(file) ? readJson(file) : null;
    if (!parsed) continue;
    if (
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).$schema === "string" &&
      String((parsed as Record<string, unknown>).$schema).includes(`${LEGACY_SCOPE}/`)
    ) {
      const current = `${CONFIG_SCHEMA_BASE_URL}${name}`;
      problems.push(`${file} $schema: still points to retired ${LEGACY_SCOPE} scope`);
      obsolete.push(`set "$schema" to "${current}" in ${file}`);
    }
    for (const issue of configSchemaIssues(name, parsed)) {
      if (issue.ignored) continue; // checkRemovedSettings names it.
      const why = OBSOLETE_CONFIG_KEYS[name]?.[issue.path];
      if (why && issue.message.startsWith("unknown key")) {
        problems.push(`${file} ${issue.path}: obsolete key (${why})`);
        obsolete.push(`delete "${issue.path}" from ${file}`);
      } else problems.push(`${file} ${issue.path}: ${issue.message}`);
    }
  }
  if (problems.length === 0)
    return {
      id: "config_schema",
      status: "pass",
      detail: "config files match their schemas",
    };
  const rest = problems.length > obsolete.length;
  return {
    id: "config_schema",
    status: "warn",
    detail: problems.join("; "),
    fix: [
      ...obsolete,
      ...(rest
        ? [
            `Fix the named values (an editor reading "$schema" underlines them); the schemas are under ${CONFIG_SCHEMA_BASE_URL}`,
          ]
        : []),
    ].join("; "),
  };
};

/** The effective branch preset, marked when the repository's branches chose it. */
const branchPresetLine = (res: Resolved, workspace: WorkspaceConfig | null): string[] => {
  try {
    const resolved = resolveWorkspacePolicy(
      readConfigFromDir(res.configDir),
      workspace,
      undefined,
      () => repoBranchPreset(res.cwd),
    );
    if (resolved.status === "invalid") return [];
    const { preset, detected } = resolved.branchPolicy;
    return [`preset: ${detected ? `detected (${preset})` : preset}`];
  } catch {
    return [];
  }
};

/**
 * Overlapping globs and which entry wins where both match (the most specific;
 * a tie is ambiguous and makes every command there fail), #444. An entry that
 * wins is by design: listed only inside a workspace, never in a failure.
 */
const checkWorkspaceMismatch = (res: Resolved): DoctorCheck => {
  const check = checkWorkspaceMatch(res);
  const result = readWorkspacesResult(res.configDir);
  if (result.status !== "valid") return check;
  const overlaps = workspaceOverlaps(result.entries);
  if (overlaps.length === 0) return check;
  const ties = overlaps.filter((overlap) => !overlap.winner);
  const lines = (check.status === "fail" || check.status === "info" ? ties : overlaps).map(
    (overlap) =>
      overlap.winner
        ? `overlap: ${overlap.inner} inside ${overlap.outer}, ${overlap.winner} wins at ${overlap.at}`
        : `overlap: ${overlap.inner} and ${overlap.outer} tie at ${overlap.at} (ambiguous)`,
  );
  return {
    ...check,
    detail: [check.detail, ...lines].join("; "),
    ...(ties.length && check.status === "pass"
      ? {
          status: "warn" as const,
          fix: `Make one glob more specific than the other in ${result.path} (workit workspace list shows the effective entry)`,
        }
      : {}),
  };
};

const checkWorkspaceMatch = (res: Resolved): DoctorCheck => {
  const result = readWorkspacesResult(res.configDir);
  const file = result.path;
  if (result.status === "missing" || (result.status === "valid" && result.entries.length === 0))
    return {
      id: "workspace_mismatch",
      status: "pass",
      detail: ["no workspaces configured", ...branchPresetLine(res, null)].join("; "),
    };
  if (result.status === "malformed" || result.status === "invalid")
    return {
      id: "workspace_mismatch",
      status: "fail",
      detail: result.error ?? `${file} has invalid workspace configuration`,
      fix: `Repair workspace configuration in ${file}`,
    };
  let match;
  try {
    match = resolveWorkspaceFrom(
      res.cwd,
      res.configDir,
      res.env.WORKIT_WORKSPACE_NAME?.trim() || undefined,
    );
  } catch (error) {
    return {
      id: "workspace_mismatch",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
      fix: `Choose a matching workspace with WORKIT_WORKSPACE_NAME or repair ${file}`,
    };
  }
  if (match) {
    const matched = `current directory matches workspace "${match.name}"`;
    // Release tracks: the configured lines and the one this checkout resolves
    // to. Reader issues or an undetermined track warn; a critical field fails.
    const tracks = releaseTracksReport(res.cwd);
    const lines = describeReleaseTracks(tracks);
    const detail = [matched, ...branchPresetLine(res, match), ...lines].join("; ");
    const modelIssues = roleModelIssues(res.cwd, res.configDir);
    if (tracks.error)
      return {
        id: "workspace_mismatch",
        status: "fail",
        detail,
        fix: `Repair releaseTracks in ${file} (or upgrade Workit for a critical field)`,
      };
    if (tracks.warnings.length)
      return {
        id: "workspace_mismatch",
        status: "warn",
        detail,
        fix: `Fix the reported releaseTracks fields in ${file}, or pass --track <name> where the track is not determined`,
      };
    if (modelIssues.length)
      return {
        id: "workspace_mismatch",
        status: "warn",
        detail: [detail, ...modelIssues].join("; "),
        fix: `Fix the reported models.roles entries in ${file} (roles: decider, implementer, verifier, reviewer, explore, babysit; hosts: claude_code, opencode, codex, default)`,
      };
    return { id: "workspace_mismatch", status: "pass", detail };
  }
  if (!gitDirs(res.cwd))
    return {
      id: "workspace_mismatch",
      status: "info",
      detail: `${res.cwd} is in no git repository and no configured workspace: nothing to match here`,
    };
  return {
    id: "workspace_mismatch",
    status: "fail",
    detail: `current directory ${res.cwd} does not match any configured workspace`,
    fix: `Add a workspace glob matching this directory to ${file}, or ask the user to run \`workit init\` in a terminal`,
  };
};

/** Release packages (#860): silent without any; reader issues or a missing changelog warn. */
const checkReleasePackages = (res: Resolved): DoctorCheck | null => {
  const found = releasePackagesDoctor(res.cwd, res.configDir);
  return found && { id: "release_packages", ...found };
};

/**
 * [Unreleased] entries a release tag already shipped (#889): a warning naming
 * `workit changelog roll`; silent without tags, in a shallow clone or without
 * a changelog.
 */
const checkChangelogReleased = (res: Resolved): DoctorCheck | null => {
  const found = shippedChangelogFinding(res.cwd);
  return found && { id: "changelog_released", ...found };
};

/**
 * Usage limits that keep a model out for more than a day (#655): a long reset,
 * or a limit that was lifted where nobody saw it. Silent without one.
 */
const checkModelLimits = (res: Resolved): DoctorCheck | null => {
  const dayAgo = Date.now() - 86_400_000;
  const long = exhaustedProviders(new Date(), res.hookStateDir).filter(
    (mark) => Date.parse(mark.since) < dayAgo,
  );
  if (!long.length) return null;
  const off = whenUsedUp(res.cwd, res.configDir) === "off";
  const detail = (off ? long.map(inOwnWords) : long)
    .map((mark) => `${mark.provider} since ${shortTime(mark.since)}, ${untilText(mark)}`)
    .join("; ");
  return {
    id: "model_limits",
    // One that only the person can end is a fact of the account, not a fault.
    status: long.every((mark) => mark.lasting) ? "pass" : "warn",
    detail: `no work goes to: ${detail}`,
    fix: `If a limit is over already: ${long.map((mark) => `workit models clear ${mark.provider}`).join(" ; ")}`,
  };
};

/** Nobody but the lead's own model builds and judges: said once, a fact and no fault. */
const checkHelperModels = (res: Resolved): DoctorCheck | null => {
  const here = [
    ...(existsSync(res.opencodeConfig) ? ["opencode"] : []),
    ...(codexWorkitInstalls(res).length ? ["codex"] : []),
  ];
  const hosts = sharedModelHosts(here, res.cwd, res.configDir);
  return hosts.length
    ? {
        id: "helper_models",
        status: "info",
        detail: `on ${hosts.join(" and ")} the implementer and its judge both run on the lead's model; models.roles gives one of them another (docs/guides/configuration.md)`,
      }
    : null;
};

/** The configured workspace this directory belongs to, or null (none, or unreadable config). */
const matchedWorkspace = (res: Resolved): WorkspaceConfig | null => {
  try {
    return resolveWorkspaceFrom(
      res.cwd,
      res.configDir,
      res.env.WORKIT_WORKSPACE_NAME?.trim() || undefined,
    );
  } catch {
    return null;
  }
};

const SESSION_HOOK_FIX = "workit doctor --fix";

/** The doctor's view of one inspected hook state (leftovers handled by the caller). */
const sessionHookFinding = (hook: SessionHookStatus): Omit<DoctorCheck, "id"> => {
  const slot = `${SESSION_HOOK_NAME} hook`;
  switch (hook.state) {
    case "not_git":
      return {
        status: "pass",
        detail: `not inside a git work tree — skipping the ${slot}`,
      };
    case "installed":
      return {
        status: "pass",
        detail: `${slot} ${hook.hookPath} adds the Workit-Session trailer to plain git commits`,
      };
    case "manual":
      // The line runs nothing until the helper exists.
      return hook.helperCurrent
        ? {
            status: "pass",
            detail: `${hook.manualTarget} adds the Workit-Session trailer to plain git commits (via ${hook.via})`,
          }
        : {
            status: "warn",
            detail: `${hook.manualTarget} runs the Workit helper (via ${hook.via}), but ${hook.helperPath} is missing or an older version`,
            fix: SESSION_HOOK_FIX,
          };
    case "missing":
      return {
        status: "warn",
        detail: `no ${slot} at ${hook.hookPath}: plain git commits from an agent session get no Workit-Session trailer`,
        fix: SESSION_HOOK_FIX,
      };
    case "outdated":
      return {
        status: "warn",
        detail: `the Workit ${slot} at ${hook.hookPath} or its helper ${hook.helperPath} is missing or an older version`,
        fix: SESSION_HOOK_FIX,
      };
    case "blocked":
      return {
        status: "warn",
        detail: `plain git commits get no Workit-Session trailer and --fix will not install the ${slot}: ${hook.reason}`,
        // The manual line runs the helper, which --fix writes even here.
        fix: hook.helperCurrent
          ? hook.manual
          : `${SESSION_HOOK_FIX} (writes ${hook.helperPath}), then ${hook.manual}`,
      };
  }
};

/**
 * Plain `git commit`s made by an agent that cannot run `workit git` (a Claude
 * Code worktree-isolated subagent) get the Workit-Session trailer from a
 * prepare-commit-msg hook. Checked in Workit workspaces only; advisory (warn).
 * With `trailers: false` (own or inherited) no hook is wanted: a Workit hook
 * or helper left from before warns, since the helper adds the trailer
 * whenever it cannot ask `workit git trailers` (it fails open).
 */
const checkSessionHook = (res: Resolved): DoctorCheck => {
  const workspace = matchedWorkspace(res);
  if (!workspace)
    return {
      id: "session_hook",
      status: "pass",
      detail: `not in a Workit workspace — skipping the ${SESSION_HOOK_NAME} session hook`,
    };
  const trailers = workspaceTrailers(res.cwd, res.configDir);
  if (!trailers.enabled) {
    const setting = `workspace ${trailers.from ?? workspace.name} sets trailers: false`;
    const left = inspectSessionHook(res.cwd, res.env);
    const files = [
      ...(workitHookIn(left) ? [left.hookPath!] : []),
      ...(helperIn(left) ? [left.helperPath!] : []),
    ];
    if (files.length)
      return {
        id: "session_hook",
        status: "warn",
        detail: `${setting}, but Workit's ${files.join(" and ")} ${files.length > 1 ? "are" : "is"} still installed: plain git commits still get a Workit-Session trailer whenever the helper cannot ask workit (it fails open)`,
        fix: SESSION_HOOK_FIX,
      };
    return {
      id: "session_hook",
      status: "pass",
      detail: `${setting} (authorship in the ledger only) — no ${SESSION_HOOK_NAME} session hook needed`,
    };
  }
  const hook = inspectSessionHook(res.cwd, res.env);
  const finding = sessionHookFinding(hook);
  if (!hook.leftover) return { id: "session_hook", ...finding };
  return {
    id: "session_hook",
    status: "warn",
    detail: `${finding.detail}; ${hook.leftover}`,
    fix: finding.fix ? `${finding.fix}; ${hook.leftover}` : hook.leftover,
  };
};

const UNSTAGED_STATE_TEXT: Record<BackupFileState, string> = {
  restored: "matches the working tree",
  hidden: "differs (working tree still at the staged content)",
  moved: "is missing (the commit was killed while it replaced the file)",
  gone: "has no copy left in the folder",
  changed: "differs (edited since)",
  unhashable: "could not hash the working-tree file (git hash-object failed)",
};

const ageText = (ms: number): string =>
  ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`;

/**
 * Unstaged changes a killed `workit git commit` left set aside under a git
 * dir (#907): each folder with its age and, per saved file, whether the
 * working tree still differs from it. Not in a git repository: no row.
 */
export const unstagedBackupsCheck = (cwd: string): DoctorCheck | null => {
  if (!askGit(cwd, ["rev-parse", "--git-dir"]).ok) return null;
  const backups = findUnstagedBackups(cwd);
  const left = backups.filter((backup) => !backup.live);
  if (!left.length)
    return {
      id: "unstaged_backups",
      status: "pass",
      detail: backups.length
        ? `${backups.length} commit(s) in progress hold unstaged changes aside`
        : "no unstaged changes set aside by a commit",
    };
  const describe = (backup: (typeof left)[number]) => {
    const files = backup.problem
      ? backup.problem
      : backup.files
          .map((entry) => `${entry.file} ${UNSTAGED_STATE_TEXT[entry.state]}`)
          .join(", ") || "no file to put back";
    return `${backup.dir} (${ageText(backup.ageMs)} old): ${files}`;
  };
  return {
    id: "unstaged_backups",
    status: "warn",
    detail: `a killed workit git commit left unstaged changes set aside: ${left.map(describe).join("; ")}`,
    fix: "workit gc --unstaged (dry run), then workit gc --unstaged --apply; a file edited since is never overwritten: copy it back from the folder by hand",
  };
};

const checkUnstagedBackups = (res: Resolved): DoctorCheck | null => unstagedBackupsCheck(res.cwd);

export type SessionHookFix =
  | (SessionHookInstall & { workspace: string })
  | (SessionHookRemoval & { workspace: string })
  | { action: "skipped"; detail: string; workspace: string | null };

/**
 * `workit doctor --fix`: install or refresh the prepare-commit-msg session
 * hook, only when the directory is in a configured Workit workspace that
 * keeps trailers; with `trailers: false`, remove Workit's own hook and
 * helper instead. Another tool's hook in that slot is never touched.
 */
export const fixSessionHook = (options: DoctorOptions = {}): SessionHookFix => {
  const res = resolve(options);
  const workspace = matchedWorkspace(res);
  if (!workspace)
    return {
      action: "skipped",
      detail: `${res.cwd} is not in a Workit workspace; no hook installed`,
      workspace: null,
    };
  if (!workspaceTrailers(res.cwd, res.configDir).enabled) {
    const removal = removeSessionHook(res.cwd, res.env);
    return {
      ...removal,
      detail: `trailers: false; no hook installed (${removal.detail})`,
      workspace: workspace.name,
    };
  }
  return { ...installSessionHook(res.cwd, res.env), workspace: workspace.name };
};

// ytrack's `auth status` is the only spawn that may reach the network; a
// missing ytrack is a PATH lookup, so the row stays fast without it.
const YTRACK_DOCTOR_TIMEOUT_MS = 15_000;

/**
 * The YouTrack hosts Workit is configured for, and a leftover legacy token
 * file (only its existence: Workit never reads it); null when neither exists.
 */
const youTrackUse = (res: Resolved): { hosts: string[]; legacyToken: string | null } | null => {
  const configFile = res.env.WORKIT_YOUTRACK_CONFIG ?? path.join(res.configDir, "youtrack.json");
  const config = readJson(configFile);
  const workspaces = readWorkspacesResult(res.configDir).entries.flatMap((entry) => {
    const raw = entry as Record<string, unknown>;
    const tracker = issueTrackerOf(raw.issues, raw.youtrack);
    return tracker?.provider === "youtrack" ? [tracker] : [];
  });
  const raw =
    typeof config?.tokenFile === "string" && config.tokenFile
      ? config.tokenFile
      : path.join(path.dirname(configFile), "youtrack.token");
  const tokenFile = path.isAbsolute(raw) ? raw : path.resolve(path.dirname(configFile), raw);
  const legacyToken = existsSync(tokenFile) ? tokenFile : null;
  if (!config && workspaces.length === 0 && !legacyToken) return null;
  const urls = [
    typeof config?.baseUrl === "string" ? config.baseUrl : null,
    ...workspaces.map((tracker) => tracker.baseUrl),
  ].filter((url): url is string => Boolean(url?.trim()));
  return { hosts: [...new Set(urls.map(ytrackHostName))], legacyToken };
};

/**
 * ytrack's login for each configured YouTrack host (#711): Workit reaches
 * YouTrack only through ytrack. No row without YouTrack or a legacy token.
 */
const checkYouTrack = (res: Resolved): DoctorCheck | null => {
  const use = youTrackUse(res);
  if (!use) return null;
  const legacy = use.legacyToken
    ? `; Workit no longer reads the legacy token file ${use.legacyToken}: delete it`
    : "";
  const logins = use.hosts.length ? use.hosts.map(ytrackLogin).join("; ") : ytrackLogin(null);
  if (!findYtrack(res.env)) {
    return {
      id: "youtrack",
      status: "warn",
      detail: `ytrack not on PATH: YouTrack calls are unavailable${legacy}`,
      fix: `${YTRACK_INSTALL}, then ${logins}`,
    };
  }
  const status = ytrackStatusOf(res);
  if (!status.installed) {
    return {
      id: "youtrack",
      status: "warn",
      detail: `ytrack is on PATH but did not run${legacy}`,
      fix: `Reinstall ytrack: ${YTRACK_INSTALL}`,
    };
  }
  const version = status.version ? `ytrack ${status.version}` : "ytrack";
  const rows = (use.hosts.length ? use.hosts : [null]).map((host) => ({
    host,
    ...ytrackHostAuth(status, host),
  }));
  const bad = rows.filter((row) => row.auth !== "ok");
  if (bad.length === 0) {
    const who = rows.map(
      (row) => `${row.host ?? "the active host"}${row.login ? ` as ${row.login}` : ""}`,
    );
    const detail = `${version} logged in to ${who.join(", ")}${legacy}`;
    return use.legacyToken
      ? {
          id: "youtrack",
          status: "warn",
          detail,
          fix: `Delete ${use.legacyToken}`,
        }
      : { id: "youtrack", status: "pass", detail };
  }
  const why = bad.map((row) => {
    const host = row.host ?? "the active host";
    if (row.auth === "logged_out") return `logged_out for ${host}`;
    if (row.auth === "rejected") return `${host} rejected the stored token`;
    return `could not read the login for ${host}${row.error ? ` (${row.error})` : ""}`;
  });
  return {
    id: "youtrack",
    status: "warn",
    detail: `${version}: ${why.join("; ")}${legacy}`,
    fix: bad.map((row) => ytrackLogin(row.host)).join("; "),
  };
};

/** `ytrack auth status`, read once per doctor run: it may reach the network. */
const STATUS = new WeakMap<Resolved, YtrackStatus>();
const ytrackStatusOf = (res: Resolved): YtrackStatus => {
  const known = STATUS.get(res);
  if (known) return known;
  const status = ytrackStatus(ytrackRunner(res.env, null, YTRACK_DOCTOR_TIMEOUT_MS));
  STATUS.set(res, status);
  return status;
};

/**
 * `youtrack.writes: auto` with no `youtrack.autoHosts` posts unasked to any
 * YouTrack a write reaches (core/doctor-youtrack.ts); the fix scopes it. No
 * row when no workspace sets auto.
 */
const checkYouTrackWrites = (res: Resolved): DoctorCheck | null => {
  const unscoped = unscopedAutoWrites(readWorkspacesResult(res.configDir).entries);
  if (!unscoped.length) return null;
  return {
    id: "youtrack_writes",
    status: "warn",
    detail: `youtrack.writes is auto with no youtrack.autoHosts in ${unscoped.map((item) => item.workspace).join(", ")}: a write there posts unasked to any YouTrack it reaches, the work instance included`,
    // Narrowing an unscoped auto is a lowering: the write keeps the seal valid.
    fix: unscoped.map((item) => item.fix).join("; "),
  };
};

/**
 * ytrack's folder-to-host map (`ytrack auth paths`): each workspace with a
 * YouTrack baseUrl should have its glob mapped to that host, so an agent's
 * own ytrack there reaches it, not ytrack's default host. Read-only; the fix
 * is the exact `ytrack auth paths` call (or `workit setup`, which plans it).
 * No row without such a workspace or without ytrack (the youtrack row covers it).
 */
const checkYtrackPaths = (res: Resolved): DoctorCheck | null => {
  const wants = pathWants(readWorkspacesResult(res.configDir).entries);
  if (!wants.length || !findYtrack(res.env)) return null;
  const status = ytrackStatusOf(res);
  const others = status.installed ? status.hosts.map((row) => row.host).filter(Boolean) : [];
  const review = reviewYtrackPaths(
    ytrackRunner(res.env, null, YTRACK_DOCTOR_TIMEOUT_MS),
    wants,
    others,
  );
  if (review.state === "missing") return null;
  if (review.state === "old") {
    const version = status.installed && status.version ? ` ${status.version}` : "";
    const hosts = [...new Set(wants.map((want) => want.host))];
    return {
      id: "ytrack_paths",
      status: "warn",
      detail: `ytrack${version} has no \`ytrack auth paths\`: an agent's own ytrack in ${wants.map((want) => want.glob).join(", ")} reaches ytrack's default host`,
      fix: [
        YTRACK_UPGRADE,
        ...hosts.map((host) =>
          ytrackAuthPathsCommand(host, {
            add: wants.filter((want) => want.host === host).map((want) => want.glob),
          }),
        ),
      ].join("; then "),
    };
  }
  if (review.state !== "ok")
    return {
      id: "ytrack_paths",
      status: "warn",
      detail: review.error,
      fix: "Run ytrack auth paths --help",
    };
  if (review.drift.length === 0)
    return {
      id: "ytrack_paths",
      status: "pass",
      detail: wants.map((want) => `${want.glob} -> ${want.host}`).join(", "),
    };
  return {
    id: "ytrack_paths",
    status: "warn",
    detail: review.drift.join("; "),
    fix: review.fixes.map((fix) => fix.command).join("; "),
  };
};

/**
 * The ytrack agent skill (youtrack-cli #16), which ytrack 0.6.0 and newer
 * installs and keeps current itself: `ytrack skill list --json`. Read-only;
 * each fix is a ytrack command, never a Workit one. No row without YouTrack
 * or without ytrack on PATH (the `youtrack` row covers that).
 */
const checkYtrackSkill = (res: Resolved): DoctorCheck | null => {
  if (!youTrackInUse(res.configDir, res.env) || !findYtrack(res.env)) return null;
  const list = listYtrackSkill(ytrackRunner(res.env, null, YTRACK_DOCTOR_TIMEOUT_MS));
  if (list.state === "missing") return null;
  if (list.state === "unsupported")
    return {
      id: "ytrack_skill",
      status: "warn",
      detail: `ytrack${list.version ? ` ${list.version}` : ""} has no \`ytrack skill list\`: ytrack ${YTRACK_SKILL_LIST_SINCE} or newer installs and keeps its agent skill current`,
      fix: `${YTRACK_UPGRADE} (to ${YTRACK_SKILL_LIST_SINCE} or newer)`,
    };
  const held = list.copies.filter((copy) => copy.state !== "missing");
  if (held.length === 0)
    return {
      id: "ytrack_skill",
      status: "warn",
      detail: "no copy of the ytrack agent skill: agents do not learn ytrack's commands",
      fix: "ytrack skill install",
    };
  // A copy Workit's upgrade retired stays listed as missing until `ytrack skill
  // sync`: harmless while a current copy sits in a home skills dir agents read.
  const homeDirs = new Set([".agents", ".claude"].map((dir) => path.join(res.home, dir, "skills")));
  const homeCurrent = list.copies.some(
    (copy) => copy.state === "current" && homeDirs.has(copy.dir),
  );
  const retired = homeCurrent
    ? list.copies.filter((copy) => copy.state === "missing" && copy.managed)
    : [];
  const retiredSet = new Set(retired);
  const synced = list.copies.filter(
    (copy) =>
      !retiredSet.has(copy) &&
      (copy.state === "missing" || (copy.state === "stale" && copy.managed)),
  );
  // A copy in a repository changes only by hand, in that directory.
  const manual = list.copies.filter((copy) => copy.state === "stale" && !copy.managed);
  const note = retired.length
    ? `; ytrack still lists ${retired.length} removed ${retired.length === 1 ? "copy" : "copies"} (\`ytrack skill sync\` forgets them)`
    : "";
  if (synced.length === 0 && manual.length === 0)
    return {
      id: "ytrack_skill",
      status: "pass",
      detail: `ytrack skill ${held[0].version} in ${held.map((copy) => copy.dir).join(", ")}${note}`,
    };
  return {
    id: "ytrack_skill",
    status: "warn",
    detail: [...synced, ...manual]
      .map((copy) =>
        copy.state === "missing"
          ? `${copy.path} is gone`
          : `${copy.path} holds skill ${copy.version || "without a version"}`,
      )
      .join("; "),
    fix: [
      ...(synced.length ? ["ytrack skill sync"] : []),
      ...manual.map((copy) => ytrackSkillCommand(copy.dir)),
    ].join("; "),
  };
};

// Provider CLI and SSH identities are public usernames; Workit never reads a VCS token file.
export type IdentitySurface = { surface: string; login: string | null };

export type IdentityProbes = {
  origin: (cwd: string) => string | null;
  ghLogin: (env: NodeJS.ProcessEnv, cwd?: string) => string | null;
  glabLogin?: (env: NodeJS.ProcessEnv, cwd?: string) => string | null;
  sshLogin: (host: string) => string | null;
  sourceCheckout?: (cwd: string) => string | null;
};

export const githubHostFromRemote = (remote: string): string | null => {
  const rest = (remote || "").trim();
  if (!rest) return null;
  const scp = /^[^@/]+@([^:]+):/.exec(rest);
  if (scp) return scp[1].toLowerCase();
  try {
    const url = new URL(rest.includes("://") ? rest : `https://${rest}`);
    return url.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
};

const identityProvider = (
  host: string,
  config: Record<string, any> | null,
  workspaceProvider?: unknown,
): "github" | "gitlab" | null =>
  workspaceProvider === "github" || workspaceProvider === "gitlab"
    ? workspaceProvider
    : host === "github.com"
      ? "github"
      : host === "gitlab.com"
        ? "gitlab"
        : config?.provider === "github" || config?.provider === "gitlab"
          ? config.provider
          : config?.github
            ? "github"
            : config?.gitlab
              ? "gitlab"
              : null;

const providerIdentityFinding = (
  provider: "github" | "gitlab",
  surfaces: IdentitySurface[],
): DoctorCheck => {
  const id: "github_identity" | "gitlab_identity" = `${provider}_identity`;
  const label = provider === "github" ? "GitHub" : "GitLab";
  const resolved = surfaces.filter(
    (entry): entry is { surface: string; login: string } => typeof entry.login === "string",
  );
  const distinct = [...new Set(resolved.map((entry) => entry.login.toLowerCase()))];
  if (distinct.length < 2) {
    return {
      id,
      status: "pass",
      detail:
        resolved.length === 0
          ? `no ${label} identities configured`
          : `single ${label} identity across configured surfaces`,
    };
  }
  return {
    id,
    status: "warn",
    detail: `${label} identities disagree across configured surfaces: ${resolved
      .map((entry) => `${entry.surface} reports "${entry.login}"`)
      .join("; ")}. Operations may land under the wrong account.`,
    fix:
      provider === "github"
        ? "Align the effective gh account and SSH identity via gh auth switch/login and your Git configuration"
        : "Align the effective glab account and SSH identity via glab auth login and your Git configuration",
  };
};

export const githubIdentityFinding = (surfaces: IdentitySurface[]): DoctorCheck =>
  providerIdentityFinding("github", surfaces);

export const gitlabIdentityFinding = (surfaces: IdentitySurface[]): DoctorCheck =>
  providerIdentityFinding("gitlab", surfaces);

const workspaceProviderForIdentity = (
  cwd: string,
  configDir: string,
  env: NodeJS.ProcessEnv,
): { provider?: unknown; error?: string } => {
  try {
    return {
      provider: resolveWorkspaceFrom(cwd, configDir, env.WORKIT_WORKSPACE_NAME?.trim() || undefined)
        ?.vcs?.provider,
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};

const defaultIdentityProbes = (env: NodeJS.ProcessEnv): IdentityProbes => ({
  origin: (cwd) => {
    const out = askGit(cwd, ["remote", "get-url", "origin"], { env });
    return out.ok ? out.stdout.trim() || null : null;
  },
  ghLogin: (e, cwd) => {
    try {
      const out = spawnSync("gh", ["api", "user", "--jq", ".login"], {
        ...(cwd ? { cwd } : {}),
        encoding: "utf8",
        env: e,
        timeout: 5_000,
      });
      const login = (out.stdout ?? "").trim();
      return out.status === 0 && login ? login : null;
    } catch {
      return null;
    }
  },
  glabLogin: (e, cwd) => {
    try {
      const out = spawnSync("glab", ["api", "user", "--jq", ".username"], {
        ...(cwd ? { cwd } : {}),
        encoding: "utf8",
        env: e,
        timeout: 5_000,
      });
      const login = (out.stdout ?? "").trim();
      return out.status === 0 && login ? login : null;
    } catch {
      return null;
    }
  },
  sshLogin: (host) => {
    try {
      const out = spawnSync(
        "ssh",
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-T", `git@${host}`],
        {
          encoding: "utf8",
          env,
          timeout: 8_000,
        },
      );
      const text = `${out.stdout ?? ""}${out.stderr ?? ""}`;
      const match = /^(?:Hi |Welcome to GitLab, @)([^!]+)!/m.exec(text);
      return match ? match[1].trim() || null : null;
    } catch {
      return null;
    }
  },
  sourceCheckout: sourceCheckoutOf,
});

const worktreeDivergenceFinding = (
  provider: "github" | "gitlab",
  source: string,
  worktreeLogin: string | null,
  sourceLogin: string | null,
): DoctorCheck => {
  const id: "github_identity" | "gitlab_identity" = `${provider}_identity`;
  const bin = provider === "github" ? "gh" : "glab";
  const label = provider === "github" ? "GitHub" : "GitLab";
  const wtDesc = worktreeLogin ? `"${worktreeLogin}"` : "not authenticated";
  const srcDesc = sourceLogin ? `"${sourceLogin}"` : "not authenticated";
  return {
    id,
    status: "warn",
    detail: `${label} identity in this worktree (${bin} CLI reports ${wtDesc}) differs from its source checkout ${source} (${bin} CLI reports ${srcDesc}). Folder-routed ${bin} credentials will pick the wrong account in managed worktrees.`,
    fix: `Set vcs.account in workspaces.json, or update your folder-based ${bin} wrapper to resolve the source checkout via \`git rev-parse --path-format=absolute --git-common-dir\` (parent directory)`,
  };
};

export const checkGithubIdentity = (
  res: Pick<Resolved, "cwd" | "configDir" | "env">,
  probes: IdentityProbes = defaultIdentityProbes(res.env),
): DoctorCheck => {
  const remoteHost = githubHostFromRemote(probes.origin(res.cwd) ?? "");
  if (!remoteHost)
    return {
      id: "github_identity",
      status: "pass",
      detail: "no GitHub remote configured",
    };
  const vcsJson = readJson(res.env.WORKIT_VCS_CONFIG ?? path.join(res.configDir, "vcs.json"));
  const workspace = workspaceProviderForIdentity(res.cwd, res.configDir, res.env);
  if (workspace.error)
    return {
      id: "github_identity",
      status: "fail",
      detail: workspace.error,
      fix: "Repair workspace configuration or choose a matching workspace",
    };
  const provider = identityProvider(remoteHost, vcsJson, workspace.provider);
  if (provider !== "github")
    return {
      id: "github_identity",
      status: "pass",
      detail: "no GitHub remote configured",
    };
  const cliHost = String(vcsJson?.github?.host ?? "github.com").toLowerCase();
  const ghEnv = { ...res.env, GH_HOST: cliHost };
  const cliLogin = probes.ghLogin(ghEnv, res.cwd);
  const source = (probes.sourceCheckout ?? sourceCheckoutOf)(res.cwd);
  if (source) {
    const sourceLogin = probes.ghLogin(ghEnv, source);
    if (!cliLogin && !sourceLogin)
      return {
        id: "github_identity",
        status: "fail",
        detail: "gh CLI is not authenticated",
        fix: "Run gh auth login",
      };
    if (!cliLogin || !sourceLogin || cliLogin.toLowerCase() !== sourceLogin.toLowerCase())
      return worktreeDivergenceFinding("github", source, cliLogin, sourceLogin);
  }
  if (!cliLogin)
    return {
      id: "github_identity",
      status: "fail",
      detail: "gh CLI is not authenticated",
      fix: "Run gh auth login",
    };
  const surfaces: IdentitySurface[] = [{ surface: "gh CLI", login: cliLogin }];
  surfaces.push({ surface: "SSH", login: probes.sshLogin(remoteHost) });
  return githubIdentityFinding(surfaces);
};

export const checkGitLabIdentity = (
  res: Pick<Resolved, "cwd" | "configDir" | "env">,
  probes: IdentityProbes = defaultIdentityProbes(res.env),
): DoctorCheck => {
  const remoteHost = githubHostFromRemote(probes.origin(res.cwd) ?? "");
  if (!remoteHost)
    return {
      id: "gitlab_identity",
      status: "pass",
      detail: "no GitLab remote configured",
    };
  const vcsJson = readJson(res.env.WORKIT_VCS_CONFIG ?? path.join(res.configDir, "vcs.json"));
  const workspace = workspaceProviderForIdentity(res.cwd, res.configDir, res.env);
  if (workspace.error)
    return {
      id: "gitlab_identity",
      status: "fail",
      detail: workspace.error,
      fix: "Repair workspace configuration or choose a matching workspace",
    };
  const provider = identityProvider(remoteHost, vcsJson, workspace.provider);
  if (provider !== "gitlab")
    return {
      id: "gitlab_identity",
      status: "pass",
      detail: "no GitLab remote configured",
    };
  const cliHost = String(vcsJson?.gitlab?.host ?? "gitlab.com").toLowerCase();
  const glabEnv = { ...res.env, GITLAB_HOST: cliHost };
  const cliLogin = probes.glabLogin?.(glabEnv, res.cwd) ?? null;
  const source = (probes.sourceCheckout ?? sourceCheckoutOf)(res.cwd);
  if (source) {
    const sourceLogin = probes.glabLogin?.(glabEnv, source) ?? null;
    if (!cliLogin && !sourceLogin)
      return {
        id: "gitlab_identity",
        status: "fail",
        detail: "glab CLI is not authenticated",
        fix: "Run glab auth login",
      };
    if (!cliLogin || !sourceLogin || cliLogin.toLowerCase() !== sourceLogin.toLowerCase())
      return worktreeDivergenceFinding("gitlab", source, cliLogin, sourceLogin);
  }
  if (!cliLogin)
    return {
      id: "gitlab_identity",
      status: "fail",
      detail: "glab CLI is not authenticated",
      fix: "Run glab auth login",
    };
  return gitlabIdentityFinding([
    { surface: "glab CLI", login: cliLogin },
    { surface: "SSH", login: probes.sshLogin(remoteHost) },
  ]);
};

const checkLogWritable = (res: Resolved): DoctorCheck => {
  const logsDir = path.join(res.stateDir, "logs");
  // Fixed-name probe: even a killed process leaves at most one bounded file that
  // the next run overwrites; the finally removes it on any thrown path.
  const probe = path.join(logsDir, "doctor-probe.tmp");
  try {
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    writeFileSync(probe, '{"probe":true}\n', { mode: 0o600 });
    return {
      id: "log_writable",
      status: "pass",
      detail: "log directory writable",
    };
  } catch (err) {
    return {
      id: "log_writable",
      status: "fail",
      detail: `log directory not writable: ${err instanceof Error ? err.message : String(err)}`,
      fix: `Fix permissions on ${logsDir} or set WORKIT_STATE_DIR to a writable directory`,
    };
  } finally {
    try {
      unlinkSync(probe);
    } catch {
      /* already gone */
    }
  }
};

// The checkout's `.workit/metadata.lock`. Writes reclaim a stale lock by
// themselves, so a stale lock is a warning with an explicit cleanup command.
const BLOCKING_LOCK_WARN_MS = 30_000;
const checkWorkspaceLock = (res: Resolved): DoctorCheck => {
  const lock = inspectMetadataLock(res.workspaceRoot);
  const fix = "workit doctor --fix-lock";
  if (lock.guard === "abandoned")
    return {
      id: "workspace_lock",
      status: "warn",
      detail: `abandoned lock reclaim guard at ${lock.path}.reclaim`,
      fix,
    };
  if (lock.state === "absent")
    return {
      id: "workspace_lock",
      status: "pass",
      detail: "no metadata lock held",
    };
  if (lock.state === "stale")
    return {
      id: "workspace_lock",
      status: "warn",
      detail: `stale metadata lock at ${lock.path}: ${lock.reason}`,
      fix,
    };
  // An unverifiable owner (other host, pid namespace, or an older Workit's
  // lock) that has blocked writes this long needs an explicit decision.
  if (lock.state === "unknown" && (lock.ageMs ?? 0) > BLOCKING_LOCK_WARN_MS)
    return {
      id: "workspace_lock",
      status: "warn",
      detail: `metadata lock at ${lock.path} has blocked writes for ${Math.round((lock.ageMs ?? 0) / 1000)}s and its owner cannot be verified: ${lock.reason}`,
      fix: "workit doctor --fix-lock --force --yes",
    };
  return {
    id: "workspace_lock",
    status: "pass",
    detail: `metadata lock ${lock.reason} (writes retry, then report busy)`,
  };
};

// Heavy checks run in a systemd scope with MemoryMax and CPUQuota (Linux). A
// throwaway scope is started and its cgroup read back, so the row reports
// what the kernel applies, not what the unit file claims.
const SCOPE_DELEGATE_FIX =
  'Delegate the controllers to your user manager: `sudo systemctl edit user@.service`, add `[Service]` and `Delegate=cpu memory pids`, then log in again (or set "resources": {"scope": false} in workspaces.json to run heavy checks unlimited)';
const checkHeavyScope = (res: Resolved): DoctorCheck => {
  const probe = res.scopeProbe(res.env);
  const delegate = probe.delegate ? `; user manager ${probe.delegate}` : "";
  if (probe.effective)
    return {
      id: "heavy_scope",
      status: "pass",
      detail: `heavy-check scopes apply their limits (probe scope read memory.max=${probe.memoryMax}, cpu.max=${probe.cpuMax}${delegate})`,
    };
  if (!probe.supported)
    return {
      id: "heavy_scope",
      status: "info",
      detail: `heavy checks run under the lease without a memory/CPU scope: ${probe.reason}${delegate}`,
    };
  return {
    id: "heavy_scope",
    status: "warn",
    detail: `heavy-check scopes do not apply their limits: ${probe.reason}${delegate}`,
    fix: SCOPE_DELEGATE_FIX,
  };
};

// The pressure gate (#326): which source it reads (PSI, load or CPU sampling),
// or that it is open because none is readable. Over its critical line heavy
// checks wait; that is a passing state of the machine, so the row stays info.
const checkPressureGate = (res: Resolved): DoctorCheck => {
  const reading = res.pressureProbe();
  return {
    id: "pressure_gate",
    status: reading.source === "psi" && !reading.critical ? "pass" : "info",
    detail: `pressure gate reads ${describeSource(reading)}${reading.critical ? "; over its critical line now, so heavy checks wait (`workit lock status` shows who holds the budget)" : ""}`,
  };
};

// A hook past its own deadline answers a minimal result instead of being
// killed by the host (#309); each one is a line in the state dir's
// hook-skips.jsonl (core hooks/deadline.ts writes it; read here directly so
// doctor needs no hook module).
const DAY_MS = 24 * 60 * 60 * 1000;
const HOOK_SKIPS_FILE = "hook-skips.jsonl";

/** Skips and late answers recorded since `since` (epoch ms); torn lines are ignored. */
/** `skip`: answered the minimal result; `judged`: a tool call judged after a late start; `late`: answered in full past the deadline. */
export const countHookSkips = (
  stateDir: string,
  since: number,
): { skip: number; deny: number; judged: number; late: number } => {
  const counts = { skip: 0, deny: 0, judged: 0, late: 0 };
  let text = "";
  try {
    text = readFileSync(path.join(stateDir, HOOK_SKIPS_FILE), "utf8");
  } catch {
    return counts;
  }
  for (const line of text.split("\n")) {
    try {
      const row = JSON.parse(line) as { at?: unknown; outcome?: unknown; stage?: unknown };
      if (!(Date.parse(String(row.at)) >= since)) continue;
      if (row.outcome === "skip") counts.skip += 1;
      else if (row.outcome === "deny") counts.deny += 1;
      else if (row.outcome === "late" && row.stage === "dispatch") counts.judged += 1;
      else if (row.outcome === "late") counts.late += 1;
    } catch {
      // A blank or torn line (a concurrent append) is not a skip.
    }
  }
  return counts;
};

const checkHookDeadline = (res: Resolved): DoctorCheck => {
  const file = path.join(res.hookStateDir, HOOK_SKIPS_FILE);
  const { skip, deny, judged, late } = countHookSkips(res.hookStateDir, Date.now() - DAY_MS);
  const unused = res.env.WORKIT_HOOK_DEADLINE_MS
    ? "; WORKIT_HOOK_DEADLINE_MS is set but no longer used"
    : "";
  const lateText = [
    judged > 0 ? `; ${judged} tool call${judged === 1 ? "" : "s"} judged after a late start` : "",
    late > 0 ? `; ${late} answered past it in full` : "",
    unused,
  ].join("");
  const counted =
    deny > 0
      ? `${deny} denied unjudged, ${skip} skipped`
      : `${skip} hook${skip === 1 ? "" : "s"} skipped`;
  if (skip + deny > 0)
    return {
      id: "hook_deadline",
      status: "warn",
      detail: `${counted} past the hook deadline in the last day (host under load: Workit context, gates and nudges were not applied)${lateText} (${file})`,
      fix: "Lower the machine load: run heavy commands through `workit check` (the lease serializes them) and fewer parallel agents. A call denied unjudged (a raw merge, push, forge API write or ytrack call, a write naming a Workit registry, a confined subagent's write) is retried once, else run the workit verb (`workit pr merge`)",
    };
  if (judged + late > 0 || unused)
    return {
      id: "hook_deadline",
      status: "info",
      detail: `no hook skipped in the last day${lateText} (${file})`,
    };
  return {
    id: "hook_deadline",
    status: "pass",
    detail: "no hook passed its deadline in the last day",
  };
};

// A grant that reaches further than the endpoint (merge granted, endpoint pr)
// stops silently at the PR; say so.
const checkGrantEndpoint = (res: Resolved): DoctorCheck => {
  let line: string | null = null;
  try {
    line = entryMismatch(resolveWorkspaceFrom(res.cwd, res.configDir));
  } catch {}
  return line
    ? {
        id: "grant_endpoint",
        status: "warn",
        detail: line.split("; ")[0],
        fix: line.split("; ")[1],
      }
    : {
        id: "grant_endpoint",
        status: "pass",
        detail: "grants and default endpoint agree",
      };
};

// Grants follow the folder; a workspace's `remotes` makes them follow the
// remote too (#549). Warn when this checkout's remote is another workspace's,
// or when its workspace claims none.
const checkGrantRemotes = (res: Resolved): DoctorCheck => {
  const { warnings, notes } = remoteFindings(res.cwd, res.configDir);
  if (warnings.length === 0 && notes.length === 0)
    return {
      id: "grant_remotes",
      status: "pass",
      detail: "remote URLs and workspaces agree",
    };
  // A stricter workspace's remote here is the risk (warn); a workspace with no
  // remotes is every entry's starting point, so it informs only.
  const lines = [...warnings, ...notes];
  // With the shell it names on Windows.
  const command = /(?:in (?:PowerShell|Git Bash): )?workit workspace set .+$/u;
  const fix = lines.map((line) => command.exec(line)?.[0]).find(Boolean);
  return {
    id: "grant_remotes",
    status: warnings.length ? "warn" : "info",
    detail: lines.map((line) => line.replace(/; to claim it.*$/u, "")).join("; "),
    ...(fix ? { fix: `in your own terminal, or from an agent (a window asks you): ${fix}` } : {}),
  };
};

// The seal of the account's workspaces.json (#819): missing or mismatched,
// authority above the last seal (or the D4 defaults) does not apply.
const checkGrantSeal = (): DoctorCheck => {
  const fix = "in your own terminal, or from an agent (a window asks you): workit workspace seal";
  const status = sealStatus();
  if (status.state === "no_account")
    return { id: "grant_seal", status: "info", detail: status.note };
  if (status.error)
    return {
      id: "grant_seal",
      status: "warn",
      detail: `workspaces.json cannot be sealed: ${status.error}`,
    };
  if (status.state === "valid")
    return {
      id: "grant_seal",
      status: "pass",
      detail: "ok: workspaces.json matches its seal",
    };
  if (status.state === "none" && status.entries.length === 0)
    return {
      id: "grant_seal",
      status: "pass",
      detail: "no workspace entries: nothing to seal",
    };
  return {
    id: "grant_seal",
    status: "warn",
    detail:
      status.state === "none"
        ? "missing: workspaces.json has never been sealed, so grants, endpoint, verification and youtrack.writes above the D4 defaults do not apply"
        : `mismatch: ${status.reason}, so each authority value is the stricter of the file and the last seal, and a changed forge identity blocks forge verbs`,
    fix,
  };
};

// The per-repo checks config lives in `.workit/checks.json`; a root
// `workit.checks.json` is still read but is a legacy location.
const checkChecksConfig = (res: Resolved): DoctorCheck => {
  const root = checkRoot(res.cwd);
  const current = existsSync(path.join(root, CHECKS_FILE));
  const legacy = existsSync(path.join(root, LEGACY_CHECKS_FILE));
  if (!legacy)
    return {
      id: "checks_config",
      status: "pass",
      detail: current
        ? `${CHECKS_FILE} is the checks config`
        : "no per-repo checks config at the root",
    };
  return {
    id: "checks_config",
    status: "warn",
    detail: current
      ? `${LEGACY_CHECKS_FILE} at the repo root is ignored: ${CHECKS_FILE} wins`
      : `${LEGACY_CHECKS_FILE} at the repo root is a legacy location, still read`,
    fix: current
      ? `delete ${LEGACY_CHECKS_FILE} once ${CHECKS_FILE} has what you need`
      : "workit doctor --fix (moves it to .workit/checks.json)",
  };
};

export type ChecksConfigFix = {
  action: "moved" | "skipped" | "none";
  detail: string;
};

/** `workit doctor --fix`: move a root `workit.checks.json` into `.workit/checks.json`. */
export const fixChecksConfig = (options: DoctorOptions = {}): ChecksConfigFix => {
  const root = checkRoot(resolve(options).cwd);
  const from = path.join(root, LEGACY_CHECKS_FILE);
  const to = path.join(root, CHECKS_FILE);
  if (!existsSync(from)) return { action: "none", detail: `no ${LEGACY_CHECKS_FILE} at ${root}` };
  if (existsSync(to))
    return {
      action: "skipped",
      detail: `${CHECKS_FILE} already exists; ${LEGACY_CHECKS_FILE} left in place`,
    };
  ensureWorkitDir(root);
  renameSync(from, to);
  return { action: "moved", detail: `${LEGACY_CHECKS_FILE} -> ${CHECKS_FILE}` };
};

// A repo's `.workit/` holds only committed team config. Notes an agent or user
// wrote there belong in `workit dir notes` (<git-common-dir>/workit/notes), so
// no repo tool scans them and no repo has to ignore a Workit file (#742).
/**
 * Top-level names in `.workit/` that are never notes: team config, git's own
 * `.gitignore`, and what the task store moves into its legacy backup itself
 * (a live legacy `metadata.lock` stays with its holder).
 */
const WORKIT_DIR_KEEP = new Set<string>([
  "checks.json",
  "risk-paths",
  ".gitignore",
  ...CHECKOUT_LEFTOVERS,
]);

/** The checkout top and its untracked `.workit/` notes (relative to `.workit/`); null outside git. */
const workitNotes = (cwd: string): { top: string; notes: string[] } | null => {
  const shown = askGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!shown.ok) return null;
  const top = shown.stdout.trim();
  if (!top) return null;
  try {
    // A symlinked `.workit` is not the checkout's own dir: leave it alone.
    if (!lstatSync(path.join(top, ".workit")).isDirectory()) return { top, notes: [] };
  } catch {
    return { top, notes: [] };
  }
  // Without --exclude-standard: ignored files are untracked too.
  const listed = askGit(top, ["ls-files", "--others", "-z", "--", ".workit/"]);
  if (!listed.ok) return null;
  const notes = listed.stdout
    .split("\0")
    .filter((file) => file.startsWith(".workit/") && !file.endsWith("/"))
    .map((file) => file.slice(".workit/".length))
    .filter((rel) => !WORKIT_DIR_KEEP.has(rel.split("/")[0]));
  return { top, notes };
};

const checkWorkitNotes = (res: Resolved): DoctorCheck => {
  const found = workitNotes(res.cwd);
  if (!found || found.notes.length === 0)
    return {
      id: "workit_notes",
      status: "pass",
      detail: found ? ".workit/ holds team config only" : "not a git checkout",
    };
  const count = found.notes.length;
  return {
    id: "workit_notes",
    status: "warn",
    detail: `${count} untracked file${count === 1 ? "" : "s"} in .workit/ besides team config (checks.json, risk-paths): ${found.notes.slice(0, 3).join(", ")}${count > 3 ? ", …" : ""}`,
    fix: "workit doctor --fix (moves them into `workit dir notes`, keeping their paths)",
  };
};

/** The settings in the config files that nothing reads any more, one part per file and reason. */
const oldSettings = (res: Resolved): string[] =>
  configFiles(res).flatMap(([name, file]) => {
    const old = new Map<string, string[]>();
    for (const { ignored, message, path: at } of configSchemaIssues(name, readJson(file) ?? {}))
      if (ignored) old.set(message, [...(old.get(message) ?? []), at]);
    return [...old].map(
      ([why, at]) => `${at.join(", ")} in ${file}: ${why.replace(/\.$/u, "")}; you can delete it`,
    );
  });

/** Files and settings of a removed feature: ignored, and named here; silent without any. */
const checkRemovedSettings = (res: Resolved): DoctorCheck | null => {
  const shown = askGit(res.cwd, ["rev-parse", "--show-toplevel"]);
  const left = Object.entries(REMOVED_FILES).filter(
    ([file]) => shown.ok && existsSync(path.join(shown.stdout.trim(), file)),
  );
  const settings = oldSettings(res);
  if (left.length + settings.length === 0) return null;
  return {
    id: "removed_settings",
    status: "info",
    detail: [
      ...left.map(
        ([file, name]) =>
          `${file} is ignored since ${REMOVED_NAMES[name].since} (workit ${name} is gone); you can delete it`,
      ),
      ...settings,
    ].join("; "),
  };
};

/** What the removed verb `requests` still keeps for the person; silent once nothing open is left. */
const checkRemovedRequests = (res: Resolved): DoctorCheck | null => {
  const { root, open } = openWords(res.stateDir);
  if (open === 0) return null;
  return {
    id: "removed_requests",
    status: "info",
    detail: `${open} open request${open === 1 ? "" : "s"} of yours, kept by the verb \`requests\` (gone since ${REMOVED_NAMES.requests.since}), ${open === 1 ? "is" : "are"} in ${root}: open the files that end in .open there with any editor, "words" is what you asked for, and the file "store" beside them names the repository. Workit never deletes them; delete the folder when you no longer need it`,
  };
};

// Outside every git repository Workit keeps a folder's store in the state dir
// (`<state>/folders/<slug>`); an older Workit wrote it into `<folder>/.workit`
// (#892). Any Workit call in that folder moves it once; until then this row
// names each one in the cwd or its parents.
/** True when `dir` or a parent holds `.git`: its `.workit/` is a repo's team config dir. */
const inRepo = (dir: string): boolean => {
  for (let at = dir; ; at = path.dirname(at)) {
    if (existsSync(path.join(at, ".git"))) return true;
    if (path.dirname(at) === at) return false;
  }
};

/** Each `<dir>/.workit` holding Workit state, for `cwd` and its parents outside a repo. */
const strayWorkitDirs = (cwd: string): Array<{ dir: string; to: string }> => {
  const found: Array<{ dir: string; to: string }> = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const workit = path.join(dir, ".workit");
    if (strayEntries(workit).length > 0 && !inRepo(dir))
      found.push({ dir: workit, to: folderStoreDir(dir) });
    if (path.dirname(dir) === dir) return found;
  }
};

const checkStrayWorkit = (res: Resolved): DoctorCheck => {
  const found = strayWorkitDirs(res.cwd);
  if (found.length === 0)
    return {
      id: "stray_workit",
      status: "pass",
      detail: "no Workit state in a .workit/ outside a repo here or above",
    };
  return {
    id: "stray_workit",
    status: "warn",
    detail: `Workit state outside a repo: ${found.map((row) => `${row.dir} (belongs in ${row.to})`).join("; ")}`,
    fix: `moves each once, never replacing what is there (what stays is named in its MOVED-TO-STATE.txt): ${personSteps(
      found.map((row) => workitWords(path.dirname(row.dir), "dir notes")),
    )}`,
  };
};

export type WorkitNotesFix = {
  action: "moved" | "none" | "failed";
  /** Each move, `.workit/<rel>` to its absolute place under the notes dir. */
  moves: Array<{ from: string; to: string }>;
  detail: string;
};

/** `<dir>/<stem>-<n><ext>` for the first n from 2 (n = 1 is the name as given). */
const numbered = (file: string, n: number): string => {
  if (n === 1) return file;
  const ext = path.extname(file);
  return `${file.slice(0, file.length - ext.length)}-${n}${ext}`;
};

/** Move `from` to `to` without ever replacing a file there; false when `to` exists. */
const moveNoClobber = (from: string, to: string): boolean => {
  const exists = (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST";
  if (lstatSync(from).isSymbolicLink()) {
    try {
      symlinkSync(readlinkSync(from), to);
    } catch (error) {
      if (exists(error)) return false;
      throw error;
    }
  } else {
    try {
      linkSync(from, to);
    } catch (error) {
      if (exists(error)) return false;
      // No hard link across devices or on this filesystem: an exclusive copy.
      try {
        copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
      } catch (copyError) {
        if (exists(copyError)) return false;
        throw copyError;
      }
    }
  }
  unlinkSync(from);
  return true;
};

/**
 * `workit doctor --fix`: move each untracked note out of the checkout's
 * `.workit/` into `workit dir notes`, keeping its relative path. A name taken
 * there gets a numbered one; tracked files, team config and anything outside
 * git are left alone; emptied dirs under `.workit/` go.
 */
export const fixWorkitNotes = (options: DoctorOptions = {}): WorkitNotesFix => {
  const cwd = resolve(options).cwd;
  const found = workitNotes(cwd);
  if (!found) return { action: "none", moves: [], detail: "not a git checkout" };
  if (found.notes.length === 0)
    return { action: "none", moves: [], detail: "no notes in .workit/" };
  const notesDir = repoDir("notes", cwd);
  if (notesDir instanceof Error) return { action: "failed", moves: [], detail: notesDir.message };
  const workit = path.join(found.top, ".workit");
  const moves: WorkitNotesFix["moves"] = [];
  const failures: string[] = [];
  for (const rel of found.notes) {
    const from = path.join(workit, rel);
    try {
      const wanted = path.join(notesDir, rel);
      mkdirSync(path.dirname(wanted), { recursive: true });
      let n = 1;
      while (!moveNoClobber(from, numbered(wanted, n))) n += 1;
      moves.push({ from: `.workit/${rel}`, to: numbered(wanted, n) });
      for (let dir = path.dirname(from); dir !== workit; dir = path.dirname(dir))
        if (readdirSync(dir).length === 0) rmdirSync(dir);
        else break;
    } catch (error) {
      failures.push(`.workit/${rel}: ${(error as Error).message}`);
    }
  }
  try {
    if (readdirSync(workit).length === 0) rmdirSync(workit);
  } catch {
    // Kept: it still holds team config.
  }
  return {
    action: failures.length ? "failed" : "moved",
    moves,
    detail: failures.length
      ? `moved ${moves.length}; could not move ${failures.join("; ")}`
      : `moved ${moves.length} into ${notesDir}`,
  };
};

const CLAUDE_PLUGIN_PACKAGE = "@workit-dev/claude-code";

const versionBehind = (version: string, latest: string): boolean =>
  version !== latest && semverAtLeast(latest, version);

/**
 * Claude Code installs the marketplace plugin as a snapshot of the published
 * package (auto-update is off by default), so an install can lag the release.
 * It warns only when a newer plugin version is actually published: a plugin
 * older than this CLI is normal when no plugin payload changed since (the
 * plugin is republished only when its own or its bundled sources change).
 * The plugin keeps working; the fix is one native update. A `--plugin-dir`
 * local pin is per-session, never recorded, and never checked here.
 */
const checkClaudePlugin = (res: Resolved): DoctorCheck & { registryProbed?: boolean } => {
  // Only installs Claude loads here: user scope, plus this project's.
  const installs = claudeWorkitInstalls(res.home, res.env, res.cwd);
  if (installs.length === 0)
    return {
      id: "claude_plugin",
      status: "pass",
      detail: "no Workit Claude Code plugin install recorded — skipping",
    };
  const fix = (install: ClaudeWorkitInstall) =>
    (install.projectPath ? personStepsIn.bind(null, install.projectPath) : personSteps)([
      `claude plugin marketplace update ${CLAUDE_MARKETPLACE_NAME}`,
      [
        "claude",
        "plugin",
        "update",
        install.id,
        ...(install.scope === "user" ? [] : ["--scope", install.scope]),
      ],
    ]);
  const latest = registryLatestVersion(res, CLAUDE_PLUGIN_PACKAGE);
  const problems: string[] = [];
  let repair: string | undefined;
  for (const install of installs) {
    const label = `${install.id} ${install.version ?? "(unknown version)"}${install.scope === "user" ? "" : ` (${install.scope} scope)`}`;
    // A 14.x old-scope plugin is not comparable with a 1.x release: legacy_scope reports it.
    if (isLegacyClaudePlugin(install.installPath)) {
      problems.push(`${label} is the old ${LEGACY_SCOPE} package (legacy_scope)`);
      repair ??= LEGACY_SCOPE_FIX;
      continue;
    }
    if (latest && install.version && versionBehind(install.version, latest)) {
      problems.push(`stale_install: ${label} is behind published ${latest}`);
      repair ??= fix(install);
    }
  }
  const registryProbed = latest !== null && !res.env.WORKIT_DOCTOR_STALE_REGISTRY_VERSION;
  if (problems.length === 0)
    return {
      id: "claude_plugin",
      status: "pass",
      detail: `Claude Code plugin ${installs.map((i) => `${i.id} ${i.version ?? "?"}`).join(", ")} is current`,
      registryProbed,
    };
  return {
    id: "claude_plugin",
    status: "warn",
    detail: problems.join("; "),
    fix: repair,
    registryProbed,
  };
};

/**
 * A running Claude Code process loads its plugins once, at process start;
 * `/resume` inside it keeps the old plugin and hooks, and so do its
 * subagents. It is stale when it started before the installed Workit plugin
 * version was installed. Never fails; Windows has no `ps`, so it is not checked.
 */
const checkClaudeSessionPlugin = (res: Resolved): DoctorCheck => {
  const id = "claude_session_plugin" as const;
  if (process.platform === "win32")
    return {
      id,
      status: "info",
      detail: "running Claude Code sessions are not checked on Windows",
    };
  const installs = claudeWorkitInstalls(res.home, res.env, res.cwd).filter(
    (install) => install.version,
  );
  if (installs.length === 0)
    return {
      id,
      status: "info",
      detail: "no Workit Claude Code plugin install recorded — skipping",
    };
  const registry = readJson(
    path.join(claudeConfigDir(res.home, res.env), "plugins", "installed_plugins.json"),
  );
  const recorded = (install: ClaudeWorkitInstall): number | null => {
    const entries: unknown = registry?.plugins?.[install.id];
    const entry = Array.isArray(entries)
      ? entries.find((e) => e?.installPath === install.installPath)
      : null;
    for (const stamp of [entry?.lastUpdated, entry?.installedAt]) {
      const ms = typeof stamp === "string" ? Date.parse(stamp) : NaN;
      if (Number.isFinite(ms)) return ms;
    }
    try {
      return statSync(install.installPath).mtimeMs;
    } catch {
      return null;
    }
  };
  // The newest install is the one a fresh start loads.
  const latest = installs
    .map((install) => ({ install, at: recorded(install) }))
    .filter((one): one is { install: ClaudeWorkitInstall; at: number } => one.at !== null)
    .toSorted((a, b) => b.at - a.at)[0];
  if (!latest)
    return {
      id,
      status: "info",
      detail: "no install time recorded for the Workit plugin — skipping",
    };
  const running = res.claudeProcesses();
  if (running === null)
    return {
      id,
      status: "info",
      detail: "could not list running claude processes (ps) — skipping",
    };
  const stale = running.filter((proc) => startedBefore(proc, latest.at));
  if (stale.length === 0)
    return {
      id,
      status: "info",
      detail: `${running.length} running claude process(es), none started before Workit ${latest.install.version} was installed`,
    };
  const sessionOf = (args: string) =>
    /(?:--resume|--session-id|-r)[ =]([0-9a-f]{8}-[0-9a-f-]{27})/i.exec(args)?.[1] ?? null;
  const rows = stale.map((proc) => {
    const session = sessionOf(proc.args);
    return `pid ${proc.pid} started ${new Date(proc.startedMs).toISOString()}${session ? ` (session ${session})` : ""}`;
  });
  const first = stale.map((proc) => sessionOf(proc.args)).find((one) => one);
  return {
    id,
    status: "warn",
    detail: `started before Workit ${latest.install.version} was installed: ${rows.join("; ")}; quit and start \`claude --resume ${first ?? "<session id>"}\` to load it (\`/resume\` keeps the old plugin)`,
  };
};

/**
 * A Codex session keeps the hooks and MCP servers its threads started with; one
 * that started before the installed Workit plugin version was written keeps the
 * old ones until it restarts. The app-server daemon is not counted: it checks
 * the installed version on each lookup, so its new threads load a new version.
 * The plugin cache directory's mtime is the install time. Never fails; Windows
 * has no `ps`, so it is not checked.
 */
const checkCodexSessionPlugin = (res: Resolved): DoctorCheck => {
  const id = "codex_session_plugin" as const;
  if (process.platform === "win32")
    return {
      id,
      status: "info",
      detail: "running Codex processes are not checked on Windows",
    };
  const installs = codexWorkitInstalls(res).filter((install) => install.root && install.version);
  const stamped = installs.flatMap((install) => {
    try {
      return [{ install, at: statSync(install.root!).mtimeMs }];
    } catch {
      return [];
    }
  });
  const latest = stamped.toSorted((a, b) => b.at - a.at)[0];
  if (!latest)
    return {
      id,
      status: "info",
      detail: "no Workit Codex plugin install recorded — skipping",
    };
  const running = res.codexProcesses();
  if (running === null)
    return {
      id,
      status: "info",
      detail: "could not list running codex processes (ps) — skipping",
    };
  const stale = running.filter(
    (proc) => !/\bapp-server\b/.test(proc.args) && startedBefore(proc, latest.at),
  );
  if (stale.length === 0)
    return {
      id,
      status: "info",
      detail: `${running.length} running codex process(es), none started before Workit ${latest.install.version} was installed`,
    };
  const rows = stale.map(
    (proc) =>
      `pid ${proc.pid} started ${new Date(proc.startedMs).toISOString()} (${proc.args.slice(0, 60)})`,
  );
  return {
    id,
    status: "warn",
    detail: `started before Workit ${latest.install.version} was installed: ${rows.join("; ")}; they keep the old plugin until restarted, new Codex sessions load it`,
  };
};

/**
 * host-session.ts ISSUED_SESSIONS_MARKER, kept as a literal so the doctor does
 * not pull the store layer into its import graph (the installer runs it from
 * a minimal copy of core); test/workit-cli/doctor-issued-sessions.test.ts
 * pins the two equal.
 */
export const HOOK_ISSUED_MARKER = "workit-issued-sessions/3";

/** Whether some built hook file under `<root>/dist` records SubagentStart ids. */
const hookRecordsIssued = (root: string): boolean | null => {
  let files: string[];
  try {
    files = readdirSync(path.join(root, "dist")).filter((f) => f.endsWith(".js"));
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  return files.some((file) => {
    try {
      // react-doctor-disable-next-line react-doctor/js-set-map-lookups -- String#includes: a substring search in the file text, which a Set cannot answer.
      return readFileSync(path.join(root, "dist", file), "utf8").includes(HOOK_ISSUED_MARKER);
    } catch {
      return false;
    }
  });
};

/**
 * The CLI and the host plugin update on their own schedules. A Claude Code or
 * Codex plugin hook older than this CLI records no SubagentStart session ids,
 * and `ledger verdict` then refuses every real verifier's `--session`. Checked
 * by content (the hook bundle carries ISSUED_SESSIONS_MARKER), not by version:
 * a plugin is republished only when its own sources change. OpenCode issues
 * no ids (host limits in docs/agents/hosts.md).
 */
const checkHookIssuedSessions = (res: Resolved): DoctorCheck => {
  const hooks = [
    ...claudeWorkitInstalls(res.home, res.env, res.cwd).map((install) => ({
      label: `Claude Code ${install.id} ${install.version ?? "?"}`,
      root: install.installPath,
      fix: personSteps([
        `claude plugin marketplace update ${CLAUDE_MARKETPLACE_NAME}`,
        ["claude", "plugin", "update", install.id],
      ]),
    })),
    ...codexWorkitInstalls(res).flatMap((install) =>
      install.root
        ? [
            {
              label: `Codex ${install.id} ${install.version ?? "?"}`,
              root: install.root,
              fix: codexReinstall(install),
            },
          ]
        : [],
    ),
  ];
  if (hooks.length === 0)
    return {
      id: "hook_issued_sessions",
      status: "pass",
      detail: "no Workit Claude Code or Codex plugin hook installed — skipping",
    };
  const stale = hooks.filter((hook) => hookRecordsIssued(hook.root) === false);
  if (stale.length === 0)
    return {
      id: "hook_issued_sessions",
      status: "pass",
      detail: `plugin hooks record SubagentStart session ids (${hooks.map((h) => h.label).join(", ")})`,
    };
  return {
    id: "hook_issued_sessions",
    status: "warn",
    detail: `${stale.map((h) => h.label).join(", ")}: the plugin hook is older than this CLI and records no SubagentStart session ids, so \`workit ledger verdict --session <lead>:<agent id>\` is refused`,
    fix: `${[...new Set(stale.map((h) => h.fix))].join("; ")}; then relaunch the verifier`,
  };
};

const CLI_PACKAGE = "@workit-dev/cli";
const SEMVER = /\d+\.\d+\.\d+/;

// One probe per binary identity per process: a long-lived caller re-running
// the doctor does not respawn an unchanged binary, and a replaced one re-probes.
const WORKIT_PROBE_TIMEOUT_MS = 10_000;
type WorkitProbe = { version: string | null; timedOut: boolean };
const workitVersions = new Map<string, WorkitProbe>();
const workitVersionAt = (bin: string, env: NodeJS.ProcessEnv): WorkitProbe => {
  let key: string;
  try {
    const st = statSync(bin);
    key = `${bin}:${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return { version: null, timedOut: false };
  }
  const cached = workitVersions.get(key);
  if (cached) return cached;
  // win32 refuses to spawn a .cmd/.bat without a shell (CVE-2024-27980).
  const viaShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(bin);
  const r = viaShell
    ? spawnSync(`"${bin}" --version`, {
        encoding: "utf8",
        env,
        timeout: WORKIT_PROBE_TIMEOUT_MS,
        shell: true,
      })
    : spawnSync(bin, ["--version"], {
        encoding: "utf8",
        env,
        timeout: WORKIT_PROBE_TIMEOUT_MS,
      });
  const timedOut = r.error !== undefined && "code" in r.error && r.error.code === "ETIMEDOUT";
  const version = r.status === 0 ? ((r.stdout ?? "").match(SEMVER)?.[0] ?? null) : null;
  const probe = { version: timedOut ? null : version, timedOut };
  workitVersions.set(key, probe);
  return probe;
};

/**
 * Agents and hooks shell out to `workit`, so the binary on PATH must run, and
 * should not be older than the host plugins that call it. Advisory only: a
 * missing or older CLI warns with the install command and never changes the
 * exit code. Plugins republish only when their payload changes, so a CLI newer
 * than a plugin is normal and passes.
 */
const checkWorkitOnPath = (res: Resolved): DoctorCheck => {
  const plugins = [
    ...claudeWorkitInstalls(res.home, res.env, res.cwd).map((i) => ({
      label: `Claude Code plugin ${i.id}`,
      version: i.version,
    })),
    {
      label: "OpenCode plugin",
      version: installedOpenCodeCache(res)?.version ?? null,
    },
  ].filter((p): p is { label: string; version: string } => p.version !== null);
  const newest = plugins.reduce<{ label: string; version: string } | null>(
    (best, p) => (best && semverAtLeast(best.version, p.version) ? best : p),
    null,
  );
  const target = newest?.version ?? "latest";
  const fix = `npx -y ${CLI_PACKAGE}@${target} upgrade --cli --hosts=none --yes (installs the owned CLI and its launcher)`;
  const bin = findOnPath(pathextNames("workit", res.env), res.env);
  if (!bin) {
    return {
      id: "workit_on_path",
      status: "warn",
      detail: "no workit on PATH",
      fix,
    };
  }
  const { version, timedOut } = workitVersionAt(bin, res.env);
  if (!version) {
    return {
      id: "workit_on_path",
      status: "warn",
      detail: timedOut
        ? `${bin} does not run (\`workit --version\` timed out after ${WORKIT_PROBE_TIMEOUT_MS / 1000}s)`
        : `${bin} does not run (\`workit --version\` failed)`,
      fix,
    };
  }
  if (newest && versionBehind(version, newest.version)) {
    return {
      id: "workit_on_path",
      status: "warn",
      detail: `workit ${version} at ${bin} is older than the ${newest.label} ${newest.version}`,
      fix,
    };
  }
  return {
    id: "workit_on_path",
    status: "pass",
    detail: `workit ${version} at ${bin}${newest ? ` (newest host plugin ${newest.version})` : ""}`,
  };
};

/**
 * Workit's permission block in one host's own config (issue #297). Advisory:
 * the block is optional, so a missing one is info and a drifted or unreadable
 * one warns with the command that rewrites it; never a failure.
 */
const checkHostPermissions =
  (host: SetupPermissionHost, id: DoctorCheckId) =>
  (res: Resolved): DoctorCheck => {
    const paths = {
      home: res.home,
      env: res.codexHome ? { ...res.env, CODEX_HOME: res.codexHome } : res.env,
      stateDir: res.stateDir,
    };
    const fix = `workit setup --hosts=${host}`;
    const health = permissionHealth(host, paths);
    const file = permissionTarget(host, paths).file;
    switch (health.state) {
      case "no-host":
        return {
          id,
          status: "info",
          detail: `${host} not found; no permission block needed`,
        };
      case "absent":
        return {
          id,
          status: "info",
          detail: `no Workit permission block in ${file} (optional: \`${fix}\` lets agents run Workit's delivery verbs without a prompt)`,
        };
      case "ok":
        return {
          id,
          status: "pass",
          detail: `Workit's permission block is current in ${file}`,
        };
      default:
        return { id, status: "warn", detail: health.detail, fix };
    }
  };

/**
 * The native deny rules for the guarded paths (#820) per host, and the
 * host's OS sandbox where it has one. A stale rule (a path that moved) or a
 * missing one on a host whose block Workit wrote warns with the setup command;
 * a host the user never ran setup for is info (the block is optional). Rules
 * only in OpenCode's deprecated `permission.edit` map still hold: info, with
 * the setup command that moves them to `permissions` (#869). Codex
 * has no path deny: its sandbox mode is reported, and it warns when that
 * sandbox lets agent commands write a guarded path.
 */
const checkNativeDeny = (res: Resolved): DoctorCheck => {
  const paths = {
    home: res.home,
    env: res.codexHome ? { ...res.env, CODEX_HOME: res.codexHome } : res.env,
    stateDir: res.stateDir,
  };
  const rows = (["claude-code", "opencode", "codex"] as const)
    .map((host) => nativeDenyHealth(host, paths))
    .filter((row) => row.state !== "no-host");
  if (rows.length === 0)
    return {
      id: "native_deny",
      status: "info",
      detail: "no host found; no native rules to check",
    };
  const warned = rows.filter(
    (row) =>
      row.state === "stale" ||
      row.state === "unreadable" ||
      ((row.state === "missing" || row.state === "blocked") && row.recorded) ||
      row.risk !== undefined,
  );
  const first = (list: string[]) => `${list[0]}${list.length > 1 ? ", …" : ""}`;
  const parts = rows.map((row) => {
    const state =
      row.state === "none"
        ? "no path deny rule"
        : row.state === "stale"
          ? `stale (${first(row.stale)} names a path that moved)`
          : row.state === "missing"
            ? `missing ${row.missing.length}${row.host === "opencode" ? " in permissions" : ""} (${first(row.missing)})`
            : row.state === "legacy"
              ? `present, ${row.legacy!.length} only in the deprecated permission.edit map (setup moves them to permissions)`
              : row.state === "blocked"
                ? `missing ${row.missing.length}, and setup cannot write them: ${row.file} ${row.reason}`
                : row.state === "unreadable"
                  ? `${row.file} is not a JSON object`
                  : "present";
    const extra = [row.sandbox, row.risk].filter(Boolean).join("; ");
    return `${row.host}: ${state}${extra ? ` (${extra})` : ""}`;
  });
  // Setup fixes a stale, missing or legacy rule; a blocked file needs the user's own edit.
  const setupHosts = rows
    .filter((row) => row.state === "stale" || row.state === "missing" || row.state === "legacy")
    .map((row) => row.host);
  const byHand = rows.flatMap((row) =>
    row.state === "blocked"
      ? [
          row.host === "opencode"
            ? `opencode: in ${row.file}, append to the permissions list, after your own rules, one {"action": "edit", "resource": <path>, "effect": "deny"} rule for each of ${row.missing.join(", ")}${row.file?.endsWith(".jsonc") ? ", or move the config to opencode.json and run workit setup --hosts=opencode" : ""}`
            : `${row.host}: change ${row.file} by hand so that no longer holds (${row.reason}), then run workit setup --hosts=${row.host}`,
        ]
      : [],
  );
  const status = warned.length
    ? "warn"
    : rows.some(
          (row) => row.state === "missing" || row.state === "blocked" || row.state === "legacy",
        )
      ? "info"
      : "pass";
  const fix = [
    ...(setupHosts.length ? [`workit setup --hosts=${setupHosts.join(",")}`] : []),
    ...byHand,
    ...rows.flatMap((row) => (row.risk ? [`${row.host}: ${row.risk}`] : [])),
  ].join("; ");
  return { id: "native_deny", status, detail: parts.join("; "), ...(fix ? { fix } : {}) };
};

/**
 * Do the host's own allow rules (and, on Claude Code, its auto-mode text)
 * cover the Workit verbs this workspace's grants authorize (#419)? A granted
 * `workit git push` or `workit pr merge` with no rule prompts, or is denied in
 * auto mode, however the grant reads. Warns only for a configured workspace
 * on an installed host, with the command that writes the rules.
 */
const checkGrantRules =
  (host: SetupPermissionHost, id: DoctorCheckId) =>
  (res: Resolved): DoctorCheck => {
    const paths = {
      home: res.home,
      env: res.codexHome ? { ...res.env, CODEX_HOME: res.codexHome } : res.env,
      stateDir: res.stateDir,
      cwd: res.cwd,
    };
    let entry: unknown = null;
    try {
      entry = resolveWorkspaceFrom(res.cwd, res.configDir);
    } catch {}
    if (!entry)
      return {
        id,
        status: "info",
        detail: "no Workit workspace here; no grants to cover",
      };
    const { grants } = configuredGrants(entry);
    // Defaults grant push and pr, not merge (autonomy DEFAULT_GRANTS).
    const granted = (["push", "pr", "merge"] as const).filter((kind) =>
      kind === "merge" ? Boolean(grants.merge) : grants[kind] !== false,
    );
    const coverage = permissionCoverage(host, grantedCommands(granted), paths);
    if (coverage.state === "no-host")
      return {
        id,
        status: "info",
        detail: `${host} not found; no rules to check`,
      };
    if (coverage.state === "ok")
      return {
        id,
        status: "pass",
        detail: `${host} rules cover the granted Workit verbs (${granted.join(", ") || "none"}) and the check and lock verbs`,
      };
    const shown = coverage.missing.slice(0, 4).join(", ");
    return {
      id,
      status: "warn",
      detail: `${host} rules in ${coverage.file} do not cover ${shown}${coverage.missing.length > 4 ? ", …" : ""}${existsSync(coverage.file) ? "" : ` (${coverage.file} does not exist yet; \`workit setup\` writes it)`}: agents get a prompt (or an auto-mode denial) on verbs the workspace grants`,
      fix: `workit setup --hosts=${host}`,
    };
  };

/**
 * The launch update check's setting and its cached registry answer
 * (update-settings.ts). Local files only: no registry call, no spawn. Always
 * info: a newer release is offered on the next interactive launch.
 */
const checkUpdates = (res: Resolved): DoctorCheck => {
  // The same resolution as `--set-updates`, `--check` and the launch check
  // (XDG_CONFIG_HOME, XDG_STATE_HOME); a fixture's explicit dirs win.
  const mode = readUpdatesMode(res.env, res.explicitDirs.config);
  const cache = readUpdateCache(res.env, res.explicitDirs.state);
  const checked =
    cache.checkedAt === undefined
      ? ""
      : ` (checked ${ago(Math.max(0, Date.now() - cache.checkedAt))})`;
  // A cache older than the running CLI (#423) reads as the running version.
  const newest =
    cache.latest && res.cliVersion && !semverAtLeast(cache.latest, res.cliVersion)
      ? res.cliVersion
      : cache.latest;
  const latest = newest ? `latest CLI ${newest}${checked}` : "no latest CLI version cached yet";
  return {
    id: "updates",
    status: "info",
    detail: `updates: ${mode}; ${latest}${cache.skipped ? `; ${cache.skipped} skipped` : ""}`,
  };
};

const ago = (ms: number): string => {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
};

/** The command that backs up and removes one other install (a link is only removed). */
const removalFor = (
  install: FoundInstall,
  index: number,
  where: Parameters<typeof removalCommand>[2],
): string => {
  return install.kind === "link"
    ? posixLine(`rm ${shellQuote(install.path)} && command -v workit`)
    : removalCommand(install as MigrationCopy, index, where);
};

/**
 * Every workit a shell could run (#648): each on PATH (`which -a` order) and
 * each copy in a fnm, nvm, volta, mise or asdf global prefix, by realpath.
 * With a Workit-owned install, PATH must run its launcher and no other copy
 * may hold another version; without one, the list is information only.
 */
const checkCliInstalls = (res: Resolved): DoctorCheck => {
  const env = { ...res.env, HOME: res.home };
  const found = listInstalls(env);
  // A host plugin's own launcher (Claude Code's bin/workit, #683) is its host's to manage, never a stray copy.
  const hosted = found.filter((install) => install.kind === "host");
  const installs = found.filter((install) => install.kind !== "host");
  const hostNote = hosted.length
    ? `; host plugin launchers (managed by their host, not counted): ${hosted.map(describeInstall).join("; ")}`
    : "";
  const owned = ownedVersion(env);
  const paths = ownedPaths(env);
  if (!owned)
    return {
      id: "cli_installs",
      status: "info",
      detail: `no Workit-owned CLI install under ${paths.root}${installs.length ? `; found: ${installs.map(describeInstall).join("; ")}` : ""}`,
      ...(installs.some((install) => install.kind !== "owned") ? { fix: CLI_FIX } : {}),
    };
  const launcher = `${paths.linked} -> ${realpathOr(paths.linked)} (workit ${owned})`;
  const first = installs
    .filter((install) => install.pathIndex !== null)
    .toSorted((a, b) => a.pathIndex! - b.pathIndex!)[0];
  const shadow = first && first.kind !== "owned" ? first : null;
  const others = installs.filter((install) => install.kind !== "owned");
  const differing = others.filter((install) => install !== shadow && install.version !== owned);
  const fixes = (): string => {
    const backup = path.join(res.stateDir, "upgrades", "manual");
    // What stands in the launcher's place is moved, never removed.
    const copies = others.filter(
      (one) => one.path !== paths.linked || (one.kind !== "link" && !isForeignFile(one)),
    );
    const where = { backup, ...paths, copies: copies as MigrationCopy[] };
    const wrappers = (one: FoundInstall) => Number(one.kind === "wrapper");
    const left = copies
      .map((copy, index) => ({ copy, command: removalFor(copy, index, where) }))
      .toSorted((a, b) => wrappers(b.copy) - wrappers(a.copy));
    const plan = planPath({
      env,
      loginDirs: (res.loginPath ?? (() => persistentPath(env)))(),
      launchers: paths,
      runs: isOwnedLauncher(paths.launcher),
      left,
      backup,
      ...(shadow ? { seen: shadow.path } : {}),
    });
    return [plan.fix, ...plan.removals.map(({ command }) => command)].filter(Boolean).join("; ");
  };
  if (!first)
    return {
      id: "cli_installs",
      status: "fail",
      detail: `owned install ${owned} under ${paths.root}, but no workit on PATH`,
      fix: `add ${path.dirname(paths.linked)} to PATH`,
    };
  if (shadow || differing.length)
    return {
      id: "cli_installs",
      status: "fail",
      detail: [
        shadow
          ? `PATH runs ${describeInstall(shadow)} ahead of the launcher ${launcher}`
          : `launcher ${launcher}`,
        differing.length
          ? `other installs with another version: ${differing.map(describeInstall).join("; ")}`
          : "",
      ]
        .filter(Boolean)
        .join("; "),
      fix: fixes() || `put ${path.dirname(paths.linked)} first on PATH`,
    };
  if (others.length)
    return {
      id: "cli_installs",
      status: "warn",
      detail: `launcher ${launcher}; other copies of the same version a version switch could put first: ${others.map(describeInstall).join("; ")}${hostNote}`,
      fix: fixes() || undefined,
    };
  return {
    id: "cli_installs",
    status: "pass",
    detail: `workit ${owned} via the launcher ${launcher}; no other install${hostNote}`,
  };
};

/** The parts `workit upgrade` moves together (registered from npm, not pinned), with the version each has. */
const installedParts = (res: Resolved): { part: string; version: string }[] => {
  // As a login shell finds it: past a package runner's cache and a host plugin's own launcher.
  const bin = pathWorkits(res.env).find((file) => !hostLauncherOf(realpathOr(file)));
  const cli =
    (bin && workitVersionAt(bin, res.env).version) ?? ownedVersion({ ...res.env, HOME: res.home });
  const pin = pluginEntries(readJson(res.opencodeConfig))[0];
  const found = [
    { part: "cli", version: cli },
    ...claudeWorkitInstalls(res.home, res.env, null)
      .filter((install) => !isLegacyClaudePlugin(install.installPath))
      .map((install) => ({ part: "claude-code", version: install.version })),
    {
      part: "opencode",
      version:
        pin && isFloatingOpenCodeNpmPin(pin)
          ? (installedOpenCodeCache(res)?.version ?? null)
          : null,
    },
    ...codexWorkitInstalls(res)
      .filter((install) => install.marketplace === CODEX_MARKETPLACE)
      .map((install) => ({ part: "codex", version: install.version })),
  ];
  return found.filter(
    (entry): entry is { part: string; version: string } =>
      typeof entry.version === "string" && /^\d+\.\d+\.\d+$/.test(entry.version),
  );
};

/**
 * The CLI and the plugins on different versions: an upgrade that ran while a
 * release was still being published, or that stopped half way. A plugin newer
 * than the CLI is always a mix. One that is older is a mix unless it is its
 * package's newest: a release publishes only the packages it changed. With
 * fewer than two parts there is nothing to compare, and no row.
 */
const checkVersionMix = (res: Resolved): (DoctorCheck & { registryProbed?: boolean }) | null => {
  const id = "version_mix" as const;
  const parts = installedParts(res);
  if (parts.length < 2) return null;
  const newest = parts.reduce<string | null>(
    (best, { version }) => (best && semverAtLeast(best, version) ? best : version),
    null,
  );
  const listed = parts.map(({ part, version }) => `${part} ${version}`).join(", ");
  const behind = parts.filter(({ version }) => version !== newest);
  if (!newest || behind.length === 0)
    return {
      id,
      status: "pass",
      detail: `all parts on one version (${listed})`,
    };
  const cli = behind.find(({ part }) => part === "cli");
  let registryProbed = false;
  const older = behind.filter(({ part, version }) => {
    if (part === "cli" || cli) return true;
    const latest = registryLatestVersion(res, `@workit-dev/${part}`);
    registryProbed ||= latest !== null;
    return latest === null || !semverAtLeast(version, latest);
  });
  if (older.length === 0)
    return {
      id,
      status: "pass",
      registryProbed,
      detail: `${listed}; the older ones are the newest their packages have`,
    };
  // The new CLI is installed, and PATH runs another copy: upgrading again does not change that.
  const shadowed = cli && ownedVersion({ ...res.env, HOME: res.home }) === newest;
  return {
    id,
    status: "warn",
    registryProbed,
    detail: `mixed versions: ${listed}; ${older.map(({ part }) => part).join(", ")} ${older.length === 1 ? "is" : "are"} behind ${newest}`,
    fix:
      (shadowed ? checkCliInstalls(res).fix : undefined) ??
      "workit upgrade (while a release is still being published it says so and changes nothing: run it again in some minutes)",
  };
};

/**
 * Installs still on the pre-1.0.0 npm scope (legacy-scope.ts). Their 14.x versions
 * are never compared with a @workit-dev 1.x release (that reads as newer than
 * published); the row names each one and the single command that migrates
 * them all.
 */
const checkLegacyScope = (res: Resolved): DoctorCheck => {
  const found = legacyScopeInstalls({
    home: res.home,
    env: res.env,
    opencodeConfig: res.opencodeConfig,
    // Old-scope Pi and Cursor installs from before those hosts were retired.
    piAgentDir: res.env.PI_CODING_AGENT_DIR || path.join(res.home, ".pi", "agent"),
    codexHome: codexHomeOf(res),
    cursorPluginDir: path.join(res.home, ".cursor", "plugins", "local", "workit"),
  });
  if (found.length === 0)
    return {
      id: "legacy_scope",
      status: "pass",
      detail: `no ${LEGACY_SCOPE} install`,
    };
  return {
    id: "legacy_scope",
    status: "warn",
    detail: `Workit moved from ${legacyName("<pkg>")} (14.x) to @workit-dev/<pkg> (1.0.0); still on the old scope, not version-compared: ${found
      .map((entry) => (entry.version ? `${entry.what} (${entry.version})` : entry.what))
      .join("; ")}`,
    fix: LEGACY_SCOPE_FIX,
  };
};

/** Always shown per host, "never" when absent; every other recorded event follows by name. */
const HOOK_RUN_BASELINE = ["SessionStart", "PreToolUse"];

/**
 * The hook runs each host recorded (#433): SessionStart and PreToolUse per
 * host, then every other event that has a run file (SubagentStart,
 * UserPromptSubmit, PostToolUse, Stop…, #505). Never a failure: a host whose
 * hooks never fire and one that has not run since Workit started counting
 * look the same, but the row at least shows what did run.
 */
const checkHookRuns = (res: Resolved): DoctorCheck => {
  const all = readHookRuns(res.hookStateDir);
  const runs = all.filter((run) => run.failure === undefined);
  const lastAt = (rows: HookRun[]) => Math.max(...rows.map((row) => Date.parse(row.at)), 0);
  // A host whose newest record is a failure is off now (the launchers fail open).
  const failing = [...new Set(all.map((run) => run.host))].toSorted().flatMap((host) => {
    const failures = all.filter(
      (run) => run.host === host && run.failure !== undefined && run.event !== PROGRAM_FALLBACK,
    );
    if (failures.length === 0) return [];
    if (lastAt(failures) <= lastAt(runs.filter((run) => run.host === host))) return [];
    const newest = failures.reduce((a, b) => (Date.parse(b.at) > Date.parse(a.at) ? b : a));
    const count = failures.reduce((sum, row) => sum + row.count, 0);
    return [
      `${host}: hook could not run ${ago(Date.now() - Date.parse(newest.at))} on ${newest.event} (${count} failed run${count === 1 ? "" : "s"}): ${newest.failure}`,
    ];
  });
  if (failing.length > 0)
    return {
      id: "hook_runs",
      status: "warn",
      detail: failing.join("; "),
      fix: "Run `workit doctor` from the repo the host runs in and fix what hook_node reports (a Node 24+ for the hooks, or `workit upgrade` for a broken install)",
    };
  if (runs.length === 0)
    return {
      id: "hook_runs",
      status: "info",
      detail:
        "no host hook run recorded yet (counted from this Workit version on; Claude Code launcher fast-path answers and Codex PostToolUse are not counted; start an agent session, then re-run `workit doctor`)",
    };
  const now = Date.now();
  const hosts = [...new Set(runs.map((run) => run.host))].toSorted();
  const parts = hosts.map((host) => {
    const others = runs
      .filter((run) => run.host === host && !HOOK_RUN_BASELINE.includes(run.event))
      .map((run) => run.event)
      .toSorted();
    const seen = [...HOOK_RUN_BASELINE, ...new Set(others)].map((event) => {
      const run = runs.find((r) => r.host === host && r.event === event);
      return `${event} ${run ? `${ago(now - Date.parse(run.at))} (${run.count})` : "never"}`;
    });
    return `${host}: ${seen.join(", ")}`;
  });
  return { id: "hook_runs", status: "pass", detail: parts.join("; ") };
};

/**
 * The oldest `agy` the plugin works in, from its changelog: 1.5.30 stops
 * refusing a call that a hook answers with `{}`, as Workit answers each one it
 * lets run; 1.5.29 stops failing on `user_markdown`, which every catch-up carries
 * (https://github.com/google-antigravity/antigravity-cli/issues/1845).
 */
const AGY_MINIMUM = "1.5.30";

/** What to say of the installed `agy`; `fix` when it is too old or does not tell its version. */
const agyVersion = (bin: string | null, env: NodeJS.ProcessEnv): { says: string; fix?: string } => {
  if (!bin) return { says: `no agy found; it must be ${AGY_MINIMUM} or newer` };
  // The line that is the version, with or without a name before it: a build date is one more x.y.z.
  const installed = /^(?:agy |antigravity )?(?:version )?v?(\d+\.\d+\.\d+)(?![\d.])/im.exec(
    versionOf(bin, env, 5_000) ?? "",
  )?.[1];
  const fix = `Run \`agy update\` (Workit needs agy ${AGY_MINIMUM} or newer), then start a new session`;
  if (!installed)
    return {
      says: `the version of ${bin} could not be read; it must be ${AGY_MINIMUM} or newer`,
      fix,
    };
  if (semverAtLeast(installed, AGY_MINIMUM)) return { says: `agy ${installed}` };
  return {
    says: `agy ${installed} is older than ${AGY_MINIMUM}: it refuses calls that Workit lets run, and before 1.5.29 it loses what a hook says with a catch-up`,
    fix,
  };
};

/** What every hook of the plugin runs, from the plugin's own file as this Workit was built with it. */
export const ANTIGRAVITY_HOOK_COMMAND = antigravityHooks.workit.SessionStart[0].command;

/** Whether each hook of the installed plugin runs that command: doctor runs its own, never one it read. */
const antigravityCommandsAreOurs = (plugin: string): boolean => {
  const commands: unknown[] = [];
  JSON.stringify(readJson(path.join(plugin, "hooks.json")), (key, value: unknown) => {
    if (key === "command") commands.push(value);
    return value;
  });
  return commands.length > 0 && commands.every((command) => command === ANTIGRAVITY_HOOK_COMMAND);
};

/**
 * What a hook of the plugin meets in an app that has no `node` on its PATH, as one started from
 * a desktop menu can be: its command runs once with the system PATH only and a scratch state dir
 * that holds the recorded node.json. Null when it answers, and on Windows, where the command runs
 * in cmd.exe and only the PATH and the app's own Node count.
 */
const antigravityBareStart = (dir: string, res: Resolved): string | null => {
  if (process.platform === "win32") return null;
  const state = mkdtempSync(path.join(os.tmpdir(), "workit-doctor-agy-"));
  try {
    const record = path.join(res.hookStateDir, "node.json");
    if (existsSync(record)) copyFileSync(record, path.join(state, "node.json"));
    const env: NodeJS.ProcessEnv = { ...res.env, HOME: res.home, WORKIT_STATE_DIR: state };
    env.PATH = "/usr/bin:/bin";
    const run = spawnSync("/bin/sh", ["-c", ANTIGRAVITY_HOOK_COMMAND], {
      cwd: dir,
      input: JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "workit-doctor-probe",
        rootConversationId: "workit-doctor-probe",
        cwd: state,
      }),
      encoding: "utf8",
      env,
      timeout: 40_000,
      killSignal: "SIGKILL",
    });
    return hookRunProblem(
      run,
      readHookRuns(state).filter(
        (row) => row.failure !== undefined && row.event !== PROGRAM_FALLBACK,
      ),
    );
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
};

const checkAntigravityPlugin = (res: Resolved): DoctorCheck => {
  const canonical = antigravityWorkitPluginDir(res.home, res.env);
  const installed = isWorkitAntigravityPluginDir(canonical);
  const t3Dirs = t3AntigravityPluginDirs(res.home, res.env);
  const agyBin = findHostExecutable("agy", { home: res.home, env: res.env });
  if (!installed && !agyBin && t3Dirs.length === 0) {
    return {
      id: "antigravity_plugin",
      status: "info",
      detail: "Antigravity CLI / T3 Code Antigravity provider not detected",
    };
  }
  if (!installed) {
    return {
      id: "antigravity_plugin",
      status: "warn",
      detail: `Antigravity plugin not installed at ${canonical}`,
      fix: "workit install --hosts=antigravity --yes",
    };
  }
  const missingLinks = missingT3AntigravityLinks(res.home, res.env);
  const ver = antigravityWorkitVersion(res.home, res.env);
  const agy = agyVersion(agyBin, res.env);
  if (missingLinks.length > 0) {
    return {
      id: "antigravity_plugin",
      status: "warn",
      detail: `Antigravity plugin ${ver ?? "(unknown)"} is installed, but ${missingLinks.length} T3 Code provider plugin link(s) are missing (${missingLinks[0]}); ${agy.says}`,
      fix: ["workit install --hosts=antigravity --yes", agy.fix].filter(Boolean).join("; "),
    };
  }
  const ours = antigravityCommandsAreOurs(canonical);
  const bare = ours ? antigravityBareStart(canonical, res) : null;
  const fixes = [
    agy.fix,
    ours ? undefined : "workit install --hosts=antigravity --yes",
    bare
      ? "Run `workit setup` in a terminal that has Node 24 or newer: it records that Node for the hooks"
      : undefined,
  ].filter((fix) => fix !== undefined);
  return {
    id: "antigravity_plugin",
    status: fixes.length > 0 ? "warn" : "pass",
    detail: `Antigravity plugin ${ver ?? "(unknown)"} installed${t3Dirs.length > 0 ? ` (+${t3Dirs.length} T3 Code provider link(s))` : ""}; ${agy.says}${ours ? "" : "; its hooks.json is not the one of this Workit"}${bare ? `; its hooks do not run where the app has no \`node\` on its PATH: ${bare}` : ""}`,
    ...(fixes.length > 0 ? { fix: fixes.join("; ") } : {}),
  };
};

const nearestExistingDir = (dir: string): string | null => {
  let current = path.resolve(dir);
  while (true) {
    if (existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
};

const isDirWritable = (dir: string): boolean => {
  const existing = nearestExistingDir(dir);
  if (!existing) return false;
  try {
    if (!statSync(existing).isDirectory()) return false;
    accessSync(existing, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const detectOpencodeWasmRoots = (res: Resolved, nativeEnv: NodeJS.ProcessEnv): string[] => {
  const roots = new Set<string>();
  if (res.opencodePackageCacheDir !== null) {
    roots.add(path.join(res.opencodePackageCacheDir, "node_modules", "@workit-dev", "opencode"));
  }
  for (const root of openCodeInstalledPluginRoots(res.home, nativeEnv)) {
    roots.add(root);
  }
  return [...roots];
};

/**
 * Native Rust/Wasm runtime (`workit-native` & `wk_wasm.wasm`, #1253/#1254):
 * binary and Wasm discovery, `--version` health probe, `store doctor` status,
 * central `storeDir` sandbox writability prep, default-on vs opt-out status,
 * and recorded native-to-JS fallback telemetry. Stays informational (never
 * fails `workit doctor`) when no artifacts are installed under default-on
 * fallback or when opted out via `WORKIT_NATIVE=0`.
 */
const checkNativeRuntime = (res: Resolved): DoctorCheck => {
  const nativeEnv: NodeJS.ProcessEnv = {
    ...res.env,
    HOME: res.home,
    PATH: res.env.PATH ?? "",
  };
  const fallbacks = readNativeFallbacks(nativeEnv, res.stateDir);
  const hook = nativeHookToggle(nativeEnv);
  const store = nativeStoreToggle(nativeEnv);
  const wasm = nativeWasmToggle(nativeEnv);
  const targetStoreDir = workitStoreDir(nativeEnv, res.platform);
  const pkg = nativePlatformPackage(res.platform, process.arch);
  const resolved = resolveNativeBinary({
    env: nativeEnv,
    platform: res.platform,
    checkoutRoot: res.dev,
  });
  const wasmResolved = resolveWkWasmPath({
    env: nativeEnv,
    platform: res.platform,
    pluginRoots: detectOpencodeWasmRoots(res, nativeEnv),
    checkoutRoot: res.dev,
  });
  const wasmLabel = wasmResolved
    ? (() => {
        try {
          const kb = Math.round(statSync(wasmResolved.path).size / 1024);
          return `wasm ${wasmResolved.source} (${kb} KB)`;
        } catch {
          return `wasm ${wasmResolved.source}`;
        }
      })()
    : null;
  const optedOutComponents = [
    !hook.enabled ? "hook" : "",
    !store.enabled ? "store" : "",
    !wasm.enabled ? "wasm" : "",
  ].filter(Boolean);
  const optedOutSuffix =
    optedOutComponents.length > 0 ? `; opted out: ${optedOutComponents.join("+")}` : "";
  const fallbackSummary = fallbacks
    .map((f) => `${f.host}: ${f.count} fallback${f.count === 1 ? "" : "s"} (${f.failure})`)
    .join("; ");

  if (!hook.enabled && !store.enabled && !wasm.enabled) {
    const writable = isDirWritable(targetStoreDir);
    const optOutNames = [
      nativeEnv[NATIVE_ENV]?.trim() ? `${NATIVE_ENV}=${nativeEnv[NATIVE_ENV]?.trim()}` : "",
      nativeEnv[NATIVE_HOOK_ENV]?.trim()
        ? `${NATIVE_HOOK_ENV}=${nativeEnv[NATIVE_HOOK_ENV]?.trim()}`
        : "",
      nativeEnv[NATIVE_STORE_ENV]?.trim()
        ? `${NATIVE_STORE_ENV}=${nativeEnv[NATIVE_STORE_ENV]?.trim()}`
        : "",
      nativeEnv[NATIVE_WASM_ENV]?.trim()
        ? `${NATIVE_WASM_ENV}=${nativeEnv[NATIVE_WASM_ENV]?.trim()}`
        : "",
    ]
      .filter(Boolean)
      .join(", ");
    if (fallbacks.length > 0) {
      return {
        id: "native_runtime",
        status: "warn",
        detail: `native runtime opted out (${optOutNames || `${NATIVE_ENV}=0`}; JS runtime active); recorded fallbacks (${fallbackSummary}); storeDir ${targetStoreDir}${wasmLabel ? `; ${wasmLabel}` : ""}`,
        fix: `Inspect native fallback logs in ${path.join(res.stateDir, "hook-runs")}`,
      };
    }
    return {
      id: "native_runtime",
      status: "info",
      detail: `native runtime opted out (${optOutNames || `${NATIVE_ENV}=0`}; JS runtime active; storeDir ${targetStoreDir} ${writable ? "writable" : "not writable"}${wasmLabel ? `; ${wasmLabel}` : ""})`,
    };
  }

  if (!resolved) {
    if (fallbacks.length > 0) {
      const wasmOnlyFallbacks = fallbacks.every((f) => f.host === "opencode_wasm");
      const hasWasmFallback = fallbacks.some((f) => f.host === "opencode_wasm");
      const fix = wasmOnlyFallbacks
        ? `Set ${NATIVE_WASM_PATH_ENV} to a valid wk_wasm.wasm or set ${NATIVE_WASM_ENV}=0`
        : hasWasmFallback
          ? `Install ${pkg ?? "workit-native"}, set ${NATIVE_BIN_ENV}/${NATIVE_WASM_PATH_ENV}, or set ${NATIVE_ENV}=0`
          : `Install ${pkg ?? "workit-native"}, set ${NATIVE_BIN_ENV}, or set ${NATIVE_HOOK_ENV}=0`;
      return {
        id: "native_runtime",
        status: "warn",
        detail: `workit-native not installed; native hook fallbacks recorded (${fallbackSummary}); storeDir ${targetStoreDir}${wasmLabel ? `; ${wasmLabel}` : ""}`,
        fix,
      };
    }
    const forcedHook = hook.explicit === "on";
    const forcedStore = store.explicit === "on";
    const forcedWasmMissing = wasm.explicit === "on" && !wasmResolved;
    if (forcedHook || forcedStore || forcedWasmMissing) {
      const flags = [
        forcedHook ? `${NATIVE_HOOK_ENV}=${nativeEnv[NATIVE_HOOK_ENV]?.trim() || "1"}` : "",
        forcedStore ? `${NATIVE_STORE_ENV}=${nativeEnv[NATIVE_STORE_ENV]?.trim() || "1"}` : "",
        forcedWasmMissing ? `${NATIVE_WASM_ENV}=${nativeEnv[NATIVE_WASM_ENV]?.trim() || "1"}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      const missingParts = [
        forcedHook || forcedStore ? "workit-native" : "",
        forcedWasmMissing ? "wk_wasm.wasm" : "",
      ]
        .filter(Boolean)
        .join(" and ");
      const writableNote = isDirWritable(targetStoreDir)
        ? `storeDir ${targetStoreDir} writable`
        : `storeDir ${targetStoreDir} not writable (grant sandbox write access)`;
      const fixHints = [
        forcedHook || forcedStore
          ? `Install ${pkg ?? "workit-native"} or set ${NATIVE_BIN_ENV}`
          : "",
        forcedWasmMissing ? `set ${NATIVE_WASM_PATH_ENV}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      const optOutHints = [
        forcedHook ? `${NATIVE_HOOK_ENV}=0` : "",
        forcedStore ? `${NATIVE_STORE_ENV}=0` : "",
        forcedWasmMissing ? `${NATIVE_WASM_ENV}=0` : "",
      ]
        .filter(Boolean)
        .join(", ");
      return {
        id: "native_runtime",
        status: "warn",
        detail: `${missingParts} not found while ${flags} is set (${writableNote})${wasmLabel ? `; ${wasmLabel}` : ""}`,
        fix: `${fixHints}, or set ${optOutHints}`,
      };
    }
    if (wasm.enabled && wasmResolved) {
      return {
        id: "native_runtime",
        status: "pass",
        detail: `${wasmLabel ?? `wasm ${wasmResolved.source}`}; workit-native not installed (JS hook fallback active); storeDir ${targetStoreDir}; active: wasm (${fallbacks.length} fallback${fallbacks.length === 1 ? "" : "s"})${optedOutSuffix}`,
      };
    }
    const writable = isDirWritable(targetStoreDir);
    return {
      id: "native_runtime",
      status: "info",
      detail: writable
        ? `workit-native not installed (default-on; JS fallback active; storeDir ${targetStoreDir} writable${wasmLabel ? `; ${wasmLabel}` : ""}${optedOutSuffix})`
        : `workit-native not installed (default-on; JS fallback active); storeDir ${targetStoreDir} is not writable in this sandbox (sandbox write grant needed for native store)${wasmLabel ? `; ${wasmLabel}` : ""}${optedOutSuffix}`,
    };
  }

  const probe = probeNativeBinary(resolved.path, { env: nativeEnv });
  if (!probe.ok) {
    return {
      id: "native_runtime",
      status: "warn",
      detail: `workit-native (${resolved.source}: ${resolved.path}) failed probe: ${probe.reason}${fallbackSummary ? `; fallbacks: ${fallbackSummary}` : ""}`,
      fix: `Reinstall ${pkg ?? "workit-native"}, unset ${NATIVE_BIN_ENV}, or set ${NATIVE_ENV}=0`,
    };
  }

  const storeCheck = nativeStoreDoctor({
    env: nativeEnv,
    platform: res.platform,
    binaryPath: resolved.path,
    binarySource: resolved.source,
  });
  let storeState: string;
  let storeProblem: string | null = null;
  if (storeCheck.ok) {
    storeState = storeCheck.data.state;
  } else if (storeCheck.code === "failed" && storeCheck.data) {
    storeState = storeCheck.data.state;
    storeProblem = storeCheck.data.problems[0]?.message ?? storeCheck.error;
  } else {
    storeState = "error";
    storeProblem = storeCheck.error;
  }

  const fallbackSuffix = fallbackSummary ? `; fallbacks: ${fallbackSummary}` : "";
  const wasmSuffix = wasmLabel ? `; ${wasmLabel}` : "";
  const activeComponents = [
    hook.enabled ? "hook" : "",
    store.enabled ? "store" : "",
    wasm.enabled && wasmResolved ? "wasm" : "",
  ].filter(Boolean);
  const activeSuffix =
    activeComponents.length > 0
      ? `; active: ${activeComponents.join("+")} (${fallbacks.length} fallback${fallbacks.length === 1 ? "" : "s"})`
      : "";
  const wasmFallbackSuffix = wasm.enabled && !wasmResolved ? "; wasm: JS fallback" : "";

  if (storeState === "read-only") {
    return {
      id: "native_runtime",
      status: store.enabled ? "fail" : "warn",
      detail: `${probe.version} (${resolved.source}); store read-only at ${targetStoreDir} (${storeProblem ?? "not writable"}) — grant sandbox write access to storeDir${wasmSuffix}${fallbackSuffix}`,
      fix: `Grant write access to ${targetStoreDir} in your host sandbox, set WORKIT_STORE_DIR to a writable local directory, or set ${NATIVE_STORE_ENV}=0`,
    };
  }
  if (storeState !== "healthy" && storeState !== "missing") {
    return {
      id: "native_runtime",
      status: store.enabled ? "fail" : "warn",
      detail: `${probe.version} (${resolved.source}); store ${storeState} (${storeProblem ?? "problem"})${wasmSuffix}${fallbackSuffix}`,
      fix: `Run \`workit-native store doctor\` to inspect ${targetStoreDir}`,
    };
  }
  if (wasm.explicit === "on" && !wasmResolved) {
    return {
      id: "native_runtime",
      status: "warn",
      detail: `${probe.version} (${resolved.source}); store ${storeState} (${targetStoreDir}); wk_wasm.wasm not found while ${NATIVE_WASM_ENV}=${nativeEnv[NATIVE_WASM_ENV]?.trim() || "1"} is set${fallbackSuffix}`,
      fix: `Set ${NATIVE_WASM_PATH_ENV} to a built wk_wasm.wasm or set ${NATIVE_WASM_ENV}=0`,
    };
  }
  if (fallbacks.length > 0) {
    return {
      id: "native_runtime",
      status: "warn",
      detail: `${probe.version} (${resolved.source}); store ${storeState} (${targetStoreDir})${wasmSuffix}; fallbacks: ${fallbackSummary}`,
      fix: `Inspect native hook fallback logs in ${path.join(res.stateDir, "hook-runs")} or set ${NATIVE_HOOK_ENV}=0`,
    };
  }
  return {
    id: "native_runtime",
    status: "pass",
    detail: `${probe.version} (${resolved.source}); store ${storeState} (${targetStoreDir})${wasmSuffix}${activeSuffix}${optedOutSuffix}${wasmFallbackSuffix}`,
  };
};

/** The hook-runs row a launcher leaves when the program did not answer and Node did. */
const PROGRAM_FALLBACK = "program_fallback";

/**
 * The compiled program (core/program-bin.mjs, docs/agents/compiled.md): no row while its switch
 * is off, else which of the two runs Workit here and why.
 */
const checkProgram = (res: Resolved): DoctorCheck | null => {
  const id = "compiled_program" as const;
  // Only the CLI knows its version, and no program of another one runs.
  const version = res.cliVersion;
  if (version === null) return null;
  const env: NodeJS.ProcessEnv = { ...res.env, HOME: res.home, PATH: res.env.PATH ?? "" };
  const target = programTarget(res.platform);
  if (!programOn(env, target)) {
    if (PROGRAM_TARGETS.length === 0) return null;
    const why = PROGRAM_TARGETS.includes(target)
      ? `off (${PROGRAM_ENV}=${env[PROGRAM_ENV]})`
      : `none for this system (${target})`;
    return { id, status: "info", detail: `${why}: Node runs Workit` };
  }
  if (onMusl(res.platform))
    return {
      id,
      status: "info",
      detail: `none for this system (${target} with musl): Node runs Workit`,
    };
  const found = findProgram(version, env, res.platform);
  const reinstall = "workit upgrade";
  if (!found)
    return {
      id,
      status: "info",
      detail: `${programPackage(target)}@${version} is not installed: Node runs Workit`,
      fix: reinstall,
    };
  const probe = spawnSync(found.file, ["--program-version"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  const said = (probe.stdout ?? "").trim();
  if (said !== `workit-program ${version}`) {
    const why =
      probe.error?.message ??
      (probe.signal ? `stopped by ${probe.signal}` : `exit ${probe.status}`);
    return {
      id,
      status: "warn",
      detail: `${found.file} does not start (${said || why}): Node runs Workit`,
      fix: reinstall,
    };
  }
  const missed = readHookRuns(res.hookStateDir).filter(
    (run) => run.failure && run.event === PROGRAM_FALLBACK,
  );
  if (missed.length > 0)
    return {
      id,
      status: "warn",
      detail: `${said} starts, but Node answered hooks in its place: ${missed.map((run) => `${run.host} ${run.count}x (${run.failure})`).join("; ")}`,
      fix: reinstall,
    };
  return {
    id,
    status: "pass",
    detail: `${said} runs the command and${res.platform === "win32" ? ", started by Node," : ""} the hooks`,
  };
};

const RUN_CHECKS: Array<(res: Resolved) => DoctorCheck | null> = [
  checkRuntime,
  checkHookNode,
  checkNativeRuntime,
  checkProgram,
  checkLegacyDirs,
  checkVersions,
  checkCodexPin,
  checkCodexHooks,
  checkCodexAgents,
  checkOpencodeVersion,
  checkClaudePlugin,
  checkAntigravityPlugin,
  checkT3Code,
  checkClaudeSessionPlugin,
  checkCodexSessionPlugin,
  checkHookIssuedSessions,
  checkWorkitOnPath,
  checkCliInstalls,
  checkVersionMix,
  checkLegacyScope,
  checkAssets,
  checkLauncher,
  checkPluginFiles,
  checkUtility,
  checkStalePin,
  checkStaleInstall,
  checkDuplicateRegistration,
  checkMalformedConfig,
  checkConfigSchema,
  checkWorkspaceMismatch,
  checkReleasePackages,
  checkChangelogReleased,
  checkModelLimits,
  checkHelperModels,
  checkWorkspaceLock,
  checkSessionHook,
  checkYouTrack,
  checkYouTrackWrites,
  checkYtrackPaths,
  checkYtrackSkill,
  checkGithubIdentity,
  checkGitLabIdentity,
  checkLogWritable,
  checkHeavyScope,
  checkPressureGate,
  checkHookDeadline,
  checkGrantEndpoint,
  checkGrantRemotes,
  checkGrantSeal,
  checkHookRuns,
  checkChecksConfig,
  checkWorkitNotes,
  checkRemovedSettings,
  checkRemovedRequests,
  checkStrayWorkit,
  checkUpdates,
  checkNativeDeny,
  checkUnstagedBackups,
  checkHostPermissions("claude-code", "claude_permissions"),
  checkHostPermissions("codex", "codex_permissions"),
  checkGrantRules("claude-code", "claude_grant_rules"),
  checkGrantRules("codex", "codex_grant_rules"),
];

/** What `workit upgrade` verifies at its end: findings an upgrade can fix. */
const UPGRADE_CHECKS = new Set<(res: Resolved) => DoctorCheck | null>([
  checkVersions,
  checkCodexPin,
  checkCodexAgents,
  checkOpencodeVersion,
  checkClaudePlugin,
  checkAssets,
  checkLauncher,
  checkPluginFiles,
  checkStalePin,
  checkStaleInstall,
  // An upgrade is whole only when every part is on one version.
  checkVersionMix,
  // An upgrade may be what starts the seal fallback (#819): say so after it.
  checkGrantSeal,
  // An upgrade refreshes the native deny rules with the permission block (#820).
  checkNativeDeny,
  ...RUN_CHECKS.slice(-4),
  checkCodexHooks,
]);

// AR-11/CA-40: the installer guarantees the selected host itself — runtime,
// assets, launchers, registration, and required utilities — plus the config it
// just wrote. Those defects stay failures with nonzero status; only optional
// parity checks (versions/workspace/credentials/log) may downgrade to warnings.
const INSTALLER_REQUIRED = new Set<DoctorCheckId>([
  "runtime",
  "assets",
  "launcher",
  "utility",
  "stale_pin",
  "stale_install",
  "duplicate_registration",
  "malformed_config",
]);

/** Null too for a check that needs a git that does not answer: `gitAnswersRow` tells of those. */
const answeredCheck = (fn: (typeof RUN_CHECKS)[number], res: Resolved): DoctorCheck | null =>
  whenAnswered(() => fn(res));

/** The row of a git that was stopped at its limit in this run; the rest of the report stands. */
const gitAnswersRow = (): DoctorCheck[] => {
  const stop = gitStops.last();
  return stop
    ? [
        {
          id: "git_answers",
          status: "fail",
          detail: `${stoppedText(stop)}; checks that need git are left out or say too little`,
          fix: "run `git status` here; once it answers, run `workit doctor` again",
        },
      ]
    : [];
};

export const runDoctor = (options: DoctorOptions = {}): DoctorReport => {
  const res = resolve(options);
  const raw = (
    options.only === "upgrade" ? RUN_CHECKS.filter((fn) => UPGRADE_CHECKS.has(fn)) : RUN_CHECKS
  )
    .map((fn) => answeredCheck(fn, res))
    .filter((check): check is DoctorCheck => check !== null)
    .concat(gitAnswersRow());
  const checks = res.installer
    ? raw.map((c) =>
        c.status === "fail" && !INSTALLER_REQUIRED.has(c.id)
          ? {
              ...c,
              status: "warn" as const,
              detail: `${c.detail} (not enforced by installer)`,
            }
          : c,
      )
    : raw;

  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  const passed = checks.filter((c) => c.status === "pass" || c.status === "info").length;
  const exitCode = failed > 0 ? 1 : 0;
  const offline = !raw.some((c) => "registryProbed" in c && c.registryProbed);
  const report: DoctorReport = {
    ok: failed === 0,
    exitCode,
    offline,
    host: res.host,
    checked_at: new Date().toISOString(),
    summary: { passed, warned, failed, total: checks.length },
    checks,
    fixes: checks
      .filter((c) => c.status === "fail" && c.fix)
      .map((c) => ({ id: c.id, fix: c.fix! })),
  };

  getDiagnosticLogger()?.info(EVENT.doctor, {
    host: res.host,
    exit_code: exitCode,
    offline,
    failed: checks.filter((c) => c.status === "fail").map((c) => c.id),
    total: checks.length,
  });

  return report;
};
