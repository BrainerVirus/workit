import fs, { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { retryTransient } from "../store/event-log";
import { takeMoveLock } from "../store/folder-store";
import { testRunWriteRefusal } from "./account-home";
import { configDir as workitConfigDir } from "./workit-paths.mjs";
import { giveOwner } from "./safe-write";
import type { Logger } from "./logger";
import type { CommitFlavorPreset } from "./commit-flavors";

// Optional diagnostic seam: adapters install their host logger so config
// provenance events land in the same sanitized log stream.
let diagnosticLogger: Logger | undefined;
export const setDiagnosticLogger = (logger: Logger | undefined): void => {
  diagnosticLogger = logger;
};
export const getDiagnosticLogger = (): Logger | undefined => diagnosticLogger;

export type BranchPreset = "gitflow" | "github-flow" | "trunk-based" | "custom";

export type ToolkitConfig = {
  locale: string;
  localeOptions: string[];
  branchPolicy: {
    preset: BranchPreset;
    allowed: string[];
    protected: string[];
  };
  commitPolicy: { preset: CommitFlavorPreset; pattern?: string };
  /** How an interactive launch handles a newer release (default `prompt`). */
  updates?: UpdatesMode;
  /** Whether the catch-up shows by itself when the person is back (default `auto`). */
  catchUp?: CatchUpMode;
  /** Whether what the person asks for is taken down (default `off`; docs/specs/requests.md). */
  requests?: RequestsMode;
  /** The small model that reads for it, by provider id. */
  requestsModels?: Record<string, string>;
  /** Nested subagent delegation settings (default maxDepth 2; opt out with 1). */
  delegation?: DelegationConfig;
  /** Optional cross-machine anonymous counter sync settings (`workit stats sync --setup`). */
  telemetry?: TelemetryConfig;
};

/** Optional cross-machine anonymous counter sync settings (off when unset). */
export type TelemetryConfig = {
  /** Local folder destination (`dir:<path>`). */
  dir?: string;
  /** GitHub repository destination (`<owner>/<repo>`). */
  github?: string;
  /** Required GitHub login when syncing to `github`. */
  account?: string;
};

const nonBlankString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const parseTelemetry = (value: unknown): TelemetryConfig | null => {
  if (!isConfigObject(value)) return null;
  const raw = value as { dir?: unknown; github?: unknown; account?: unknown };
  const dir = nonBlankString(raw.dir);
  const github = nonBlankString(raw.github);
  const account = nonBlankString(raw.account);
  if (!dir && !github && !account) return null;
  return {
    ...(dir ? { dir } : {}),
    ...(github ? { github } : {}),
    ...(account ? { account } : {}),
  };
};

/** Maximum subagent delegation depth: 2 (default, read-only helper) or 1 (opt-out). */
export type DelegationMaxDepth = 1 | 2;
type DelegationConfig = { maxDepth?: DelegationMaxDepth };
const isDelegationMaxDepth = (value: unknown): value is DelegationMaxDepth =>
  value === 1 || value === 2;
const parseDelegation = (value: unknown): DelegationConfig | null => {
  if (!isConfigObject(value)) return null;
  const { maxDepth } = value as { maxDepth?: unknown };
  return isDelegationMaxDepth(maxDepth) ? { maxDepth } : null;
};

/** `silent`: a small model takes down what the person asks for, and only `workit requests` shows it. */
export type RequestsMode = "off" | "silent";
export const REQUESTS_MODES = ["off", "silent"] as const satisfies readonly RequestsMode[];
const isRequestsMode = (value: unknown): value is RequestsMode =>
  REQUESTS_MODES.includes(value as RequestsMode);
const modelsByProvider = (value: unknown): Record<string, string> | null =>
  isConfigObject(value)
    ? Object.fromEntries(
        Object.entries(value as object).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
        ),
      )
    : null;

/** `auto`: at the first message after 30 minutes away with 20 of work, a result or a question; `off`: never. */
export type CatchUpMode = "auto" | "off";
export const CATCH_UP_MODES = ["auto", "off"] as const satisfies readonly CatchUpMode[];
export const isCatchUpMode = (value: unknown): value is CatchUpMode =>
  CATCH_UP_MODES.includes(value as CatchUpMode);

