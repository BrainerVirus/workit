import { personSteps } from "@workit-dev/core/src/core/person-command";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { redactText } from "@workit-dev/core/src/forge/redact";
import { type HostId } from "../admin/detect-hosts";
import {
  hostCommand,
  hostEnv,
  runHostCommand,
  type HostInstallCommand,
} from "../admin/host-install";
import { type DoctorCheck } from "../admin/doctor";
import { type HostInstallDiff, type SetupPreview } from "../admin/setup";
import { type InstallNode } from "../install/node";
import { CLI_FIX } from "../install/path-plan";
import { type PathWorkit } from "../install/verify";
import { type Progress } from "../progress";
import { workitConfigDir } from "../update-settings";
import { CODEX_MARKETPLACE } from "./codex-marketplace";
import { type ReleaseTarget } from "./release";
import { configHome } from "./skill-roots";

/** Hosts `workit upgrade` covers. */
export const HOSTS: HostId[] = ["opencode", "codex", "claude-code", "antigravity"];
/** Hosts that load an updated plugin without a stopped boundary: OpenCode V2
 *  reloads plugins live; Claude Code and Antigravity load the new version on their next session. */
export const LIVE_HOSTS = new Set<HostId>(["opencode", "claude-code", "antigravity"]);
export const OPENCODE_PACKAGE = "@workit-dev/opencode";
export const CLAUDE_CODE_PACKAGE = "@workit-dev/claude-code";
export const ANTIGRAVITY_PACKAGE = "@workit-dev/antigravity";
export const OPENCODE_UPDATE = `opencode plugin update ${OPENCODE_PACKAGE}`;
export { CODEX_MARKETPLACE };
export { CLI_FIX };

export type Command = {
  command: string;
  args: string[];
  purpose?: string;
} & Partial<HostInstallCommand>;
export type CommandResult = {
  status: number | null;
  stdout: string;
  stderr?: string;
  /** A command that did not answer in time (a planning probe's host reads "could not check"). */
  timedOut?: boolean;
};
/** Where a command runs (OpenCode's plugin commands act on the cwd's location). */
export type RunOptions = { cwd?: string };
/**
 * `ytrack`: retiring the per-host ytrack skill copies an older Workit installed;
 * `cursor`, `pi`: removing a retired host's Workit install (./retired-hosts).
 */
export type UpgradeHost = HostId | "cli" | "permissions" | "ytrack" | "cursor" | "pi";

/** The last few lines of a command's stderr, for a failed row's reason. */
export const stderrTail = (text: string | undefined, lines = 5): string =>
  (text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-lines)
    .join(" | ");

