import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { chmodSync, copyFileSync, hostCommandRefusal, writeRefusal } from "../admin/guarded-fs";
import pkg from "../../package.json" with { type: "json" };
import {
  antigravityWorkitPluginDir,
  antigravityWorkitVersion,
  isSameAntigravityPath,
  isWorkitAntigravityPluginDir,
  missingT3AntigravityLinks,
  t3AntigravityPluginDirs,
} from "../admin/antigravity-install";
import {
  claudeConfigDir,
  claudeStaleWorkitRecords,
  claudeWorkitInstalls,
} from "../admin/host-install";
import { type HostCommandResult } from "../admin/host-install";
import { recordHookNode } from "../admin/hook-node";
import {
  applySetupPreview,
  planHostOnlyInstall,
  type ApplySetupOptions,
  type SetupPreview,
  type SetupResult,
} from "../admin/setup";

import { editConfigFile } from "@workit-dev/core/src/core/config";
import { backupCopy, backupFolder, dropUnchanged, openBackup, stampBackup } from "./backups";
import { stateDir as workitStateDir } from "@workit-dev/core/src/core/workit-paths.mjs";
import {
  describeInstall,
  describeInstallAt,
  isForeignFile,
  listInstalls,
  persistentPath,
} from "../install/discover";
import { lineCounts, loginPath, withPath } from "../install/login-path";
import { leftLines, migrateCopies, migrationCopies } from "../install/migrate";
import { NPM_STAND_IN, resolveInstallNode } from "../install/node";
import { holdsFolder, planPath, type PathPlan, type Removal } from "../install/path-plan";
import { installOwned, isRegistryNotFound, writeLaunchers } from "../install/owned";
import { programTrouble } from "../install/program";
import { pathResolvedWorkit } from "../install/verify";
import { createProgress, type StepStatus } from "../progress";
import { CODEX_INVENTORY_ARGS, codexInventory } from "./codex-inventory";
import { cliInstalled } from "./cli-version";
import { classifyProcess, describe, listProcesses } from "./processes";
import {
  OPENCODE_NOT_READY,
  OPENCODE_STALE,
  publishedVersion,
  waitForOpencodePlugin,
  waitForOpencodeVersion,
} from "./opencode";
import {
  CLI_FIX,
  CODEX_MARKETPLACE,
  LIVE_HOSTS,
  digest,
  errorText,
  object,
  failureReason,
  isPast,
  asyncRunner,
  upgradePaths,
  versionAtLeast,
  type HostOutcome,
  type PlanEntry,
  type UpgradeDeps,
  type UpgradePlan,
} from "./shared";
import {
  CODEX_LEGACY_MARKETPLACE,
  codexAgentsLauncher,
  codexPluginRegistered,
  codexPluginRoot,
} from "./codex-marketplace";

/**
 * Apply a host-only setup preview: its host commands run on the async runner
 * (so the spinner keeps moving), then setup's synchronous installer replays
 * their recorded results and goes on with the file steps.
 */
const applyInstallPreview = async (
  preview: SetupPreview,
  runAsync: ReturnType<typeof asyncRunner>,
  options: ApplySetupOptions,
): Promise<SetupResult> => {
  const recorded = new Map<object, HostCommandResult>();
  let history = "";
  for (const command of preview.mutations.flatMap((mutation) =>
    mutation.type === "install-host" ? mutation.commands : [],
  )) {
    if (command.skipWhenOutputIncludes && history.includes(command.skipWhenOutputIncludes))
      continue;
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- the install commands are ordered: each needs the one before it, and the first failure stops the rest.
    const outcome = await runAsync(command.command, command.args);
    const result = {
      exitCode: outcome.status ?? 1,
      stdout: outcome.stdout,
      stderr: outcome.stderr ?? "",
    };
    recorded.set(command, result);
    history += `\n${result.stdout}\n${result.stderr}`;
    if (result.exitCode !== 0) break;
  }
  return applySetupPreview(preview, {
    ...options,
    codexAgentsLater: true,
    runHostCommand: (command) =>
      recorded.get(command) ?? { exitCode: 1, stdout: "", stderr: "command did not run" },
  });
};

const CLAUDE_INSTALL = "claude plugin install workit@workit --scope user";

/**
 * A failed Claude Code repair, said plainly: the state the registry is left
 * in (a successful uninstall before a failed install leaves no Workit record),
 * the command to rerun, and the registry's copy in the upgrade backup. Nothing
 * restores the backup by itself.
 */