/** `prompt` asks on an interactive launch, `auto` upgrades without asking, `off` never checks. */
export type UpdatesMode = "prompt" | "auto" | "off";
export const UPDATES_MODES: readonly UpdatesMode[] = ["prompt", "auto", "off"];
export const isUpdatesMode = (value: unknown): value is UpdatesMode =>
  UPDATES_MODES.includes(value as UpdatesMode);

export const PRESETS: Record<BranchPreset, { allowed: string[]; protected: string[] }> = {
  gitflow: {
    allowed: ["feature/*", "bugfix/*", "hotfix/*", "release/*"],
    protected: ["main", "develop", "master", "prod", "production"],
  },
  "github-flow": { allowed: ["*"], protected: ["main"] },
  "trunk-based": { allowed: ["*"], protected: ["main"] },
  custom: { allowed: [], protected: [] },
};

// RL-02: one shared preset merge helper. Changing the preset resets every
// derived policy field from PRESETS; only `custom` carries explicit values
// (falling back to the current policy when none are given).
export const mergePreset = (
  preset: BranchPreset,
  input: { allowed?: string[]; protectedNames?: string[] } = {},
  current: { branchPolicy: ToolkitConfig["branchPolicy"] } = {
    branchPolicy: { preset, allowed: [], protected: [] },
  },
): ToolkitConfig["branchPolicy"] => {
  const defs = PRESETS[preset];
  return {
    preset,
    allowed:
      preset === "custom" ? (input.allowed ?? current.branchPolicy.allowed) : [...defs.allowed],
    protected:
      preset === "custom"
        ? (input.protectedNames ?? current.branchPolicy.protected)
        : [...defs.protected],
  };
};

/** Workit's config dir for this process (core/workit-paths.mjs). */
export const resolveConfigDir = (): string => workitConfigDir(process.env);

/** The path of a file in the config dir Workit reads, for every hint that names one. */
export const configFilePath = (name: string): string => path.join(resolveConfigDir(), name);

export const configDir = (): string => resolveConfigDir();

// Region subtags: 2-letter ISO 3166 alpha-2 or 3-digit UN M.49 (es-419 =
// Latinoamérica), per BCP-47 well-formedness for the tags this toolkit stores.
export const LOCALE_RE = /^[a-z]{2,3}(-(?:[A-Z]{2}|[0-9]{3}))?$/;

const DEFAULTS: ToolkitConfig = {
  locale: "en",
  localeOptions: ["en", "es-CL", "es-MX", "es-AR", "pt-BR"],
  branchPolicy: {
    preset: "gitflow",
    allowed: [...PRESETS.gitflow.allowed],
    protected: [...PRESETS.gitflow.protected],
  },
  commitPolicy: { preset: "conventional" },
};

// Configs whose branch policy nobody chose (no config.json, or one without a
// valid branchPolicy.preset). For them the repository's own branches pick the
// preset (resolveBranchPolicy's `repoPreset`), so a main-only repository is
// not held to gitflow's `develop`.
const unchosenBranchPolicy = new WeakSet<ToolkitConfig>([DEFAULTS]);

const readSafe = (p: string): string | null => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

// RL-01: typed reader contract. Every config reader distinguishes missing from
// valid from malformed and reports the exact file path; risky consumers stop on
// malformed instead of silently falling back to defaults.
export type ReaderStatus = "missing" | "valid" | "malformed";

export type ReaderResult<T> = {
  status: ReaderStatus;
  path: string;
  config?: T;
  error?: string;
};

