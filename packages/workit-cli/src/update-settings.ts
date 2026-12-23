// The `updates` setting and the launch-check cache. Local files only, so
// doctor reads them without the launch check's prompt, styles and runners.
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "./admin/guarded-fs";
import { stateDir } from "@workit-dev/core/src/core/heavy-words";
import { configDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import { isConfigObject, isUpdatesMode, type UpdatesMode } from "@workit-dev/core/src/core/config";
import { retryTransient } from "@workit-dev/core/src/store/event-log";
import { takeMoveLock } from "@workit-dev/core/src/store/folder-store";

/** Workit's global config dir, resolved the way `workit upgrade` resolves it. */
export const workitConfigDir = (env: NodeJS.ProcessEnv): string => configDir(env);

/** The package a cache answer is about; a cache for another (or no) package is ignored. */
const UPDATE_CACHE_PACKAGE = "@workit-dev/cli";

export type UpdateCache = {
  /** The package `latest` was looked up for. */
  package?: string;
  /** When the registry was last asked (a failed lookup counts: offline stays quiet). */
  checkedAt?: number;
  /** The newest published CLI version, when the last lookup succeeded. */
  latest?: string;
  /** "Never for this version": silent until a newer one is published. */
  skipped?: string;
  /** "Skip for now": silent until the TTL passes. */
  snoozedAt?: number;
};

const cacheFile = (env: NodeJS.ProcessEnv, dir = stateDir(env)): string =>
  path.join(dir, "update-check.json");

/** The cache, or {} when missing or unreadable; `dir` overrides Workit state (doctor's). */
export const readUpdateCache = (env: NodeJS.ProcessEnv, dir?: string): UpdateCache => {
  try {
    const data: unknown = JSON.parse(readFileSync(cacheFile(env, dir), "utf8"));
    if (!isConfigObject(data)) return {};
    return (data as UpdateCache).package === UPDATE_CACHE_PACKAGE ? (data as UpdateCache) : {};
  } catch {
    return {};
  }
};

/** Best effort: an unwritable state dir only means the check repeats. */
export const writeUpdateCache = (env: NodeJS.ProcessEnv, cache: UpdateCache): void => {
  try {
    const file = cacheFile(env);
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ ...cache, package: UPDATE_CACHE_PACKAGE }) + "\n", "utf8");
    renameSync(temp, file);
  } catch {
    // silent by design
  }
};

const configFile = (env: NodeJS.ProcessEnv, dir = workitConfigDir(env)): string =>
  path.join(dir, "config.json");

/** The global `updates` setting; a missing, malformed or unknown value is `prompt`. */
export const readUpdatesMode = (env: NodeJS.ProcessEnv, dir?: string): UpdatesMode => {
  try {
    const data = JSON.parse(readFileSync(configFile(env, dir), "utf8")) as {
      updates?: unknown;
    };
    return isConfigObject(data) && isUpdatesMode(data.updates) ? data.updates : "prompt";
  } catch {
    return "prompt";
  }
};

const readOrNull = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/** The file a config path names: a link into a dotfiles folder stays a link. */
const linkedFile = (file: string): string => {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
};

/**
 * Set `updates` in config.json, keeping every other key. Returns an error text
 * or null. The file is replaced whole, under a lock; a writer that takes no
 * lock is noticed by its bytes, and then this write is refused.
 */
export const writeUpdatesMode = (env: NodeJS.ProcessEnv, mode: UpdatesMode): string | null => {
  const file = configFile(env);
  let release: (() => void) | null = null;
  let temp: string | null = null;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const target = linkedFile(file);
    release = takeMoveLock(target, { waitMs: 2_000 });
    if (!release)
      return `cannot lock ${file} (another write is running, or its folder is read-only); run it again`;
    const raw = readOrNull(target);
    let data: unknown = {};
    try {
      if (raw !== null) data = JSON.parse(raw);
    } catch {
      return `${file} is not valid JSON`;
    }
    if (!isConfigObject(data)) return `${file} is not a JSON object`;
    const next = JSON.stringify({ ...(data as object), updates: mode }, null, 2) + "\n";
    temp = `${target}.${process.pid}.tmp`;
    const permissions = raw === null ? undefined : statSync(target).mode & 0o777;
    writeFileSync(temp, next, { encoding: "utf8", mode: permissions });
    if (readOrNull(target) !== raw) return `${file} changed during this write; run it again`;
    const from = temp;
    retryTransient(() => renameSync(from, target));
    temp = null;
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : `cannot write ${file}`;
  } finally {
    if (temp) rmSync(temp, { force: true });
    release?.();
  }
};

/**
 * The CLI version in the package.json of `script`'s package, as it is on disk
 * now. npm's `bin/workit` is a symlink and Node keeps it in argv[1], so the
 * search starts from the real file.
 */
export const cliVersionOnDisk = (script = process.argv[1]): string | undefined => {
  if (!script) return undefined;
  let real = script;
  try {
    real = realpathSync(script);
  } catch {
    // a missing script has no package to read; the search below finds none
  }
  let dir = path.dirname(real);
  for (let depth = 0; depth < 4; depth += 1, dir = path.dirname(dir)) {
    try {
      const found = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (found.name === "@workit-dev/cli" && typeof found.version === "string")
        return found.version;
    } catch {
      // not here; look one level up
    }
  }
  return undefined;
};
