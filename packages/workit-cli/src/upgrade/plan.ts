import { personSteps } from "@workit-dev/core/src/core/person-command";
import {
  cliIsPlanned,
  opencodeReading,
  opencodeScratchEnv,
  probedRunner,
  probeKey,
  readTarballs,
  tarballStatus,
  type ProbeCache,
} from "./probes";
import {
  newerAdvice,
  newerNote,
  pastTarget,
  releaseTarget,
  type Part,
  type ReleaseTarget,
} from "./release";
import { cliInstalled, cliIsPackaged, cliNow } from "./cli-version";
import { withScratchSync } from "./scratch";
import { sources } from "./sources";
import { OPENCODE_NOT_READY } from "./opencode";
import path from "node:path";
import {
  antigravityWorkitPluginDir,
  isSameAntigravityPath,
  t3AntigravityPluginDirs,
} from "../admin/antigravity-install";
import { readSetupState } from "../admin/setup-state";
import { type HostId } from "../admin/detect-hosts";
import {
  claudeConfigDir,
  claudeRegistryProblem,
  claudeStaleWorkitRecords,
  claudeWorkitInstalls,
  oldNodeProblem,
  ownNodeCommand,
} from "../admin/host-install";
import { planHostOnlyInstall } from "../admin/setup";
import { OPENCODE_V1_FIX } from "../admin/doctor";
import { SUPPORT_MATRIX } from "@workit-dev/core/src/core/support-matrix";
import { describeInstall, isOwnedWrapper } from "../install/discover";
import { migrationCopies } from "../install/migrate";
import { isOwnedLauncher, isRegistryNotFound, lacksProgram } from "../install/owned";
import { entryOf, ownedPaths, ownedVersion, realpathOr, versionDir } from "../install/paths";
import { programTrouble } from "../install/program";
import { programPackage, programTarget } from "@workit-dev/core/src/core/program-bin.mjs";
import { CLI_PACKAGE } from "../update-check";
import { codexMigrationFix, codexMigrationSteps } from "./codex-marketplace";
import {
  ANTIGRAVITY_PACKAGE,
  CLAUDE_CODE_PACKAGE,
  CLI_FIX,
  CODEX_MARKETPLACE,
  HOSTS,
  OPENCODE_PACKAGE,
  OPENCODE_UPDATE,
  digest,
  errorText,
  fixFor,
  object,
  isPast,
  registryVersion,
  runner,
  upgradePaths,
  versionAtLeast,
  type Command,
  type CommandResult,
  type Source,
  type UpgradeDeps,
  type UpgradeHost,
  type UpgradePlan,
} from "./shared";

/** Run an OpenCode probe with its XDG data/state/cache dirs in a throwaway
 *  place: OpenCode logs there even for --version and --help. */
const opencodeProbe = (deps: UpgradeDeps, args: string[], probes?: ProbeCache): CommandResult => {
  const cached = probes?.get(probeKey("opencode", args));
  if (cached) return cached;
  return withScratchSync("workit-upgrade-opencode-", (scratch) =>
    runner({ ...deps, env: opencodeScratchEnv(deps, scratch) })("opencode", args),
  );
};

export { probedRunner } from "./probes";

/** Why a host is not touched by this plan, or undefined when it is planned as usual. */
type Held = (host: HostId, installed?: string) => { reason: string; fix: string } | undefined;

const RERUN = "workit upgrade";

/**
 * The hosts one upgrade may touch so that every part ends on one version. A
 * host's own update command always installs its package's `latest`, so a host
 * whose latest is past the target is left as it is. When such a host is still
 * below the target, or npm lacks the target for it, not all can reach it: then
 * no part moves (`plan.waits`). Nothing is taken back. A plugin is never taken past the CLI either.
 */
