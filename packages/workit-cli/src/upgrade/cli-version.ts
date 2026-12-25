// Which CLI is installed here, whichever way it was installed.
import { isEphemeralCachePath } from "@workit-dev/core/src/core/runtime-identity";
import cliPackage from "../../package.json" with { type: "json" };
import { npmPackageOfFile } from "../install/discover";
import { migrationCopies } from "../install/migrate";
import { ownedVersion, packageVersion, realpathOr } from "../install/paths";
import { baseVersion, isPast, upgradePaths, type UpgradeDeps } from "./shared";

/** The package whose entry script runs now, or null for a local checkout. */
const runningPackage = (deps: UpgradeDeps): { version: string; kept: boolean } | null => {
  const script = deps.cliEntry ?? process.argv[1];
  if (!script || !/[\\/]node_modules[\\/]@workit-dev[\\/]cli[\\/]/.test(realpathOr(script)))
    return null;
  const dir = npmPackageOfFile(script);
  return {
    version: (dir && packageVersion(dir)) ?? cliPackage.version,
    // npx's copy is gone after the run: beside a real install it is none.
    kept: !isEphemeralCachePath(realpathOr(script), upgradePaths(deps).env),
  };
};

/** Whether the running CLI is an installed package, not a local checkout. */
export const cliIsPackaged = (deps: UpgradeDeps): boolean => runningPackage(deps) !== null;

/** The version of the CLI that runs now. */
export const runningVersion = (deps: UpgradeDeps): string =>
  runningPackage(deps)?.version ?? cliPackage.version;

/**
 * The newest CLI installed on this machine: the owned install, any other copy
 * a shell could run, or the package this run was started from. An upgrade
 * never installs one below it. Null for a local checkout with no install.
 */
export const cliInstalled = (deps: UpgradeDeps): string | null => {
  const { env } = upgradePaths(deps);
  const running = runningPackage(deps);
  let newest: string | null = null;
  for (const version of [
    ownedVersion(env),
    ...migrationCopies(env).map((copy) => copy.version),
    running?.kept ? running.version : null,
  ])
    if (version && baseVersion(version) && (!newest || isPast(version, newest))) newest = version;
  return newest ?? running?.version ?? null;
};

/** The version `workit` runs now: the owned install, else the newest other one; null for a local checkout. */
export const cliNow = (deps: UpgradeDeps): string | null =>
  ownedVersion(upgradePaths(deps).env) ?? cliInstalled(deps);