// AR-07/CA-37: the one shared fail-closed shape rule for every object-config
// reader (config, setup-state, workspaces, doctor). A parseable non-object
// (null, scalar, array) is malformed, never defaults.
export const isConfigObject = (value: unknown): boolean =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const parseConfigResult = (raw: string | null, file: string): ReaderResult<ToolkitConfig> => {
  if (raw === null) return { status: "missing", path: file };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      status: "malformed",
      path: file,
      error: `${file} is not valid JSON`,
    };
  }
  if (!isConfigObject(parsed)) {
    return {
      status: "malformed",
      path: file,
      error: `${file} is not a JSON object`,
    };
  }
  // Only known keys are read: legacy fields such as the removed global
  // `timezone` are tolerated and ignored, never an error.
  const input = parsed as Partial<ToolkitConfig>;
  const locale = LOCALE_RE.test(String(input.locale ?? ""))
    ? (input.locale as string)
    : DEFAULTS.locale;
  const preset = (
    Object.hasOwn(PRESETS, input.branchPolicy?.preset as string)
      ? input.branchPolicy?.preset
      : "gitflow"
  ) as BranchPreset;
  const commitPreset = (
    COMMIT_PRESETS.includes(String(input.commitPolicy?.preset ?? ""))
      ? input.commitPolicy?.preset
      : "conventional"
  ) as CommitFlavorPreset;
  const models = modelsByProvider(input.requestsModels);
  const delegation = parseDelegation(input.delegation);
  const telemetry = parseTelemetry(input.telemetry);
  const config: ToolkitConfig = {
    locale,
    localeOptions: Array.isArray(input.localeOptions)
      ? input.localeOptions
      : DEFAULTS.localeOptions,
    // RL-02/CA-23: the persisted preset is authoritative; derived allowed /
    // protected fields always reset from PRESETS via the one shared merge.
    branchPolicy: mergePreset(
      preset,
      {
        allowed: Array.isArray(input.branchPolicy?.allowed)
          ? input.branchPolicy.allowed
          : undefined,
        protectedNames: Array.isArray(input.branchPolicy?.protected)
          ? input.branchPolicy.protected
          : undefined,
      },
      DEFAULTS,
    ),
    commitPolicy: {
      preset: commitPreset,
      ...(typeof input.commitPolicy?.pattern === "string"
        ? { pattern: input.commitPolicy.pattern }
        : {}),
    },
    ...(isUpdatesMode(input.updates) ? { updates: input.updates } : {}),
    ...(isCatchUpMode(input.catchUp) ? { catchUp: input.catchUp } : {}),
    ...(isRequestsMode(input.requests) ? { requests: input.requests } : {}),
    ...(models ? { requestsModels: models } : {}),
    ...(delegation ? { delegation } : {}),
    ...(telemetry ? { telemetry } : {}),
  };
  if (!Object.hasOwn(PRESETS, input.branchPolicy?.preset as string))
    unchosenBranchPolicy.add(config);
  return { status: "valid", path: file, config };
};

export const readConfigTyped = (dir?: string): ReaderResult<ToolkitConfig> => {
  const file = path.join(dir ?? configDir(), "config.json");
  return parseConfigResult(readSafe(file), file);
};

// RL-01: no silent fallback on malformed config — every consumer gets an
// exact-path diagnostic instead of defaults. Missing config still defaults.
export const readConfig = (): ToolkitConfig => {
  const result = readConfigTyped();
  if (result.status === "malformed") throw new Error(result.error);
  return result.config ?? DEFAULTS;
};

export const readConfigFromDir = (dir: string): ToolkitConfig => {
  const result = readConfigTyped(dir);
  if (result.status === "malformed") throw new Error(result.error);
  return result.config ?? DEFAULTS;
};

export type ConfigInput = {
  locale?: string;
  localeOptions?: string[];
  preset?: BranchPreset;
  allowed?: string[];
  protectedNames?: string[];
  commitPolicy?: ToolkitConfig["commitPolicy"];
};

// RL-02: the single authoritative ToolkitConfig merge. The CLI and OpenCode
// adapters both route their `config` writes through this so a preset switch
// resets every derived policy field identically everywhere.
export const mergeConfigValues = (input: ConfigInput, current: ToolkitConfig): ToolkitConfig => {
  const merged: ToolkitConfig = {
    locale: input.locale ?? current.locale,
    localeOptions: input.localeOptions ?? current.localeOptions,
    branchPolicy: mergePreset(input.preset ?? current.branchPolicy.preset, input, current),
    commitPolicy: input.commitPolicy ?? current.commitPolicy,
    // Set only by `workit upgrade --set-updates`; every other write keeps it.
    ...(current.updates ? { updates: current.updates } : {}),
    // Set only by `workit catch-up --set`.
    ...(current.catchUp ? { catchUp: current.catchUp } : {}),
    // Set only by hand.
    ...(current.requests ? { requests: current.requests } : {}),
    ...(current.requestsModels ? { requestsModels: current.requestsModels } : {}),
    ...(current.delegation ? { delegation: current.delegation } : {}),
    ...(current.telemetry ? { telemetry: current.telemetry } : {}),
  };
  mergedFrom.set(merged, input);
  return merged;
};
/** What a merged config changed, so writeConfig merges it again into the file as it is by then. */
const mergedFrom = new WeakMap<ToolkitConfig, ConfigInput>();