const claudeRepairFailure = (
  problems: string,
  paths: ReturnType<typeof upgradePaths>,
  backup: string | undefined,
  fix: string,
): HostOutcome => {
  const { home, env } = paths;
  const registry = path.join(claudeConfigDir(home, env), "plugins", "installed_plugins.json");
  const none =
    claudeWorkitInstalls(home, env, null).length === 0 &&
    claudeStaleWorkitRecords(home, env).length === 0;
  const state = none
    ? `${registry} now has no Workit record, so Claude Code loads no Workit plugin until you rerun ${CLAUDE_INSTALL}`
    : `${registry} still lists Workit; rerun ${fix}`;
  const copy = backup ? backupCopy(backup, registry) : null;
  return {
    host: "claude-code",
    status: "failed",
    reason: `repair failed: ${problems}; ${state}${copy && existsSync(copy) ? `; registry before the repair: ${copy}` : ""}`,
    fix: none ? CLAUDE_INSTALL : fix,
  };
};

/** Repair a registered-but-broken host with its host-only install, then prove it: a second plan is empty. */
const applyRepair = async (
  entry: PlanEntry,
  preview: SetupPreview,
  context: {
    runAsync: ReturnType<typeof asyncRunner>;
    paths: ReturnType<typeof upgradePaths>;
    backup?: string;
  },
): Promise<HostOutcome> => {
  const { home, env, configDir, opencodeConfig } = context.paths;
  const options = { home, env, cwd: home, dir: configDir, opencodeConfig };
  const fail = (reason: string): HostOutcome => ({
    host: entry.host,
    status: "failed",
    reason,
    fix: entry.fix,
  });
  const result = await applyInstallPreview(preview, context.runAsync, options);
  const problems = result.entries
    .filter((one) => one.status === "Failed")
    .map((one) => briefDetail(one.detail ?? `${one.file} failed`));
  if (problems.length && entry.host === "claude-code")
    return claudeRepairFailure(problems.join("; "), context.paths, context.backup, entry.fix);
  if (problems.length) return fail(`repair failed: ${problems.join("; ")}`);
  const left = planHostOnlyInstall(entry.host, options);
  if (left.preview.mutations.length)
    return fail(
      `the repair ran, but ${entry.host} still needs: ${[...left.diff.files, ...left.diff.commands].join("; ")}`,
    );
  return {
    host: entry.host,
    status: "updated",
    reason:
      entry.host === "opencode"
        ? `re-registered Workit in ${preview.mutations.map((mutation) => mutation.path).join(", ")}`
        : `reinstalled missing plugin files (${entry.latest})`,
  };
};

/** A setup entry's detail: its first line, then the last five when it ran long. */
const briefDetail = (detail: string): string => {
  const lines = detail.split(/\r?\n/).filter((line) => line.trim());
  return (lines.length > 6 ? [lines[0], ...lines.slice(-5)] : lines).join(" | ");
};

const CLI_INSTALL_TIMEOUT_MS = 300_000;

export type UpgradeResult = {
  ok: boolean;
  /** The exit code of the new CLI that finished the upgrade after the CLI step. */
  handedOff?: number;
  backup?: string;
  error?: string;
  hosts: HostOutcome[];
};

/**
 * OpenCode's row from the plugin version before the update, after it, and the
 * published target. V2 loads the update live but lists the old version for a
 * moment, so the reading after waits for the target (bounded). Only a version
 * that already equaled the target before the update is "already current"; a
 * version below the target is never current.
 */
const opencodeOutcome = async (
  before: string | undefined,
  target: string | undefined,
  runAsync: ReturnType<typeof asyncRunner>,
  home: string,
  ready: UpgradeDeps["opencodeReady"],
): Promise<HostOutcome> => {
  const below = (version: string | undefined) =>
    target !== undefined && (version === undefined || !versionAtLeast(version, target));
  const after = await waitForOpencodeVersion(runAsync, home, target, ready);
  const live = "OpenCode V2 loads it live";
  // A version published after planning read the registry: the update could
  // not have reached it, so the row asks for another run instead of "updated".
  const late = target === undefined ? undefined : await publishedVersion(runAsync, home);
  if (target && late && !versionAtLeast(target, late) && !versionAtLeast(after ?? target, late))
    return {
      host: "opencode",
      status: "skipped",
      reason: `${before && after && after !== before ? `${before} -> ${after}, but published` : "published"} ${late} appeared after this run read the registry; run \`workit upgrade\` again`,
      fix: "workit upgrade --hosts=opencode",
    };
  if (before && target && versionAtLeast(before, target))
    return { host: "opencode", status: "current", reason: `already current (${before})` };
  if (after && below(after))
    return {
      host: "opencode",
      status: "updated",
      reason: `${OPENCODE_STALE} ${after} (published ${target}); the doctor below checks its package cache`,
    };
  if (before && after && after !== before)
    return { host: "opencode", status: "updated", reason: `${before} -> ${after}; ${live}` };
  // Same version and no target to compare with (the registry did not answer).
  if (before && after)
    return {
      host: "opencode",
      status: "current",
      reason: `unchanged (${after}); the published version could not be read`,
    };
  if (after) return { host: "opencode", status: "updated", reason: `now ${after}; ${live}` };
  return { host: "opencode", status: "updated", reason: `scoped update ran; ${live}` };
};