/** The first `Error: …` line a command printed (stdout or stderr), so a reason never reads as bare stack frames. */
const errorLine = (result: CommandResult): string | undefined =>
  `${result.stdout}\n${result.stderr ?? ""}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /\bError:/.test(line));

/**
 * "`cmd args` failed (exit N)" plus the error message line and the last lines
 * of stderr and stdout, redacted like other forge output (#900): a failed row
 * always says how the command ended and what it printed last.
 */
export const failureReason = (
  command: { command: string; args: string[] },
  result: CommandResult,
): string => {
  const errors = stderrTail(result.stderr);
  const output = stderrTail(result.stdout, 3);
  const message = errorLine(result);
  const detail = [
    message && !errors.includes(message) && !output.includes(message) ? message : "",
    errors,
    output && output !== errors ? `stdout: ${output}` : "",
  ].filter(Boolean);
  const ended = result.timedOut ? "timed out" : `exit ${result.status ?? "unknown"}`;
  const text = detail.length ? redactText(detail.join(" | ")) : "no output";
  return `\`${command.command} ${command.args.join(" ")}\` failed (${ended}): ${text}`;
};
/** One process the OS lists: `ps -eo pid=,stat=,args=` (or tasklist on Windows). */
export type HostProcess = { pid: number; state: string; args: string };
/** What upgrade did for one host; the run ends with one row per host. */
export type HostOutcome = {
  host: UpgradeHost;
  status: "updated" | "current" | "skipped" | "failed" | "removed";
  reason: string;
  /** The one command that finishes this host by hand. */
  fix?: string;
  /** Extra lines under the row (the CLI's other installs and their removal commands). */
  details?: string[];
};
export type UpgradeDeps = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  run?: (command: string, args: string[], options?: RunOptions) => CommandResult;
  /** Async runner for the apply phase (test seam; defaults to `run`, else a bounded spawn). */
  runAsync?: (command: string, args: string[], options?: RunOptions) => Promise<CommandResult>;
  /** Legacy seam: hosts with an open interactive session. */
  activeHosts?: () => HostId[];
  /** Running processes (test seam; default reads `ps`; null = unreadable). */
  processes?: () => HostProcess[] | null;
  /** The one confirmation before applying (default asks on the terminal). */
  confirm?: (question: string) => Promise<boolean>;
  /** The closing verification (default: doctor's upgrade checks). */
  doctor?: (cliVersion: string) => { checks: DoctorCheck[] };
  out?: { write: (text: string) => void };
  /** Step feedback on stderr (default: none; the CLI passes a TTY spinner). */
  progress?: Progress;
  /** The per-host rows of an applied upgrade (the launch check names failed hosts). */
  onResult?: (hosts: HostOutcome[]) => void;
  /** OpenCode's plugin readiness wait (test seam; default polls every 0.5 s for 20 s). */
  opencodeReady?: {
    timeoutMs?: number;
    intervalMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  };
  /** The pause before retrying an idempotent step that failed once (test seam; default setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** The clock (test seam; default Date.now). */
  now?: () => number;
  /** `--wait`: wait for a version that is still being published (default 20 minutes, a look every 30 s). */
  wait?: { notice: (text: string) => void; timeoutMs?: number; intervalMs?: number };
  /** Tarball reachability HEAD check (test seam; default sends HTTP HEAD to dist.tarball). */
  checkTarball?: (url: string) => Promise<number | null>;
  /** How long one planning probe may run (test seam; default 20 s). */
  probeTimeoutMs?: number;
  /** The CLI version the running entry has on disk now (test seam; default reads its package.json). */
  cliOnDisk?: () => string | undefined;
  /** The CLI entry script the default re-exec starts (test seam; default the running one). */
  cliEntry?: string;
  /** Run `workit upgrade <argv>` with the newly installed CLI and extra env; its exit code,
   *  or undefined when it could not start (test seam; default spawns the same entry script). */
  /** The Node >= 24 and its npm the owned install uses (test seam; default resolves one). */
  installNode?: () => InstallNode | null;
  /** Remove the other CLI copies? (test seam; default asks y/N at a person's terminal, else no). */
  removeCopies?: (question: string) => Promise<boolean>;
  /** What the PATH-resolved `workit --version` prints (test seam; default runs it). */
  pathWorkit?: () => PathWorkit;
  /** The directories on PATH in a new terminal, null when unknown (test seam; default asks the login shell). */
  loginPath?: () => string[] | null;
  reexec?: (
    argv: string[],
    env: Record<string, string>,
  ) => number | undefined | Promise<number | undefined>;
};
export type Source = {
  host: HostId;
  selector: string;
  installedVersion?: string;
  kind: "floating" | "pinned" | "local" | "repair";
  /** Codex: registered under the old marketplace name; the upgrade re-registers it. */
  migrate?: boolean;
};
export type PlanEntry = {
  host: HostId;
  selector: string;
  /** Empty when the host resolves the version itself (Claude Code, OpenCode). */
  latest: string;
  /** OpenCode, Claude Code: the published version their own update resolves to, when the registry answered. */
  published?: string;
  commands: Command[];
  /** A registered host whose plugin files are missing: reinstall, never just update. */
  repair?: boolean;
  /** The host-only install that repairs it (Claude Code, OpenCode), and what it changes. */
  install?: { preview: SetupPreview; diff: HostInstallDiff };
  installedVersion?: string;
  fix: string;
};
export type UpgradePlan = {
  ok: boolean;
  /** Global stops: nothing is applied while one is present. */
  blocked: string[];
  /** Hosts whose state could not be read; the others still upgrade. */
  failed: HostOutcome[];
  skipped: { host: UpgradeHost; reason: string; fix?: string }[];
  entries: PlanEntry[];
  configDigests: Record<string, string>;
  /** The Workit-owned CLI install (#648): install `latest` (when `install`) and migrate `copies`. */
  cli?: {
    latest: string;
    /** The owned install root. */
    root: string;
    installed: string;
    /** The new version's entry script, which finishes the upgrade. */
    entry: string;
    /** False when the owned version is current and only migration or the launcher is left. */
    install: boolean;
    /** What is wrong with the compiled program of an install that is current: the same version again. */
    program?: string;
    /** Other installs found (`which -a` style), each migrated after a y/N at a terminal. */
    copies: string[];
  };
  migrations: { id: string; file: string; description: string }[];
  /** The one version all parts go to, and a newer one that some parts still lack (see ./release). */
  release?: ReleaseTarget;
  /** Hosts below the target whose own update would go past it: no part moves until all can. */
  waits?: HostId[];
  /** Advisories that do not block the upgrade (e.g. an OpenCode 1.x host). */
  warnings?: string[];
};

