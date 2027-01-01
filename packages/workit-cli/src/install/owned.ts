// The Workit-owned CLI install: `npm install --prefix <staging>` with a
// resolved Node >= 24's own npm, a rename into versions/<v>, then an atomic
// swap of the `current` link. A run killed at any point before the swap
// leaves `current` (and so the launcher) on the previous version. Installers
// may overlap: each stages under its own pid, and the move, the swap and the
// cleanup run under one lock.
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import path from "node:path";
import {
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "../admin/guarded-fs";
import { INSTALL_MARK, programOn, programTarget } from "@workit-dev/core/src/core/program-bin.mjs";
import { stateDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import { retryTransient } from "@workit-dev/core/src/store/event-log";
import { takeMoveLock } from "@workit-dev/core/src/store/folder-store";
import { CURRENT_OLD, launcherCmd, launcherScript, programLine } from "./launcher";
import { NPM_STAND_IN, resolveInstallNode, type InstallNode } from "./node";
import {
  CLI_PACKAGE_NAME,
  LAUNCHER_MARKER,
  ownedPaths,
  packageDirOf,
  packageVersion,
  realpathOr,
  versionDir,
} from "./paths";

import { programPlace } from "./program";

export type InstallRun = (
  command: string,
  args: string[],
) => Promise<{ status: number | null; stdout: string; stderr?: string }>;

export type InstallContext = {
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  node: InstallNode;
  run: InstallRun;
};

/** Staging directories are `.staging-<version>-<pid>`; a dead installer's is removed next time. */
const STAGING = ".staging-";
/** How long an installer waits for another one's swap and cleanup. */
const SWAP_LOCK = { waitMs: 60_000, staleMs: 10 * 60_000 };

const isLink = (file: string): boolean => {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Cleanup never fails an install: Windows refuses to delete a file in use, and the next run retries. */
const bestEffort = (remove: () => void): void => {
  try {
    remove();
  } catch {}
};

/** Write `file` through a temp file and a rename, so a reader never sees half a launcher. */
const writeAtomic = (file: string, content: string, mode: number): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, content, { mode });
  chmodSync(temp, mode);
  renameSync(temp, file);
};

/** True when `file` is a launcher Workit wrote (its marker line). */
export const isOwnedLauncher = (file: string): boolean => {
  try {
    return readFileSync(file, "utf8").slice(0, 400).includes(LAUNCHER_MARKER);
  } catch {
    return false;
  }
};

/** The compiled program of the current install, where it is on and was installed. */
const installedProgram = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null => {
  const file = programPlace(env, platform);
  return programOn(env, programTarget(platform)) && existsSync(file) ? file : null;
};

/** Leaves INSTALL_MARK. Without it bin/start.sh goes by the install alone. */
const markInstall = (env: NodeJS.ProcessEnv): void =>
  bestEffort(() => {
    const dir = stateDir(env);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, INSTALL_MARK), "bin/start.sh of the plugins reads this\n");
  });

/** Whether the launcher at `file` was written before the compiled program was here. */
export const lacksProgram = (file: string, env: NodeJS.ProcessEnv): boolean => {
  const program = installedProgram(env);
  return (
    program !== null && !readFileSync(file, "utf8").includes(programLine(program, process.platform))
  );
};

/**
 * Point `current` at `dir` (below versions/): a new link beside it renamed
 * over it (atomic on POSIX). Windows uses a junction, which a rename cannot
 * replace: the old one is set aside first and comes back when the new one is
 * refused. Killed between the two renames, the launcher runs the old one.
 */
const swapCurrent = (
  env: NodeJS.ProcessEnv,
  dir: string,
  platform: NodeJS.Platform = process.platform,
): void => {
  const paths = ownedPaths(env, platform);
  const temp = path.join(paths.root, `.current-${process.pid}`);
  rmSync(temp, { force: true, recursive: true });
  if (platform !== "win32") {
    symlinkSync(path.join("versions", path.basename(dir)), temp, "dir");
    renameSync(temp, paths.current);
    return;
  }
  symlinkSync(dir, temp, "junction");
  const old = path.join(paths.root, CURRENT_OLD);
  const had = isLink(paths.current);
  if (had) {
    rmSync(old, { force: true, recursive: true });
    retryTransient(() => renameSync(paths.current, old));
  }
  try {
    retryTransient(() => renameSync(temp, paths.current));
  } catch (error) {
    if (had) retryTransient(() => renameSync(old, paths.current));
    rmSync(temp, { force: true, recursive: true });
    throw error;
  }
  bestEffort(() => rmSync(old, { force: true, recursive: true }));
};