/** Apply one plan entry; any thrown error stays this host's failure. */
const applyEntry = async (
  entry: PlanEntry,
  context: {
    runAsync: ReturnType<typeof asyncRunner>;
    paths: ReturnType<typeof upgradePaths>;
    configDir: string;
    opencodeReady?: UpgradeDeps["opencodeReady"];
    backup?: string;
    sleep?: UpgradeDeps["sleep"];
  },
): Promise<HostOutcome> => {
  const { runAsync, paths } = context;
  const { home, env } = paths;
  const fail = (reason: string): HostOutcome => ({
    host: entry.host,
    status: "failed",
    reason,
    fix: entry.fix,
  });
  // The host's own command installs whatever npm serves at that moment: a
  // version published since the plan was read would leave it past the others.
  const target = entry.latest || entry.published;
  const serves =
    target && /^\d/.test(target)
      ? await publishedVersion(runAsync, home, `@workit-dev/${entry.host}`)
      : undefined;
  if (target && serves && !versionAtLeast(target, serves))
    return {
      host: entry.host,
      status: "skipped",
      reason: `${serves} appeared on npm after this run chose ${target} for all parts; nothing changed here`,
      fix: "workit upgrade",
    };
  if (entry.install) return applyRepair(entry, entry.install.preview, context);
  let before: string | undefined;
  if (entry.host === "opencode") {
    // OpenCode's service activates plugins in the background: an update that
    // arrives first fails with `Plugin is not configured`. Wait until it lists Workit.
    const ready = await waitForOpencodePlugin(runAsync, home, context.opencodeReady);
    if (!ready) return fail(OPENCODE_NOT_READY);
    before = ready.version;
  }
  for (const [index, command] of entry.commands.entries()) {
    const where = command.cwd ? { cwd: command.cwd } : undefined;
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- a host's commands are ordered: each needs the one before it.
    let result = await runAsync(command.command, command.args, where);
    // A cold package cache or a transient registry error fails `opencode plugin
    // update` once and succeeds moments later: retry it once before it reads FAILED.
    if (result.status !== 0 && entry.host === "opencode")
      result = await runAsync(command.command, command.args, where);
    // `codex plugin marketplace upgrade` is idempotent and fails transiently
    // (a git fetch): retry it once after a short pause (#900).
    // A timeout is not retried: a second one would double the wait.
    if (result.status !== 0 && !result.timedOut && isCodexMarketplaceUpgrade(command)) {
      await (context.sleep ?? pause)(RETRY_BACKOFF_MS);
      result = await runAsync(command.command, command.args, where);
    }
    if (result.status !== 0) {
      if (isRegistryNotFound(`${result.stdout}\n${result.stderr ?? ""}`)) {
        return {
          host: entry.host,
          status: "failed",
          reason: `${target ? `${target} ` : "The release "}is still being published (the package file returned 404); try again in some minutes`,
        };
      }
      const left = entry.commands.slice(index + 1);
      return {
        ...fail(failureReason(command, result)),
        ...(left.length
          ? {
              details: left.map(
                (later) =>
                  `skipped \`${later.command} ${later.args.join(" ")}\`: it needs the failed step`,
              ),
            }
          : {}),
      };
    }
  }
  if (entry.host === "antigravity") {
    const canonical = antigravityWorkitPluginDir(home, env);
    if (!isWorkitAntigravityPluginDir(canonical))
      return fail("Antigravity plugin files are missing after upgrade");
    const missingLinks = missingT3AntigravityLinks(home, env);
    if (missingLinks.length > 0)
      return fail(
        `Antigravity upgrade left ${missingLinks.length} T3 Code link(s) missing (${missingLinks[0]})`,
      );
    const after = antigravityWorkitVersion(home, env);
    if (!after || (entry.latest && !versionAtLeast(after, entry.latest)))
      return fail(
        `Antigravity reported ${after ?? "no version"}, expected ${entry.latest || "the requested version"}`,
      );
    const t3Count = t3AntigravityPluginDirs(home, env).filter(
      (dir) => !isSameAntigravityPath(path.join(dir, "workit"), canonical),
    ).length;
    const linkNote =
      t3Count > 0 ? `; ${t3Count} T3 Code link${t3Count === 1 ? "" : "s"} refreshed` : "";
    return {
      host: "antigravity",
      status: "updated",
      reason: entry.repair
        ? `reinstalled Antigravity plugin (${after})${linkNote}; new sessions load it`
        : `${entry.installedVersion ?? "?"} -> ${after}${linkNote}; new sessions load it`,
    };
  }
  if (entry.host === "opencode")
    return opencodeOutcome(before, entry.published, runAsync, home, context.opencodeReady);
  if (entry.host === "claude-code") {
    const after = claudeWorkitInstalls(home, env, null).find(
      (install) => install.id === entry.selector,
    )?.version;
    return after && after === entry.installedVersion
      ? {
          host: "claude-code",
          status: "current",
          reason: `already current (${after})`,
        }
      : {
          host: "claude-code",
          status: "updated",
          reason: `${entry.installedVersion ?? "?"} -> ${after ?? "?"}; new sessions load it`,
        };
  }
  const verify = await codexInventory(runAsync);
  if (verify.status !== 0)
    return fail(
      `update verification failed: ${failureReason(
        { command: "codex", args: CODEX_INVENTORY_ARGS },
        verify,
      )}`,
    );
  let installed: Record<string, any>[] = [];
  try {
    installed = JSON.parse(verify.stdout).installed ?? [];
  } catch {
    /* fail closed below */
  }
  if (
    !installed.some(
      (plugin) =>
        plugin.name === "workit" &&
        plugin.marketplaceName === CODEX_MARKETPLACE &&
        plugin.version === entry.latest,
    )
  )
    return fail("Codex did not report the requested Workit version");
  if (
    // The inventory lists no plugin whose marketplace is gone; config.toml does.
    codexPluginRegistered(paths.codexConfig, CODEX_LEGACY_MARKETPLACE) ||
    installed.some(
      (plugin) =>
        plugin.name === "workit" &&
        plugin.marketplaceName === CODEX_LEGACY_MARKETPLACE &&
        plugin.source?.package === "@workit-dev/codex",
    )
  )
    return fail(
      `Codex still registers workit@${CODEX_LEGACY_MARKETPLACE}; its hooks would run twice`,
    );
  return {
    host: entry.host,
    status: "updated",
    reason: entry.repair
      ? `reinstalled missing plugin files (${entry.latest})`
      : `${entry.installedVersion ?? "?"} -> ${entry.latest}`,
  };
};