export const fixFor = (host: UpgradeHost): string =>
  host === "codex"
    ? "workit upgrade --hosts=codex"
    : host === "claude-code"
      ? personSteps([
          "claude plugin marketplace update workit",
          "claude plugin update workit@workit",
        ])
      : host === "opencode"
        ? OPENCODE_UPDATE
        : host === "antigravity"
          ? "workit upgrade --hosts=antigravity"
          : CLI_FIX;

/** Locations a real environment may set that an explicit (test) home must not inherit. */
const HOME_DERIVED = [
  "XDG_DATA_HOME",
  "XDG_BIN_HOME",
  "XDG_STATE_HOME",
  "WORKIT_STATE_DIR",
  "WORKIT_INSTALL_ROOT",
  "WORKIT_BIN_DIR",
  "WORKIT_NODE",
  "WORKIT_ANTIGRAVITY_DIR",
  "FNM_DIR",
  "NVM_DIR",
  "NVM_HOME",
  "VOLTA_HOME",
  "MISE_DATA_DIR",
  "ASDF_DATA_DIR",
];

export const upgradePaths = (deps: UpgradeDeps) => {
  const home = deps.home ?? deps.env?.HOME ?? os.homedir();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(deps.home || deps.env?.HOME
      ? {
          HOME: home,
          CODEX_HOME: path.join(home, ".codex"),
          CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
          GEMINI_HOME: path.join(home, ".gemini"),
          T3_USERDATA_DIR: path.join(home, ".t3", "userdata"),
          PI_CODING_AGENT_DIR: path.join(home, ".pi/agent"),
          XDG_CONFIG_HOME: path.join(home, ".config"),
          WORKIT_CONFIG: undefined,
          WORKIT_CONFIG_DIR: undefined,
          // An explicit home also isolates the owned install and every
          // version-manager prefix the CLI migration would look into.
          ...Object.fromEntries(HOME_DERIVED.map((name) => [name, undefined])),
        }
      : {}),
    ...deps.env,
    HOME: home,
  };
  const xdg = configHome(home, env);
  const codexHome = env.CODEX_HOME ?? path.join(home, ".codex");
  return {
    home,
    env,
    configDir: workitConfigDir(env),
    opencodeConfig: path.join(xdg, "opencode/opencode.json"),
    piSettings: path.join(env.PI_CODING_AGENT_DIR ?? path.join(home, ".pi/agent"), "settings.json"),
    codexHome,
    codexConfig: path.join(codexHome, "config.toml"),
    cursorRoot: path.join(home, ".cursor/plugins/local/workit"),
  };
};