export const holdHosts = (
  plan: Pick<UpgradePlan, "release" | "waits">,
  installed: Map<HostId, string | undefined>,
  cli: string | null,
): Held => {
  const release = plan.release;
  if (!release) return () => undefined;
  const reached = (version: string | undefined) =>
    version !== undefined &&
    (versionAtLeast(version, release.version) || isPast(version, release.version));
  const lacking = new Set<Part>(release.lacking);
  const stuck = [...installed].flatMap(([host, version]) =>
    !reached(version) && (pastTarget(release, host) || lacking.has(host)) ? [host] : [],
  );
  if (stuck.length) plan.waits = stuck;
  return (host, version) => {
    const { newer } = release;
    if (newer && pastTarget(release, host)) {
      const state = !reached(version)
        ? `its own update would install ${release.latest[host]}, so no part changes yet`
        : version === release.version
          ? `stays on ${version}, the newest version that all parts have`
          : `already on ${version}, ahead of the other parts, and not taken back`;
      return { reason: `${newerNote(newer)}; ${state}; ${newerAdvice(newer)}`, fix: RERUN };
    }
    const goal = release.latest[host];
    if (version && goal && isPast(version, goal))
      return {
        reason: `stays on ${version}: npm's newest is ${goal}, and nothing is taken back`,
        fix: RERUN,
      };
    if (reached(version)) return undefined;
    if (newer && stuck.length) return { reason: waitsNote(newer, stuck), fix: RERUN };
    if (cli && goal && !versionAtLeast(cli, goal) && !isPast(cli, goal))
      return {
        reason: `the CLI is ${cli}, and a plugin is never newer than the CLI: ${goal} waits for it`,
        fix: RERUN,
      };
    return undefined;
  };
};

const waitsNote = (newer: NonNullable<ReleaseTarget["newer"]>, stuck: Part[]): string =>
  `${newerNote(newer)}; waits with ${stuck.join(", ")}, so that all parts end on one version; ${newerAdvice(newer)}`;