/**
 * Write the owned launcher and, on POSIX, link the PATH launcher to it. A
 * foreign file already at the PATH location (a hand-written wrapper) is left
 * alone and returned: migration backs it up first.
 */
export const writeLaunchers = (context: {
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  installNode: string;
}): { launcher: string; linked: string; foreign: string | null; dangling?: string } => {
  const platform = context.platform ?? process.platform;
  const paths = ownedPaths(context.env, platform);
  const program = installedProgram(context.env, platform);
  // On Windows no call comes to bin/start.sh.
  if (program && platform !== "win32") markInstall(context.env);
  const options = {
    root: paths.root,
    installNode: context.installNode,
    ...(program ? { program } : {}),
  };
  const content = platform === "win32" ? launcherCmd(options) : launcherScript(options);
  writeAtomic(paths.launcher, content, 0o755);
  if (paths.linked === paths.launcher) return { ...paths, foreign: null };
  let existing: ReturnType<typeof lstatSync> | null = null;
  try {
    existing = lstatSync(paths.linked);
  } catch {
    existing = null;
  }
  if (existing && !existing.isSymbolicLink() && !isOwnedLauncher(paths.linked))
    return { launcher: paths.launcher, linked: paths.linked, foreign: paths.linked };
  if (existing?.isSymbolicLink() && readlinkSync(paths.linked) === paths.launcher)
    return { launcher: paths.launcher, linked: paths.linked, foreign: null };
  if (existing?.isSymbolicLink() && !existsSync(paths.linked)) {
    // It leads nowhere: nothing runs there, and nothing of the person's own is lost.
    const dangling = readlinkSync(paths.linked);
    linkLauncher(paths.launcher, paths.linked);
    return { launcher: paths.launcher, linked: paths.linked, foreign: null, dangling };
  }
  if (existing?.isSymbolicLink() && realpathOr(paths.linked) !== realpathOr(paths.launcher))
    // A link to another workit (an npm global bin): a copy for migration to record.
    return { launcher: paths.launcher, linked: paths.linked, foreign: paths.linked };
  linkLauncher(paths.launcher, paths.linked);
  return { launcher: paths.launcher, linked: paths.linked, foreign: null };
};

/**
 * After an older CLI installed this one: it wrote its own launcher, which knows of no compiled
 * program, so the command would stay on Node until the next upgrade.
 */
export const nameProgram = (env: NodeJS.ProcessEnv): void => {
  const { launcher } = ownedPaths(env);
  if (!isOwnedLauncher(launcher) || !lacksProgram(launcher, env)) return;
  const node = resolveInstallNode(env);
  if (node) writeLaunchers({ env, installNode: node.npmCli === NPM_STAND_IN ? "" : node.node });
};

/** Replace `linked` with a link to `launcher` (a temp link renamed over it). */
export const linkLauncher = (launcher: string, linked: string): void => {
  mkdirSync(path.dirname(linked), { recursive: true });
  const temp = `${linked}.${process.pid}.link`;
  rmSync(temp, { force: true });
  symlinkSync(launcher, temp);
  renameSync(temp, linked);
};

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs as another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const listOr = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** Remove what killed installers left: a staging whose process still runs stays. */
const removeStaleStaging = (versions: string): void => {
  for (const name of listOr(versions)) {
    if (!name.startsWith(STAGING)) continue;
    const pid = Number(/-(\d+)$/.exec(name)?.[1]);
    if (pid && pid !== process.pid && processAlive(pid)) continue;
    bestEffort(() => rmSync(path.join(versions, name), { recursive: true, force: true }));
  }
};

/** Old versions beyond `keep`, and the `.old-*` directories earlier releases left. */
const pruneVersions = (versions: string, keep: string[]): void => {
  const kept = new Set(keep);
  for (const name of listOr(versions))
    if (name.startsWith(".old-") || (/^\d+\.\d+\.\d+/.test(name) && !kept.has(name)))
      bestEffort(() => rmSync(path.join(versions, name), { recursive: true, force: true }));
};

/** The last installed folder in `versions` of another version: the one before, for a hand rollback. */
const previousOf = (versions: string, version: string): string[] =>
  listOr(versions)
    .filter((name) => {
      const held = packageVersion(packageDirOf(path.join(versions, name)));
      return /^\d/.test(name) && held !== null && held !== version;
    })
    .map((name) => ({ name, at: statSync(path.join(versions, name)).mtimeMs }))
    .toSorted((a, b) => b.at - a.at)
    .map(({ name }) => name)
    .slice(0, 1);