/** Codex agents live outside the plugin: its launcher copies them (doctor's codex_agents fix). */
const refreshCodexAgents = async (
  run: ReturnType<typeof asyncRunner>,
  codexHome: string,
): Promise<{ ok: boolean; note: string; fix?: string }> => {
  const launcher = codexAgentsLauncher(codexHome);
  if (!launcher) return { ok: true, note: "" };
  const fix = `node ${JSON.stringify(launcher)} --install-agents`;
  const refreshed = await run("node", [launcher, "--install-agents"]);
  return refreshed.status === 0
    ? { ok: true, note: "agents refreshed" }
    : {
        ok: false,
        note: `agent refresh failed: ${failureReason({ command: "node", args: [launcher, "--install-agents"] }, refreshed)}`,
        fix,
      };
};

/**
 * Codex's role agents do not depend on the plugin step (#900): after a failed
 * Codex step they are still installed from the newest cached plugin, and the
 * row's details say whether that ran, failed or had nothing to install from.
 */
const codexAgentsAnyway = async (
  outcome: HostOutcome,
  run: ReturnType<typeof asyncRunner>,
  codexHome: string,
): Promise<HostOutcome> => {
  let agents: Awaited<ReturnType<typeof refreshCodexAgents>>;
  try {
    agents = await refreshCodexAgents(run, codexHome);
  } catch (error) {
    agents = { ok: false, note: `agent refresh failed: ${errorText(error)}` };
  }
  const root = codexPluginRoot(codexHome);
  const line = !agents.note
    ? "skipped installing the Codex role agents: no cached Workit plugin to install them from"
    : agents.ok
      ? `installed the Codex role agents from the cached plugin ${root ? `${path.basename(root)} ` : ""}(the update failed, so it may be older than the target)`
      : `${agents.note}${agents.fix ? `; run: ${agents.fix}` : ""}`;
  return { ...outcome, details: [...(outcome.details ?? []), line] };
};