/**
 * A config write holds the lock for milliseconds, so one this old belongs to a
 * dead writer whose pid cannot tell (reused, or killed before it was written);
 * a dead pid is taken over at once.
 */
const CONFIG_LOCK = { waitMs: 5_000, staleMs: 3_000 };

export type OpenConfigFile = {
  /** The file as it is under the lock; null when missing. */
  raw: string | null;
  /** Replace the file whole, copying the old one to `backup` first. */
  write: (content: string, backup?: string) => void;
};

/** The file a config path names: a link (into a dotfiles folder) stays a link, its target made if missing. */
const linkedFile = (file: string): string => {
  try {
    return fs.realpathSync(file);
  } catch {
    let target = file;
    try {
      for (let links = 0; links < 40; links += 1)
        target = path.resolve(path.dirname(target), fs.readlinkSync(target));
    } catch {}
    return target;
  }
};

const readOnlyFolder = (dir: string): boolean => {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return false;
  } catch {
    return true;
  }
};

const rawOrNull = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/** Remove the temp files of writers killed before their rename; a live writer's stays. */
const sweepTemps = (target: string): void => {
  const [dir, base] = [path.dirname(target), `${path.basename(target)}.`];
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(base)) continue;
    const pid = Number(/^(\d+)\.tmp$/u.exec(name.slice(base.length))?.[1] ?? 0);
    if (!pid) continue;
    try {
      if (pid !== process.pid) process.kill(pid, 0);
      else fs.rmSync(path.join(dir, name), { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        fs.rmSync(path.join(dir, name), { force: true });
    }
  }
};

/** Why a host's own config file must not be replaced: its user made it read-only. Else null. */
export const readOnlyRefusal = (file: string): string | null => {
  if (!existsSync(file)) return null;
  try {
    fs.accessSync(file, fs.constants.W_OK);
    return null;
  } catch {
    return `${file} is read-only; make it writable, then run again`;
  }
};

const isDirectory = (file: string): boolean =>
  fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * The one way Workit changes a config file of its own (config.json,
 * workspaces.json): `edit` reads and writes it under the file's lock, so two
 * writers never lose each other's change; readers take no lock and always see
 * a whole file. The mode, owner and group stay (giveOwner says what is done
 * where the system refuses that). A writer that takes no lock (an editor) is noticed by its
 * bytes, and the write is refused. Throws when it cannot write.
 *
 * A file that cannot be replaced (a bind mount, a read-only folder) is written
 * in place after the same compare; in a read-only folder there is no lock.
 */
export const editConfigFile = <T>(file: string, edit: (open: OpenConfigFile) => T): T => {
  const refused = testRunWriteRefusal(file);
  if (refused) throw new Error(refused);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const target = linkedFile(file);
  // Workit's locks are files, taken over when stale; a directory is someone else's.
  if (isDirectory(`${target}.lock`))
    throw new Error(`${target}.lock is a directory Workit did not make; remove it, then run again`);
  const release = takeMoveLock(target, CONFIG_LOCK);
  const inPlace = !release && readOnlyFolder(path.dirname(target));
  if (!release && !inPlace)
    throw new Error(`cannot lock ${file} (another write is running); run it again`);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    if (!inPlace) sweepTemps(target);
    const raw = rawOrNull(target);
    return edit({
      raw,
      write: (content, backup) => {
        const unchanged = () => {
          if (rawOrNull(target) !== raw)
            throw new Error(`${file} changed during this write; run it again`);
        };
        const old = raw === null ? null : fs.statSync(target);
        let mode = old ? old.mode & 0o777 : 0o666 & ~process.umask();
        if (!inPlace) {
          // The owner's alone until it is in place: a kill leaves it, and it can hold secrets.
          const fd = fs.openSync(temp, "w", mode & 0o600);
          try {
            fs.writeFileSync(fd, content, "utf8");
            if (old) mode = giveOwner(fd, old);
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        }
        if (backup && raw !== null) fs.copyFileSync(target, backup);
        unchanged();
        if (!inPlace)
          try {
            retryTransient(() => fs.renameSync(temp, target));
            fs.chmodSync(target, mode);
            return;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
            unchanged();
          }
        fs.writeFileSync(target, content, "utf8");
      },
    });
  } finally {
    if (!inPlace) fs.rmSync(temp, { force: true });
    release?.();
  }
};