export function previewUpgrade(
  hosts: HostId[] = HOSTS,
  deps: UpgradeDeps = {},
  probes?: ProbeCache,
): UpgradePlan {
  const paths = upgradePaths(deps);
  const { home, env, configDir } = paths;
  const run = probedRunner(deps, probes);
  const state = readSetupState(configDir);
  const plan: UpgradePlan = {
    ok: true,
    blocked: [],
    failed: [],
    skipped: [],
    entries: [],
    configDigests: {},
    migrations: [],
  };
  for (const file of [state.config, state.workspaces, state.youtrack, state.vcs]) {
    if (file.status === "malformed") plan.blocked.push(file.error ?? file.file);
    plan.configDigests[file.file] = digest(file.file);
  }
  for (const file of [paths.opencodeConfig, paths.opencodeConfig + "c", paths.codexConfig])
    plan.configDigests[file] = digest(file);
  try {
    const config = object(state.config.file);
    if (config && Object.hasOwn(config, "trustedPaths"))
      plan.migrations.push({
        id: "2.0-remove-ignored-trusted-paths",
        file: state.config.file,
        description: "Remove ignored Workit trustedPaths; native host permissions remain unchanged",
      });
  } catch (error) {
    plan.blocked.push(errorText(error));
  }
  const installedSources = sources(paths, run, hosts, plan.failed);
  // Workit 3 ships only the OpenCode V2 plugin entry: warn before an upgrade
  // leaves a 1.x host with a plugin it cannot load. Unknown versions stay quiet.
  let opencodeHelp: string | undefined;
  // A host that resolves its own update is skipped once it runs the published version.
  const current = (host: HostId, installed?: string, published?: string): boolean => {
    if (!installed || !published || !versionAtLeast(installed, published)) return false;
    plan.skipped.push({ host, reason: `already current (${installed})` });
    return true;
  };
  if (installedSources.some((source) => source.host === "opencode")) {
    const probe = opencodeProbe(deps, ["--version"], probes);
    const installed = probe.status === 0 ? probe.stdout.match(/\d+\.\d+\.\d+/)?.[0] : undefined;
    if (installed && !versionAtLeast(installed, SUPPORT_MATRIX.opencode.minimum))
      (plan.warnings ??= []).push(`opencode ${installed}: ${OPENCODE_V1_FIX}`);
  }
  if (
    new Set(
      installedSources
        .filter((source) => source.host === "opencode")
        .map((source) => source.selector),
    ).size > 1
  )
    plan.failed.push({
      host: "opencode",
      status: "failed",
      reason:
        "conflicting Workit registrations; reconcile them in the native host before upgrading",
    });
  const conflicted = new Set(plan.failed.map((entry) => entry.host));
  const versions = new Map<HostId, string | undefined>();
  for (const source of installedSources)
    if (!conflicted.has(source.host) && (source.kind === "floating" || source.kind === "repair"))
      versions.set(
        source.host,
        source.host === "opencode" ? opencodeReading(probes)?.version : source.installedVersion,
      );
  if (hosts.includes("claude-code") && !versions.has("claude-code") && brokenClaude(home, env))
    versions.set("claude-code", undefined);
  const withCli = cliIsPlanned(probes);
  const cli = versions.size ? cliNow(deps) : null;
  // The CLI counts when it is there to go along, or to stay behind.
  if (versions.size || withCli) {
    const releaseParts: Part[] = [
      ...(withCli || cli ? (["cli"] as const) : []),
      ...versions.keys(),
    ];
    plan.release = releaseTarget(
      releaseParts,
      run,
      (deps.now ?? Date.now)(),
      cliInstalled(deps) ?? undefined,
      readTarballs(releaseParts, probes),
    );
  }
  const cliNext = plan.release?.latest.cli;
  const cliAfter =
    cli &&
    withCli &&
    plan.release &&
    cliNext &&
    versionAtLeast(cliNext, plan.release.version) &&
    !versionAtLeast(cli, plan.release.version)
      ? plan.release.version
      : cli;
  const held = holdHosts(plan, versions, cliAfter);
  const repaired = planRepairs(plan, installedSources, hosts, conflicted, { paths, run, held });
  for (const source of installedSources.filter(
    (candidate, index, list) =>
      !conflicted.has(candidate.host) &&
      list.findIndex(
        (entry) => entry.host === candidate.host && entry.selector === candidate.selector,
      ) === index,
  )) {
    if (repaired.has(source.host)) continue;
    if (source.kind === "pinned" || source.kind === "local") {
      plan.skipped.push({
        host: source.host,
        reason: `${source.kind} source preserved; change its source explicitly to upgrade`,
      });
      continue;
    }
    const hold = held(source.host, versions.get(source.host));
    if (hold) {
      plan.skipped.push({ host: source.host, ...hold });
      continue;
    }
    if (tarballStatus(probes, source.host) === "missing") {
      const targetVersion = plan.release?.latest[source.host];
      const installed = versions.get(source.host);
      if (
        source.kind !== "repair" &&
        targetVersion &&
        installed &&
        versionAtLeast(installed, targetVersion)
      ) {
        plan.skipped.push({ host: source.host, reason: `already current (${installed})` });
      } else {
        plan.skipped.push({
          host: source.host,
          reason: `${targetVersion ?? "the latest release"} is still being published (tarball not available yet: ${source.host}); run this again in some minutes`,
          fix: RERUN,
        });
      }
      continue;
    }
    if (source.host === "antigravity") {
      const latest = registryVersion(run, ANTIGRAVITY_PACKAGE);
      if (!latest) {
        plan.failed.push({
          host: "antigravity",
          status: "failed",
          reason: "registry version unavailable; existing installation preserved",
          fix: fixFor("antigravity"),
        });
        continue;
      }
      if (
        source.kind !== "repair" &&
        source.installedVersion &&
        versionAtLeast(source.installedVersion, latest)
      ) {
        plan.skipped.push({
          host: "antigravity",
          reason: `already current (${source.installedVersion})`,
        });
        continue;
      }
      const oldNode = oldNodeProblem({ home, env });
      if (oldNode) {
        plan.failed.push({
          host: "antigravity",
          status: "failed",
          reason: oldNode,
          fix: fixFor("antigravity"),
        });
        continue;
      }
      const target = antigravityWorkitPluginDir(home, env);
      const links = t3AntigravityPluginDirs(home, env).flatMap((dir) => {
        const linkPath = path.join(dir, "workit");
        return isSameAntigravityPath(linkPath, target) ? [] : ["--link", linkPath];
      });
      const explicitLocal = env.WORKIT_ANTIGRAVITY_DIR?.trim();
      const [name, args]: [string, string[]] = explicitLocal
        ? [
            "node",
            [path.join(explicitLocal, "bin", "install-plugin.mjs"), "--target", target, ...links],
          ]
        : [
            "npx",
            [
              "-y",
              `--package=${ANTIGRAVITY_PACKAGE}@${latest}`,
              "workit-antigravity-install",
              "--target",
              target,
              ...links,
            ],
          ];
      // Resolved here, so the plan prints the very command that runs.
      const commands: Command[] = [
        {
          ...(ownNodeCommand(name, args) ?? { command: name, args }),
          purpose: "Refresh the Workit Antigravity & T3 Code plugin",
        },
      ];
      plan.entries.push({
        host: "antigravity",
        selector: source.selector,
        latest,
        commands,
        installedVersion: source.installedVersion,
        ...(source.kind === "repair" ? { repair: true } : {}),
        fix: fixFor("antigravity"),
      });
      continue;
    }
    if (source.host === "claude-code") {
      const [market] = source.selector.split("@").slice(1);
      // The marketplace installs this npm package: its version is the target shown.
      const published = registryVersion(run, CLAUDE_CODE_PACKAGE);
      if (current(source.host, source.installedVersion, published)) continue;
      plan.entries.push({
        host: "claude-code",
        selector: source.selector,
        latest: "",
        ...(published ? { published } : {}),
        installedVersion: source.installedVersion,
        commands: [
          {
            command: "claude",
            args: ["plugin", "marketplace", "update", market ?? "workit"],
          },
          { command: "claude", args: ["plugin", "update", source.selector] },
        ],
        fix: personSteps([
          ["claude", "plugin", "marketplace", "update", market ?? "workit"],
          ["claude", "plugin", "update", source.selector],
        ]),
      });
      continue;
    }
    if (source.host === "opencode") {
      // OpenCode 2.2+ updates one named plugin (`opencode plugin update <pkg>`);
      // an OpenCode without it is skipped, never updated wholesale.
      const help = opencodeProbe(deps, ["plugin", "--help"], probes);
      if (help.timedOut) {
        plan.failed.push({
          host: "opencode",
          status: "failed",
          reason: `could not check: ${help.stderr}`,
          fix: OPENCODE_UPDATE,
        });
        continue;
      }
      opencodeHelp ??= help.stdout;
      if (!/^\s*(?:opencode\s+plugin\s+)?update\b/m.test(opencodeHelp)) {
        plan.skipped.push({
          host: "opencode",
          reason:
            "this OpenCode has no `opencode plugin update`; upgrade OpenCode, then run the fix. Workit never updates unrelated plugins",
          fix: OPENCODE_UPDATE,
        });
        continue;
      }
      // OpenCode loads plugins in the background: a service that never listed
      // Workit would fail the update with `Plugin is not configured`.
      const reading = opencodeReading(probes);
      if (reading === null) {
        plan.failed.push({
          host: "opencode",
          status: "failed",
          reason: OPENCODE_NOT_READY,
          fix: OPENCODE_UPDATE,
        });
        continue;
      }
      const published = registryVersion(run, OPENCODE_PACKAGE);
      if (current("opencode", reading?.version, published)) continue;
      plan.entries.push({
        host: "opencode",
        selector: source.selector,
        latest: "",
        ...(published ? { published } : {}),
        ...(reading?.version ? { installedVersion: reading.version } : {}),
        // HOME's location: the one the readiness wait covered (see ./opencode).
        commands: [
          { command: "opencode", args: ["plugin", "update", OPENCODE_PACKAGE], cwd: home },
        ],
        fix: OPENCODE_UPDATE,
      });
      continue;
    }
    const latest = registryVersion(run, `@workit-dev/${source.host}`);
    if (!latest) {
      plan.failed.push({
        host: source.host,
        status: "failed",
        reason: "registry version unavailable; existing installation preserved",
        fix: fixFor(source.host),
      });
      continue;
    }
    if (
      !source.migrate &&
      source.installedVersion &&
      versionAtLeast(source.installedVersion, latest)
    ) {
      plan.skipped.push({
        host: source.host,
        reason: `already current (${source.installedVersion})`,
      });
      continue;
    }
    const commands: Command[] = source.migrate
      ? (
          codexMigrationSteps(paths.codexConfig, {
            json: true,
            installed: source.kind !== "repair",
          }) ?? []
        ).map((step) => ({
          command: "codex",
          args: step.args,
          purpose: step.purpose,
        }))
      : [
          {
            command: "codex",
            args: ["plugin", "marketplace", "upgrade", CODEX_MARKETPLACE],
          },
          {
            command: "codex",
            args: ["plugin", "add", `workit@${CODEX_MARKETPLACE}`, "--json"],
          },
        ];
    plan.entries.push({
      host: source.host,
      selector: source.selector,
      latest,
      commands,
      installedVersion: source.installedVersion,
      ...(source.kind === "repair" ? { repair: true } : {}),
      fix: source.migrate
        ? codexMigrationFix(paths.codexConfig, source.kind !== "repair")
        : fixFor(source.host),
    });
  }
  plan.ok = plan.blocked.length === 0 && plan.failed.length === 0;
  return plan;
}