/** The idempotent Codex step a transient failure may retry. */
const isCodexMarketplaceUpgrade = (command: { command: string; args: string[] }): boolean =>
  command.command === "codex" &&
  command.args.slice(0, 3).join(" ") === "plugin marketplace upgrade";

/** The pause before that retry. */
const RETRY_BACKOFF_MS = 2000;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function applyUpgrade(
  plan: UpgradePlan,
  deps: UpgradeDeps = {},
  options: {
    /** After the CLI updated: let the new CLI finish (its exit code), or undefined to go on here. */
    handoff?: (cli: HostOutcome) => Promise<number | undefined>;
    /** Back up and remove the other CLI installs (the y/N answer); false prints their commands. */
    removeCopies?: boolean;
    /** The caller sets up the hosts next: a CLI that PATH does not reach yet is no failure. */
    hostsFollow?: boolean;
  } = {},
): Promise<UpgradeResult> {
  const hosts: HostOutcome[] = [...plan.failed];
  const done = (backup?: string): UpgradeResult => {
    const failures = hosts.filter((entry) => entry.status === "failed");
    // A failed row may name its copy: then every copy stays.
    const kept =
      backup && (failures.length > 0 || dropUnchanged(backup, Object.keys(plan.configDigests)));
    return {
      ok: failures.length === 0,
      ...(backup && kept ? { backup } : {}),
      ...(failures.length
        ? {
            error: failures.map((entry) => `${entry.host}: ${entry.reason}`).join("; "),
          }
        : {}),
      hosts,
    };
  };
  for (const skipped of plan.skipped)
    hosts.push({
      host: skipped.host,
      status: skipped.reason.startsWith("already current") ? "current" : "skipped",
      reason: skipped.reason,
      ...(skipped.fix ? { fix: skipped.fix } : {}),
    });
  if (plan.blocked.length) return { ok: false, error: plan.blocked.join("; "), hosts };
  if (!plan.entries.length && !plan.migrations.length && !plan.cli) return done();
  for (const [file, expected] of Object.entries(plan.configDigests))
    if (digest(file) !== expected)
      return {
        ok: false,
        error: `configuration changed; preview again: ${file}`,
        hosts,
      };
  const paths = upgradePaths(deps);
  const { configDir } = paths;
  const backup = backupFolder(workitStateDir(paths.env), "upgrade");
  // A test run never upgrades the OS account's hosts or CLI (#859): refused
  // before any write or host command, naming what it would have touched.
  const refused =
    hostCommandRefusal(paths.home, "workit upgrade", paths.env) ??
    [
      backup,
      ...(plan.cli ? [plan.cli.root] : []),
      ...Object.keys(plan.configDigests),
      ...plan.migrations.map((migration) => migration.file),
    ]
      .map(writeRefusal)
      .find((reason) => reason !== null);
  if (refused) return { ok: false, error: refused, hosts };
  // Hook launchers find a Node >= the floor from this record when the PATH node is older.
  recordHookNode(deps.env ?? process.env);
  openBackup(backup);
  for (const file of Object.keys(plan.configDigests))
    if (existsSync(file)) {
      const target = backupCopy(backup, file);
      copyFileSync(file, target);
      chmodSync(target, 0o600);
    }
  stampBackup(backup);
  for (const migration of plan.migrations) {
    const migrated =
      migration.id === "2.0-remove-ignored-trusted-paths" &&
      editConfigFile(migration.file, ({ write }) => {
        const value = object(migration.file);
        if (!value) return false;
        delete value.trustedPaths;
        write(JSON.stringify(value, null, 2) + "\n");
        return true;
      });
    if (!migrated)
      return {
        ok: false,
        backup,
        error: "Unknown configuration migration; upgrade the CLI before applying",
        hosts,
      };
  }
  const runAsync = asyncRunner(deps);
  const progress = deps.progress ?? createProgress({ json: true });
  const statusOf = (outcome: HostOutcome | undefined): StepStatus =>
    outcome?.status === "failed" ? "failed" : outcome?.status === "updated" ? "done" : "skipped";
  // The CLI goes first, so the host steps run with the new release's code:
  // the new CLI finishes them, or (a failed CLI install) this one does and says so.
  if (plan.cli) {
    let cli: HostOutcome;
    try {
      cli = await progress.run(
        options.hostsFollow ? "Installing the CLI" : "Updating the CLI",
        () =>
          applyCli(
            plan.cli!,
            // npm install of the CLI may outlast the 60 s host-command bound.
            asyncRunner(deps, CLI_INSTALL_TIMEOUT_MS),
            backup,
            deps,
            options.removeCopies ?? false,
            // With no host in the plan the CLI is all that was asked for.
            !options.hostsFollow &&
              ![...plan.entries, ...plan.skipped, ...plan.failed].some((row) => row.host !== "cli"),
          ),
        statusOf,
        { signals: true },
      );
    } catch (error) {
      cli = { host: "cli", status: "failed", reason: errorText(error), fix: CLI_FIX };
    }
    if (cli.status === "updated" && options.handoff) {
      const code = await options.handoff(cli);
      if (code !== undefined) return { ...done(backup), hosts: [...hosts, cli], handedOff: code };
      if (plan.entries.length)
        cli = {
          ...cli,
          reason: `${cli.reason}; the new CLI could not be started, hosts upgraded with workit ${pkg.version}`,
        };
    }
    hosts.push(cli);
  }
  const listed = plan.entries.length ? listProcesses(deps) : [];
  const running = (listed ?? []).flatMap((entry) => classifyProcess(entry) ?? []);
  // The CLI did not move: a plugin newer than it is not installed.
  const cliStays =
    plan.cli?.install && hosts.some((row) => row.host === "cli" && row.status === "failed")
      ? plan.cli.installed
      : undefined;
  for (const [index, entry] of plan.entries.entries()) {
    const target = entry.latest || entry.published;
    if (cliStays && !(target && versionAtLeast(cliStays, target))) {
      hosts.push({
        host: entry.host,
        status: "skipped",
        reason: `not changed: the CLI stays on ${cliStays}, and a plugin is never newer than the CLI`,
        fix: "workit upgrade",
      });
      continue;
    }
    const before = hosts.length;
    const count = plan.entries.length > 1 ? `[${index + 1}/${plan.entries.length}] ` : "";
    const step = progress.start(`${count}Updating ${entry.host}`);
    try {
      if (!LIVE_HOSTS.has(entry.host)) {
        if (listed === null) {
          hosts.push({
            host: entry.host,
            status: "skipped",
            reason: `running processes could not be listed; close ${entry.host} and rerun`,
            fix: `workit upgrade --hosts=${entry.host}`,
          });
          continue;
        }
        const sessions = running.filter(
          (proc) => proc.host === entry.host && proc.kind === "session",
        );
        if (sessions.length) {
          hosts.push({
            host: entry.host,
            status: "skipped",
            reason: `close ${entry.host} (${sessions.map(describe).join("; ")}), then rerun`,
            fix: `workit upgrade --hosts=${entry.host}`,
          });
          continue;
        }
      }
      // A running Codex app-server is left alone: it checks the installed plugin
      // version on each lookup, so new threads load a new version without a restart.
      let outcome: HostOutcome;
      try {
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- hosts upgrade one at a time on purpose: the per-step progress lines read in order and one host's failure never races another's.
        outcome = await applyEntry(entry, {
          runAsync,
          paths,
          configDir,
          opencodeReady: deps.opencodeReady,
          backup,
          sleep: deps.sleep,
        });
        if (entry.host === "codex" && outcome.status === "failed")
          outcome = await codexAgentsAnyway(outcome, runAsync, paths.codexHome);
        else if (entry.host === "codex" && outcome.status === "updated") {
          const agents = await refreshCodexAgents(runAsync, paths.codexHome);
          if (!agents.ok)
            outcome = {
              ...outcome,
              status: "failed",
              reason: `${outcome.reason}; ${agents.note}`,
              fix: agents.fix,
            };
          else
            outcome = {
              ...outcome,
              reason: `${outcome.reason}${agents.note ? `; ${agents.note}` : ""}; new Codex threads load it`,
            };
        }
      } catch (error) {
        outcome = {
          host: entry.host,
          status: "failed",
          reason: errorText(error),
          fix: entry.fix,
        };
        if (entry.host === "codex")
          outcome = await codexAgentsAnyway(outcome, runAsync, paths.codexHome);
      }
      if (entry.host === "opencode") {
        const servers = running.filter(
          (proc) => proc.host === "opencode" && proc.kind === "daemon",
        );
        // V2 loads an update live: a restart only for one it never listed.
        if (servers.length && outcome.reason.startsWith(OPENCODE_STALE))
          outcome = {
            ...outcome,
            reason: `${outcome.reason}; restart opencode serve (${servers.map(describe).join("; ")}) to load it`,
          };
      }
      hosts.push(outcome);
    } finally {
      const added = hosts.length > before ? hosts[hosts.length - 1] : undefined;
      step.end(statusOf(added), added && added.status !== "updated" ? added.reason : undefined);
    }
  }
  // Codex already current: its agent copies can still lag behind the plugin.
  if (hosts.some((entry) => entry.host === "codex" && entry.status === "current")) {
    let agents: Awaited<ReturnType<typeof refreshCodexAgents>>;
    try {
      agents = await refreshCodexAgents(runAsync, paths.codexHome);
    } catch (error) {
      agents = {
        ok: false,
        note: `agent refresh failed: ${errorText(error)}`,
        fix: "workit upgrade --hosts=codex",
      };
    }
    const index = hosts.findIndex((entry) => entry.host === "codex" && entry.status === "current");
    if (!agents.ok)
      hosts[index] = {
        ...hosts[index],
        status: "failed",
        reason: agents.note,
        fix: agents.fix,
      };
    else if (agents.note)
      hosts[index] = {
        ...hosts[index],
        reason: `${hosts[index].reason}; ${agents.note}`,
      };
  }
  return done(backup);
}