/**
 * Make the finished `staging` current, under the swap lock. The directory
 * `current` points to (`.current-old` after a Windows swap was killed) is never
 * moved or removed: a reinstall of that version
 * goes beside it, as versions/<version>-<pid>.
 */
const activate = (
  staging: string,
  version: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string => {
  const paths = ownedPaths(env, platform);
  const live = path.basename(
    realpathOr(isLink(paths.current) ? paths.current : path.join(paths.root, CURRENT_OLD)),
  );
  const name = live === version ? `${version}-${process.pid}` : version;
  const dir = versionDir(paths.root, name);
  rmSync(dir, { recursive: true, force: true });
  retryTransient(() => renameSync(staging, dir));
  swapCurrent(env, dir, platform);
  // After a reinstall `live` is the same version: this very upgrade may still run from it.
  const again = packageVersion(packageDirOf(path.join(paths.versions, live))) === version;
  pruneVersions(paths.versions, [
    name,
    live,
    ...(again ? previousOf(paths.versions, version) : []),
  ]);
  return dir;
};

/** Whether command output reports an npm/registry 404 (tarball still propagating, #1423). */
export const isRegistryNotFound = (text: string): boolean =>
  /\bE404\b/i.test(text) ||
  /\b404\b[^\n]*(?:Not Found|\.tgz|tarball|registry|not in this registry)/i.test(text);

export type InstallResult =
  | { ok: true; dir: string; previous: string | null }
  | { ok: false; reason: string; previous: string | null; notFound?: boolean };

/**
 * Install `version` under the owned root and make it current. Fails without
 * touching `current` when npm fails, the staged package is not `version`, or
 * another installer holds the swap lock too long.
 */
export const installOwned = async (
  version: string,
  context: InstallContext,
): Promise<InstallResult> => {
  const platform = context.platform ?? process.platform;
  const paths = ownedPaths(context.env, platform);
  const previous = packageVersion(packageDirOf(paths.current));
  mkdirSync(paths.versions, { recursive: true });
  removeStaleStaging(paths.versions);
  const staging = path.join(paths.versions, `${STAGING}${version}-${process.pid}`);
  mkdirSync(staging, { recursive: true });
  // npm never empties its cache, and each version's program would leave some 45 MB there. npx has
  // just put this one in it.
  const cache = path.join(staging, ".npm");
  const ownCache =
    programOn(context.env, programTarget(platform)) && context.env.npm_command !== "exec";
  const install = await context.run(context.node.node, [
    context.node.npmCli,
    "install",
    "--prefix",
    staging,
    "--no-audit",
    "--no-fund",
    "--omit=dev",
    ...(ownCache ? ["--cache", cache] : []),
    `${CLI_PACKAGE_NAME}@${version}`,
  ]);
  rmSync(cache, { recursive: true, force: true });
  const staged = packageVersion(packageDirOf(staging));
  if (install.status !== 0 || staged !== version) {
    rmSync(staging, { recursive: true, force: true });
    const rawStderr = install.stderr ?? "";
    const tail = rawStderr.trim().split(/\r?\n/).slice(-3).join(" | ");
    const notFound = install.status !== 0 && isRegistryNotFound(rawStderr);
    return {
      ok: false,
      previous,
      ...(notFound ? { notFound: true } : {}),
      reason:
        install.status !== 0
          ? `npm install of ${CLI_PACKAGE_NAME}@${version} failed${tail ? ` (${tail})` : ""}`
          : `npm installed ${staged ?? "no package"}, not ${version}`,
    };
  }
  const release = takeMoveLock(path.join(paths.root, "install"), SWAP_LOCK);
  if (!release) {
    bestEffort(() => rmSync(staging, { recursive: true, force: true }));
    return { ok: false, previous, reason: `another workit install holds ${paths.root}` };
  }
  try {
    const replaced = packageVersion(packageDirOf(paths.current));
    return { ok: true, dir: activate(staging, version, context.env, platform), previous: replaced };
  } catch (error) {
    bestEffort(() => rmSync(staging, { recursive: true, force: true }));
    const why = error instanceof Error ? error.message : String(error);
    return { ok: false, previous, reason: `could not make ${version} current (${why})` };
  } finally {
    release();
  }
};

/** Remove a file or link, never a directory (the wrapper Workit replaces). */
export const removeFile = (file: string): void => {
  try {
    unlinkSync(file);
  } catch {
    // already gone
  }
};