/** Hosts whose registered-but-broken install the host-only installer repairs;
 *  Codex repairs through its own plan kind above. */
const INSTALLER_REPAIRS = ["claude-code", "opencode"] as const;

/** Claude Code records Workit, but none of its plugin files are there. */
const brokenClaude = (home: string, env: NodeJS.ProcessEnv): boolean =>
  claudeStaleWorkitRecords(home, env).length > 0 &&
  claudeWorkitInstalls(home, env, null).length === 0;

/**
 * Registered, but the plugin files or the registration are missing or broken:
 * plan the host-only install that repairs it (#423), with no Workit config,
 * workspace or other-host change. A repaired host is not also updated this
 * run; the next upgrade compares its version. Returns the repaired hosts.
 */
const planRepairs = (
  plan: UpgradePlan,
  installed: Source[],
  hosts: HostId[],
  conflicted: Set<UpgradeHost>,
  context: {
    paths: ReturnType<typeof upgradePaths>;
    run: ReturnType<typeof runner>;
    held: Held;
  },
): Set<HostId> => {
  const { paths, run, held } = context;
  const { home, env } = paths;
  const repaired = new Set<HostId>();
  const registered = (host: HostId): boolean =>
    host === "claude-code"
      ? brokenClaude(home, env)
      : installed.some((source) => source.host === host);
  // The first registration of each host names the repaired entry.
  const firsts = new Map(installed.toReversed().map((source) => [source.host, source]));
  // A registry Claude Code cannot be read from is reported, never read as healthy.
  const claudeRegistry = hosts.includes("claude-code") ? claudeRegistryProblem(home, env) : null;
  if (claudeRegistry) {
    repaired.add("claude-code");
    plan.failed.push({
      host: "claude-code",
      status: "failed",
      reason: claudeRegistry,
      fix: "repair the file Claude Code reads (claude plugin list), then workit upgrade --hosts=claude-code",
    });
  }
  for (const host of INSTALLER_REPAIRS) {
    if (!hosts.includes(host) || conflicted.has(host) || repaired.has(host) || !registered(host))
      continue;
    const repair = planHostOnlyInstall(host, {
      home,
      env,
      cwd: home,
      dir: paths.configDir,
      opencodeConfig: paths.opencodeConfig,
    });
    if (!repair.preview.ok) {
      repaired.add(host);
      plan.failed.push({
        host,
        status: "failed",
        reason: `cannot plan the repair: ${repair.preview.blocked.join("; ")}`,
        fix: `workit upgrade --hosts=${host}`,
      });
      continue;
    }
    if (repair.preview.mutations.length === 0) continue;
    repaired.add(host);
    const hold = held(host);
    if (hold) {
      plan.skipped.push({ host, ...hold });
      continue;
    }
    if (host === "claude-code") {
      const registry = path.join(claudeConfigDir(home, env), "plugins", "installed_plugins.json");
      plan.configDigests[registry] = digest(registry);
    }
    plan.entries.push({
      host,
      selector: firsts.get(host)?.selector ?? `@workit-dev/${host}`,
      latest: registryVersion(run, `@workit-dev/${host}`) ?? "latest",
      commands: repair.preview.mutations.flatMap((mutation) =>
        mutation.type === "install-host" ? mutation.commands : [],
      ),
      repair: true,
      install: { preview: repair.preview, diff: repair.diff },
      fix: `workit upgrade --hosts=${host}`,
    });
  }
  return repaired;
};