/** PATH in a new terminal. A run with an injected host runner is a test: it starts no login shell. */
export const newTerminalPath = (
  deps: UpgradeDeps,
  env: NodeJS.ProcessEnv,
): (() => string[] | null) =>
  deps.loginPath ?? (deps.run || deps.runAsync ? () => persistentPath(env) : () => loginPath(env));

const isSymbolicLink = (file: string): boolean => {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Whether the launcher runs the new version. */
const launcherRuns = (launcher: string, version: string, env: NodeJS.ProcessEnv): boolean => {
  const first = `${path.dirname(launcher)}${path.delimiter}${env.PATH ?? env.Path ?? ""}`;
  return pathResolvedWorkit({ ...env, Path: undefined, PATH: first }).version === version;
};

/**
 * The owned CLI install (#648): install the version under installRoot() with
 * a Node >= 24's own npm, swap `current`, write the launcher, migrate the
 * other copies (removed only when `removeCopies`), then require the
 * PATH-resolved `workit --version` to print the new version. When PATH still
 * runs another copy, the new CLI is installed and the hosts go on with it: the
 * row then says "updated" with the one command that is left. Only where the
 * CLI is all that was asked for (`alone`) is that a failure.
 */
const applyCli = async (
  cli: NonNullable<UpgradePlan["cli"]>,
  run: ReturnType<typeof asyncRunner>,
  backup: string,
  deps: UpgradeDeps,
  removeCopies: boolean,
  alone: boolean,
): Promise<HostOutcome> => {
  const { env } = upgradePaths(deps);
  const fail = (reason: string, details?: string[], fix = CLI_FIX): HostOutcome => ({
    host: "cli",
    status: "failed",
    reason,
    fix,
    ...(details?.length ? { details } : {}),
  });
  // Another upgrade may have finished since the plan: its newer CLI is not replaced.
  const installedNow = cli.install ? cliInstalled(deps) : null;
  if (installedNow && isPast(installedNow, cli.latest))
    return { host: "cli", status: "current", reason: `already on ${installedNow}` };
  const node = (deps.installNode ?? (() => resolveInstallNode(env)))();
  if (!node)
    return fail(
      "no Node 24+ with npm found to install the CLI with (WORKIT_NODE, the recorded node, fnm, nvm, volta, mise, asdf); install one (fnm install 24) and rerun",
    );
  if (cli.install) {
    const installed = await installOwned(cli.latest, { env, node, run });
    if (!installed.ok) {
      if (installed.notFound || isRegistryNotFound(installed.reason)) {
        return {
          host: "cli",
          status: "failed",
          reason: `${cli.latest} is still being published (the package file returned 404); try again in some minutes`,
        };
      }
      return fail(
        `${installed.reason}; current still points to ${installed.previous ?? "nothing"} under ${cli.root}`,
      );
    }
  }
  // Without Node the program did npm's part, and there is no Node to fall back to.
  const installNode = node.npmCli === NPM_STAND_IN ? "" : node.node;
  const launchers = writeLaunchers({ env, installNode });
  const folder = path.dirname(launchers.linked);
  const loginDirs = newTerminalPath(deps, env)();
  const copies = migrationCopies(env);
  // A test that answers for PATH's `workit` has no Node that could start the launcher.
  const runs = deps.pathWorkit !== undefined || launcherRuns(launchers.launcher, cli.latest, env);
  const plan = (left: readonly Removal[], seen?: string | null) =>
    planPath({ env, loginDirs, launchers, runs, left, backup, seen });
  // A copy goes only when a new terminal's `workit` is then the new command, and this one's
  // too: with the folder on PATH here only, or a file of the person's own in the launcher's
  // place, the old copy is the one that runs.
  const { stay } = plan(copies.map((copy) => ({ copy, command: "" })));
  const taken = removeCopies && stay === null && holdsFolder(env, folder);
  const migration = await migrateCopies(copies, {
    remove: taken,
    backup,
    env,
    node,
    run,
  });
  // A foreign file at the launcher's place that migration did not replace stays visible.
  if (taken && launchers.foreign) writeLaunchers({ env, installNode });
  const done = [
    ...(launchers.dangling
      ? [`${launchers.linked} led nowhere (${launchers.dangling}); it is the launcher's link now`]
      : []),
    ...migration.removed.map((copy) =>
      copy.kind === "wrapper" && isSymbolicLink(copy.path)
        ? `replaced with a link to ${launchers.launcher} (backup in ${backup}): ${describeInstall(copy)}`
        : `removed (backup in ${backup}): ${describeInstall(copy)}`,
    ),
  ];
  /** The copies that stay, with the removals a new terminal survives. */
  const others = (next: PathPlan): string[] => {
    if (!migration.left.length) return [];
    const why = next.stay
      ? [
          `the other installs stay: ${next.stay}`,
          ...(next.removals.length || !next.fix
            ? []
            : ["run `workit upgrade` again after the fix to remove them"]),
        ]
      : [];
    return [
      ...why,
      ...(next.removals.length
        ? [
            `other installs left in place; back them up and remove them with:`,
            ...leftLines(next.removals).flatMap((line) => line.split("\n")),
          ]
        : []),
    ];
  };
  // npm goes on without an optional package that it cannot get.
  const trouble = cli.install ? programTrouble(cli.latest, env) : null;
  const without = trouble
    ? `; its compiled program ${trouble}, so Node runs Workit (the next \`workit upgrade\` tries again)`
    : "";
  // The proof: `workit --version` here (no npx cache dir), then in a new terminal.
  const here = (deps.pathWorkit ?? (() => pathResolvedWorkit(env)))();
  const loginEnv = loginDirs && withPath(env, loginDirs);
  const later =
    loginEnv && !deps.pathWorkit && here.version === cli.latest
      ? { env: loginEnv, seen: pathResolvedWorkit(loginEnv) }
      : null;
  const { seen, env: view } = later ?? { env, seen: here };
  const installs = listInstalls(view);
  // A file of the person's own may print any version: it is never the new command.
  const foreign = installs.some((one) => one.path === seen.path && isForeignFile(one));
  if (seen.version !== cli.latest || foreign) {
    const listing = installs.map((install) => `  ${describeInstallAt(install, launchers.linked)}`);
    const next = plan(migration.left, seen.path);
    const missed = fail(
      seen.path
        ? `installed ${cli.latest} under ${cli.root}, but ${later ? "a new terminal" : "PATH"} runs ${seen.path} (${foreign ? "a file of your own" : (seen.version ?? seen.error ?? "unknown")}), not ${cli.latest}; \`workit\` does not reach the owned install until the fix below runs`
        : later
          ? `installed ${cli.latest} under ${cli.root}, but ${folder} is on PATH in this terminal only; run the fix below, then ${lineCounts(env)}`
          : `installed ${cli.latest} under ${cli.root}, but ${seen.error ?? "no workit on PATH"}; put ${folder} first on PATH (in your shell profile too)`,
      [
        `workit installs (which -a order, then other prefixes):`,
        ...listing,
        ...done,
        ...others(next),
      ],
      next.fix ?? undefined,
    );
    return alone ? missed : { ...missed, status: "updated" };
  }
  return {
    host: "cli",
    status: "updated",
    reason: `${cli.program ? `${cli.latest} again` : cli.install ? `${cli.installed} -> ${cli.latest}` : `owned install ${cli.latest}`}${without}`,
    details: [
      `PATH runs ${seen.path} (workit ${seen.version})`,
      ...done,
      ...others(plan(migration.left)),
    ],
  };
};