export const object = (file: string): Record<string, any> | null => {
  if (!existsSync(file)) return null;
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON; use the native host to inspect JSONC settings`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error(`${file} is not a configuration object`);
  return data as Record<string, any>;
};
export const objectOrNull = (file: string): Record<string, any> | null => {
  try {
    return object(file);
  } catch {
    return null;
  }
};
export const digest = (file: string): string =>
  existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : "missing";
export const runner = (deps: UpgradeDeps) =>
  deps.run ??
  ((command: string, args: string[], options?: RunOptions): CommandResult => {
    const { home, env } = upgradePaths(deps);
    let step: HostInstallCommand;
    try {
      step = hostCommand(command, args, { home, env, cwd: options?.cwd });
    } catch (error) {
      return { status: 1, stdout: "", stderr: errorText(error) };
    }
    const result = runHostCommand(step, { home, env });
    return { status: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  });

const COMMAND_TIMEOUT_MS = 60_000;

/**
 * The apply phase's runner: same result shape and the same 60 s bound as the
 * sync one, but a spawn, so the progress spinner keeps ticking while npm or a
 * host CLI works.
 */
export const asyncRunner = (
  deps: UpgradeDeps,
  timeoutMs = COMMAND_TIMEOUT_MS,
): ((command: string, args: string[], options?: RunOptions) => Promise<CommandResult>) => {
  if (deps.runAsync) return deps.runAsync;
  const injected = deps.run;
  if (injected) return async (command, args, options) => injected(command, args, options);
  return (command, args, options) => {
    const { home, env } = upgradePaths(deps);
    let step: HostInstallCommand;
    try {
      step = hostCommand(command, args, { home, env, cwd: options?.cwd });
    } catch (error) {
      return Promise.resolve({ status: 1, stdout: "", stderr: errorText(error) });
    }
    if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(step.command))
      return Promise.resolve({
        status: 1,
        stdout: "",
        stderr: `Cannot safely execute batch shim ${step.command}`,
      });
    return new Promise<CommandResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (status: number | null, timedOut = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(step.command, step.args, {
          cwd: step.cwd,
          env: hostEnv(home, env),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          shell: false,
        });
      } catch (error) {
        resolve({ status: 1, stdout: "", stderr: errorText(error) });
        return;
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(1, true);
      }, timeoutMs);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => (stdout += chunk));
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-4000)));
      child.on("error", (error) => {
        stderr += error.message;
        finish(1);
      });
      child.on("close", (code) => finish(code ?? 1));
    });
  };
};

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "installed source could not be read";
}

export const versionAtLeast = (installed: string, latest: string): boolean => {
  if (!/^\d+\.\d+\.\d+$/.test(installed)) return false;
  const current = installed.split(".").map(Number);
  const target = latest.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    if (current[index] !== target[index]) return current[index] > target[index];
  }
  return true;
};

/** The x.y.z of a version, a prerelease's included. */
export const baseVersion = (version: string): string => /^\d+\.\d+\.\d+/.exec(version)?.[0] ?? "";

/** Whether going from `installed` to `other` would go back (4.1.0-beta.1 is past 4.0.0, not past 4.1.0). */
export const isPast = (installed: string, other: string): boolean => {
  const [from, to] = [baseVersion(installed), baseVersion(other)];
  return from !== "" && to !== "" && from !== to && versionAtLeast(from, to);
};

export const registryVersion = (
  run: ReturnType<typeof runner>,
  name: string,
): string | undefined => {
  const latest = run("npm", ["view", name, "version"]);
  const version = latest.stdout.trim();
  return latest.status === 0 && /^\d+\.\d+\.\d+$/.test(version) ? version : undefined;
};