/**
 * Every key config.json may have, as its schema says (core/config-schemas.ts; a
 * test holds both equal): a rewrite keeps each one it does not set.
 */
export const CONFIG_KEYS = [
  "$schema",
  "locale",
  "localeOptions",
  "branchPolicy",
  "commitPolicy",
  "updates",
  "catchUp",
  "breaks",
  "breaksSetAt",
  "secretField",
  "requests",
  "requestsModels",
  "idleServers",
  "delegation",
  "telemetry",
] as const;

/** What `raw` has of CONFIG_KEYS, in that order; nothing of a file that cannot be read. */
const knownKeys = (raw: string | null): Record<string, unknown> => {
  let data: unknown;
  try {
    data = JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
  if (!isConfigObject(data)) return {};
  const file = data as Record<string, unknown>;
  return Object.fromEntries(CONFIG_KEYS.flatMap((key) => (key in file ? [[key, file[key]]] : [])));
};

/** A rewrite keeps the file's `"$schema"` first (setup writes it; core/config-schemas.ts). */
export const writeConfig = (config: ToolkitConfig): void => {
  const file = path.join(configDir(), "config.json");
  editConfigFile(file, ({ raw, write }) => {
    const input = mergedFrom.get(config);
    let next = config;
    if (input) {
      const current = parseConfigResult(raw, file);
      if (current.status === "malformed") throw new Error(current.error);
      next = mergeConfigValues(input, current.config ?? DEFAULTS);
    }
    const document = { ...knownKeys(raw), ...next };
    write(JSON.stringify(document, null, 2) + "\n");
  });
};

/** The `catchUp` setting; `auto` when it is missing or cannot be read. */
export const catchUpMode = (): CatchUpMode => readConfigTyped().config?.catchUp ?? "auto";

/** The configured nested delegation max depth; 2 when unset or unreadable (opt out with 1). */
export const delegationMaxDepth = (dir?: string): DelegationMaxDepth =>
  readConfigTyped(dir).config?.delegation?.maxDepth ?? 2;

/** The configured cross-machine telemetry destination; null when unset or unreadable. */
export const readTelemetryConfig = (env: NodeJS.ProcessEnv = process.env): TelemetryConfig | null =>
  readConfigTyped(workitConfigDir(env)).config?.telemetry ?? null;

/** Persist `telemetry` in config.json, keeping every other key; throws when it cannot. */
export const writeTelemetryConfig = (
  telemetry: TelemetryConfig,
  env: NodeJS.ProcessEnv = process.env,
): void => {
  const file = path.join(workitConfigDir(env), "config.json");
  editConfigFile(file, ({ raw, write }) => {
    const { status, error } = parseConfigResult(raw, file);
    if (status === "malformed") throw new Error(error);
    const data = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    write(JSON.stringify({ ...data, telemetry }, null, 2) + "\n");
  });
};

/** The `requests` setting and its models; off when it is missing or cannot be read. */
export const requestsSetting = (
  dir?: string,
): { mode: RequestsMode; models: Record<string, string> } => {
  const { config } = readConfigTyped(dir);
  return { mode: config?.requests ?? "off", models: config?.requestsModels ?? {} };
};

/**
 * What config.json itself says of `requests`: `off` only in that word, `unset`
 * without the file or the key, `damaged` when it cannot be read. What was kept is
 * erased for `off` alone.
 */
export const requestsSaid = (dir?: string): "off" | "unset" | "damaged" | "other" => {
  const file = path.join(dir ?? configDir(), "config.json");
  if (!existsSync(file)) return "unset";
  try {
    const data: unknown = JSON.parse(readSafe(file) ?? "");
    if (!isConfigObject(data)) return "damaged";
    const { requests: said } = data as { requests?: unknown };
    return said === undefined ? "unset" : said === "off" ? "off" : "other";
  } catch {
    return "damaged";
  }
};

/** Set `catchUp` in config.json, keeping every other key; throws when it cannot. */
export const writeCatchUpMode = (mode: CatchUpMode): void => {
  const file = path.join(configDir(), "config.json");
  editConfigFile(file, ({ raw, write }) => {
    const { status, error } = parseConfigResult(raw, file);
    if (status === "malformed") throw new Error(error);
    const data = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    write(JSON.stringify({ ...data, catchUp: mode }, null, 2) + "\n");
  });
};

// Configuration provenance for startup diagnostics: where config.json came from
// and whether it parsed. Only paths + a malformed flag — never the file body.
export const describeConfigSource = (
  dir: string = resolveConfigDir(),
): { source: string; config_dir: string; malformed: boolean } => {
  const file = path.join(dir, "config.json");
  if (!existsSync(file)) return { source: "defaults", config_dir: dir, malformed: false };
  const raw = readSafe(file);
  if (raw === null) return { source: "unreadable", config_dir: dir, malformed: true };
  try {
    const parsed = JSON.parse(raw);
    if (!isConfigObject(parsed)) {
      return { source: "defaults", config_dir: dir, malformed: true };
    }
    return { source: "file", config_dir: dir, malformed: false };
  } catch {
    return { source: "defaults", config_dir: dir, malformed: true };
  }
};

/** The global vcs.json path (WORKIT_VCS_CONFIG overrides it). */
export const vcsConfigPath = (): string =>
  process.env.WORKIT_VCS_CONFIG ?? path.join(configDir(), "vcs.json");

/** An allowed-branch glob (`feature/*`) as a case-insensitive whole-name RegExp. */
export const branchGlobPattern = (glob: string): RegExp =>
  new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");

export const resolveBranchPolicy = (
  config: ToolkitConfig,
  workspace?: { branchPolicy?: Record<string, any> } | null,
  /** The preset the repository's branches imply (core/branch-policy.ts repoBranchPreset). */
  repoPreset?: () => BranchPreset | null,
): {
  preset: BranchPreset;
  allowed: RegExp[];
  protected: Set<string>;
  integration: "pr" | "merge";
  defaultTargetBranch: string;
  /** No policy was configured; the repository's branches chose the preset. */
  detected: boolean;
} => {
  const wp = workspace?.branchPolicy ?? {};
  // An invalid workspace preset (e.g. a typo) falls back to the global preset,
  // preserving resolution order workspace > global > preset, instead of
  // crashing on PRESETS[preset] (mirrors parseConfigResult's Object.hasOwn).
  const workspacePreset = Object.hasOwn(PRESETS, wp.preset);
  // With no policy chosen anywhere, the repository's branches pick the preset
  // (M10); the gitflow protected names stay protected regardless.
  const detected =
    !workspacePreset && unchosenBranchPolicy.has(config) ? (repoPreset?.() ?? null) : null;
  const preset = (
    workspacePreset ? wp.preset : (detected ?? config.branchPolicy?.preset ?? "gitflow")
  ) as BranchPreset;
  // RL-02: the preset is authoritative — allowed/protected re-derive from the
  // workspace's own values or the preset table, never the global config's, and
  // the current config remains the `custom` fallback when no values are given.
  const merged = mergePreset(
    preset,
    {
      allowed: wp.allowed,
      protectedNames: wp.protected,
    },
    config,
  );
  const allowed = merged.allowed.map(branchGlobPattern);
  return {
    preset,
    allowed,
    protected: new Set(
      [...merged.protected, ...(detected ? PRESETS.gitflow.protected : [])].map((p) =>
        p.toLowerCase(),
      ),
    ),
    integration: wp.integration === "merge" ? "merge" : "pr",
    // CA-05: preset-aware default target when vcs.defaultTargetBranch is unset.
    defaultTargetBranch:
      preset === "github-flow" ? "main" : preset === "trunk-based" ? "master" : "develop",
    detected: detected !== null,
  };
};

export const COMMIT_PRESETS: readonly string[] = [
  "conventional",
  "gitmoji",
  "ticket-prefix",
  "freeform",
  "custom",
  "auto",
];

/** Workspace commitPolicy override wins, else global — mirrors
 * resolveBranchPolicy's workspace > global order, including the invalid-preset
 * fallback instead of a crash. */
export const resolveCommitPolicy = (
  config: ToolkitConfig,
  workspace?: { commitPolicy?: Record<string, any> } | null,
): { preset: CommitFlavorPreset; pattern?: string } => {
  const wp = workspace?.commitPolicy ?? {};
  if (COMMIT_PRESETS.includes(String(wp.preset ?? ""))) {
    return {
      preset: wp.preset as CommitFlavorPreset,
      ...(typeof wp.pattern === "string" ? { pattern: wp.pattern } : {}),
    };
  }
  return config.commitPolicy ?? { preset: "conventional" };
};