/**
 * The CLI, part of every default upgrade: the Workit-owned install under
 * installRoot() (#648). Planned when the owned version is behind the
 * registry, when there is no owned install yet, when other copies (an npm
 * global in a version manager's prefix, a hand-written wrapper) are left to
 * migrate, or when the launcher is missing. A local checkout run with no
 * owned install and no copy is left alone.
 */
export const planCli = (
  plan: UpgradePlan,
  run: ReturnType<typeof runner>,
  deps: UpgradeDeps = {},
): void => {
  const { env } = upgradePaths(deps);
  const paths = ownedPaths(env);
  const owned = ownedVersion(env);
  const copies = migrationCopies(env);
  if (!owned && !copies.length && !cliIsPackaged(deps)) {
    plan.skipped.push({
      host: "cli",
      reason: `running from a local checkout (links preserved); install the owned CLI with ${CLI_FIX}`,
    });
    return;
  }
  const published = registryVersion(run, CLI_PACKAGE);
  if (!published) {
    plan.failed.push({
      host: "cli",
      status: "failed",
      reason: "CLI registry version unavailable; existing installation preserved",
      fix: CLI_FIX,
    });
    return;
  }
  const release = plan.release;
  // npm installs any CLI version, so the CLI takes the target itself.
  const latest = release?.version ?? published;
  const installed = cliInstalled(deps) ?? published;
  const reached =
    owned !== null &&
    !isPast(installed, owned) &&
    (versionAtLeast(owned, latest) || isPast(owned, latest));
  // Never back: nothing older goes over the newest CLI installed here, whoever installed it.
  if (!reached && (isPast(installed, latest) || !versionAtLeast(published, latest))) {
    plan.skipped.push({
      host: "cli",
      reason: `stays on ${installed}: npm's newest CLI is ${published}, and nothing older is installed over it`,
    });
    return;
  }
  if (
    release?.newer &&
    ((plan.waits && !versionAtLeast(installed, latest)) ||
      (release.lacking?.includes("cli") && (!owned || !versionAtLeast(owned, latest))))
  ) {
    plan.skipped.push({
      host: "cli",
      reason: plan.waits
        ? waitsNote(release.newer, plan.waits)
        : `${newerNote(release.newer)}; ${newerAdvice(release.newer)}`,
      fix: RERUN,
    });
    return;
  }
  const trouble = reached ? programTrouble(owned, env) : null;
  // A registry without it would have every upgrade download the rest again, for nothing.
  const program = trouble && programPackage(programTarget());
  const offered = program && run("npm", ["view", `${program}@${owned}`, "version"]);
  const again = offered && offered.status === 0 && offered.stdout.trim() === owned;
  const install = !reached || again === true;
  // Any other failure (a 502, no network) says nothing about what it has.
  const unsure = offered && offered.status !== 0 && !isRegistryNotFound(offered.stderr ?? "");
  const lacks = unsure ? "did not give" : "does not have";
  // A hand-written wrapper at the launcher's place that execs the launcher is ready too.
  const launcherReady =
    isOwnedLauncher(paths.launcher) &&
    !lacksProgram(paths.launcher, env) &&
    (realpathOr(paths.linked) === realpathOr(paths.launcher) || isOwnedWrapper(paths.linked, env));
  if (!install && !copies.length && launcherReady) {
    plan.skipped.push({
      host: "cli",
      reason: `already current (${owned})${trouble ? `; its compiled program ${trouble} and the registry ${lacks} ${program}@${owned}, so Node runs Workit` : ""}`,
    });
    return;
  }
  const target = !reached || !owned ? latest : owned;
  plan.cli = {
    latest: target,
    root: paths.root,
    installed,
    entry: entryOf(versionDir(paths.root, target)),
    install,
    ...(again && trouble ? { program: trouble } : {}),
    copies: copies.map(describeInstall),
  };
};
