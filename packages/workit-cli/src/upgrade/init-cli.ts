// `npx @workit-dev/cli init` leaves a `workit` command behind: the version that
// runs now, installed the way `workit upgrade --cli` does it.
import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";
import { posixLine, shellQuote } from "@workit-dev/core/src/core/person-command";
import { ownedPaths } from "../install/paths";
import { pathResolvedWorkit } from "../install/verify";
import { type Style } from "../style";
import { applyUpgrade } from "./apply";
import { cliIsPackaged, runningVersion } from "./cli-version";
import { planCli } from "./plan";
import {
  CLI_FIX,
  errorText,
  upgradePaths,
  versionAtLeast,
  type HostOutcome,
  type UpgradeDeps,
  type UpgradePlan,
} from "./shared";

export type InitCli = {
  /** What it does, for the one list the person confirms. */
  line: string;
  /** The `workit` that PATH finds afterwards. */
  linked: string;
  /** The older version that PATH runs, if any. */
  from: string | null;
  plan: UpgradePlan;
};

/**
 * What `init` does for the `workit` command, or null for nothing: PATH already
 * runs one that is not older, or this run is a local checkout.
 */
export const planInitCli = (deps: UpgradeDeps = {}): InitCli | null => {
  if (!cliIsPackaged(deps)) return null;
  const { env } = upgradePaths(deps);
  const version = runningVersion(deps);
  const seen = (deps.pathWorkit ?? (() => pathResolvedWorkit(env)))();
  if (seen.version && versionAtLeast(seen.version, version)) return null;
  const plan: UpgradePlan = {
    ok: true,
    blocked: [],
    failed: [],
    skipped: [],
    entries: [],
    configDigests: {},
    migrations: [],
  };
  // The target is the version that runs, so no registry is asked for the newest one.
  planCli(plan, () => ({ status: 0, stdout: version }), deps);
  if (!plan.cli) return null;
  const { linked } = ownedPaths(env);
  const what = seen.version
    ? `update the workit command ${seen.version} -> ${plan.cli.latest}`
    : `install the workit command ${plan.cli.latest}`;
  return { line: `+ ${what}: ${linked}`, linked, from: seen.version, plan };
};

/** The nearest directory that exists at or above `dir`, when it cannot be written; else null. */
const lockedDir = (dir: string): string | null => {
  let at = dir;
  while (!existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  try {
    accessSync(at, constants.W_OK);
    return null;
  } catch {
    return at;
  }
};

/** The one command that finishes a failed install: a folder of the person's own is taken back first. */
const finishWith = (deps: UpgradeDeps, fix: string): string => {
  const { env, home } = upgradePaths(deps);
  const paths = ownedPaths(env);
  const locked = [paths.root, path.dirname(paths.linked)]
    .map(lockedDir)
    .find((dir) => dir?.startsWith(`${home}${path.sep}`));
  const dir = locked && shellQuote(locked);
  return dir && process.platform !== "win32"
    ? posixLine(`sudo chown -R "$(id -un)" ${dir} && chmod -R u+w ${dir} && ${CLI_FIX}`)
    : fix;
};

/** Installs it. Never throws: the hosts are set up whatever comes out here. */
export const applyInitCli = async (
  { plan, from }: InitCli,
  deps: UpgradeDeps = {},
): Promise<HostOutcome> => {
  const failed = (reason: string, fix = CLI_FIX): HostOutcome => ({
    host: "cli",
    status: "failed",
    reason,
    fix: finishWith(deps, fix),
  });
  try {
    const result = await applyUpgrade(plan, deps, { hostsFollow: true });
    const row = result.hosts.find(({ host }) => host === "cli");
    if (!row) return failed(result.error ?? "the workit command was not installed");
    if (row.status === "failed") return failed(row.reason, row.fix);
    const now = `workit ${plan.cli!.latest}`;
    return row.fix ? row : { ...row, reason: from ? `${now}, was ${from}` : now };
  } catch (error) {
    return failed(errorText(error));
  }
};

/** The `workit` command's own rows, above those of the hosts. */
export const cliRows = (outcome: HostOutcome, linked: string, style: Style): string[] => {
  const failed = outcome.status === "failed";
  return [
    `${failed ? style.fail("Failed") : style.ok("Installed")}${" ".repeat(failed ? 6 : 3)}${style.path(linked)} — ${outcome.reason}`,
    ...(outcome.fix ? [`  run: ${style.command(outcome.fix)}`] : []),
  ];
};
