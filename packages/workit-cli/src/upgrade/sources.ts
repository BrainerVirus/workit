// Which Workit registrations each host holds, as the hosts themselves record them.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  antigravityWorkitPluginDir,
  antigravityWorkitVersion,
  installedAntigravityPaths,
  isWorkitAntigravityPluginDir,
  missingT3AntigravityLinks,
} from "../admin/antigravity-install";
import { type HostId } from "../admin/detect-hosts";
import { claudeWorkitInstalls, hostCommand } from "../admin/host-install";
import { isCurrentWorkitPlugin } from "../admin/registration";
import { isLegacyClaudePlugin } from "../install/legacy-scope";
import { CODEX_INVENTORY_ARGS } from "./codex-inventory";
import {
  CODEX_LEGACY_MARKETPLACE,
  codexMigrationSteps,
  codexPluginRegistered,
} from "./codex-marketplace";
import {
  ANTIGRAVITY_PACKAGE,
  CODEX_MARKETPLACE,
  errorText,
  fixFor,
  object,
  type HostOutcome,
  type Source,
  type runner,
  type upgradePaths,
} from "./shared";

const hasBrokenAntigravityManifest = (dir: string): boolean => {
  const manifest = path.join(dir, "package.json");
  if (!existsSync(manifest)) return false;
  try {
    const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown };
    return pkg.name === ANTIGRAVITY_PACKAGE;
  } catch {
    return false;
  }
};

/** Whether Antigravity has a Workit plugin install (healthy, missing T3 links, or broken). */
export const hasAntigravityInstall = (home: string, env: NodeJS.ProcessEnv): boolean => {
  const canonical = antigravityWorkitPluginDir(home, env);
  return (
    isWorkitAntigravityPluginDir(canonical) ||
    installedAntigravityPaths(home, env).length > 0 ||
    hasBrokenAntigravityManifest(canonical)
  );
};

const classify = (host: HostId, selector: string): Source => ({
  host,
  selector,
  kind:
    selector === `@workit-dev/${host}` ||
    selector === `@workit-dev/${host}@latest` ||
    selector === `npm:@workit-dev/${host}` ||
    selector === `npm:@workit-dev/${host}@latest`
      ? "floating"
      : new RegExp(`^(?:npm:)?@workit-dev/${host}@[^/]+$`).test(selector)
        ? "pinned"
        : "local",
});

// Read only owned registrations. A checkout or intentional exact pin is never
// converted into a floating package as a side effect of upgrading another host.
// Each host is read on its own: one unreadable host fails only that host.
export const sources = (
  paths: ReturnType<typeof upgradePaths>,
  run: ReturnType<typeof runner>,
  hosts: HostId[],
  failed: HostOutcome[],
): Source[] => {
  const { home } = paths;
  const result: Source[] = [];
  const guard = (host: HostId, read: () => void) => {
    if (!hosts.includes(host)) return;
    try {
      read();
    } catch (error) {
      failed.push({
        host,
        status: "failed",
        reason: errorText(error),
        fix: fixFor(host),
      });
    }
  };
  guard("opencode", () => {
    if (existsSync(paths.opencodeConfig + "c"))
      throw new Error(
        "OpenCode JSONC config is present; inspect effective native configuration before updating",
      );
    const oc = object(paths.opencodeConfig);
    if (oc && [oc.plugins, oc.plugin].some((value) => value !== undefined && !Array.isArray(value)))
      throw new Error("OpenCode plugin registrations must be arrays");
    for (const pin of [...(oc?.plugins ?? []), ...(oc?.plugin ?? [])])
      if (typeof pin === "string" && isCurrentWorkitPlugin(pin))
        result.push(classify("opencode", pin));
  });
  guard("codex", () => {
    const listing = run("codex", CODEX_INVENTORY_ARGS);
    if (listing.timedOut) throw new Error(`could not check: ${listing.stderr}`);
    if (listing.status !== 0) {
      // A Codex that was never started: nothing of Workit's to upgrade.
      if (!existsSync(paths.codexHome)) return;
      let available = false;
      try {
        hostCommand("codex", [], { home, env: paths.env });
        available = true;
      } catch {
        /* absent host */
      }
      if (available || existsSync(paths.codexConfig))
        throw new Error("Codex plugin inventory failed; inspect the native host before upgrading");
      return;
    }
    let installed: Record<string, any>[];
    try {
      installed = JSON.parse(listing.stdout).installed ?? [];
    } catch {
      throw new Error("Codex plugin inventory could not be parsed");
    }
    if (!Array.isArray(installed)) throw new Error("Codex plugin inventory is malformed");
    const fromNpm = (plugin: Record<string, any>) =>
      plugin.source?.source === "npm" && plugin.source?.package === "@workit-dev/codex";
    // An npm install under the old marketplace name is moved to workit@workit
    // as one migration, whatever else is registered.
    const legacy = installed.find(
      (plugin) =>
        plugin.name === "workit" &&
        plugin.marketplaceName === CODEX_LEGACY_MARKETPLACE &&
        fromNpm(plugin),
    );
    if (legacy || codexPluginRegistered(paths.codexConfig, CODEX_LEGACY_MARKETPLACE)) {
      // A move that cannot run (a marketplace of the user's holds the new name) fails this host here.
      codexMigrationSteps(paths.codexConfig, { installed: legacy !== undefined });
      result.push({
        host: "codex",
        selector: "@workit-dev/codex",
        kind: legacy ? "floating" : "repair",
        migrate: true,
        ...(legacy?.version ? { installedVersion: legacy.version } : {}),
      });
      return;
    }
    for (const plugin of installed) {
      if (plugin.name !== "workit") continue;
      const source = plugin.source;
      const npm = plugin.marketplaceName === CODEX_MARKETPLACE && fromNpm(plugin);
      result.push({
        ...classify(
          "codex",
          npm ? `${source.package}${source.version ? `@${source.version}` : ""}` : "local",
        ),
        installedVersion: plugin.version,
      });
    }
    // Registered in config.toml but the plugin cache is missing, so the
    // inventory omits it: reinstall with Codex's own add command.
    if (
      !result.some((found) => found.host === "codex") &&
      codexPluginRegistered(paths.codexConfig, CODEX_MARKETPLACE)
    )
      result.push({
        host: "codex",
        selector: "@workit-dev/codex",
        kind: "repair",
      });
  });
  guard("claude-code", () => {
    // User-scope installs only: a project install belongs to that project.
    // An old-scope (14.x) plugin's version is not comparable with a 1.x
    // release, so it is updated, never "already current".
    for (const install of claudeWorkitInstalls(home, paths.env, null))
      result.push({
        host: "claude-code",
        selector: install.id,
        kind: "floating",
        installedVersion: isLegacyClaudePlugin(install.installPath)
          ? undefined
          : (install.version ?? undefined),
      });
  });
  guard("antigravity", () => {
    const canonical = antigravityWorkitPluginDir(home, paths.env);
    if (isWorkitAntigravityPluginDir(canonical)) {
      const installedVersion = antigravityWorkitVersion(home, paths.env) ?? undefined;
      const missingLinks = missingT3AntigravityLinks(home, paths.env);
      result.push({
        host: "antigravity",
        selector: ANTIGRAVITY_PACKAGE,
        kind: missingLinks.length > 0 ? "repair" : "floating",
        ...(installedVersion ? { installedVersion } : {}),
      });
      return;
    }
    if (hasAntigravityInstall(home, paths.env)) {
      result.push({
        host: "antigravity",
        selector: ANTIGRAVITY_PACKAGE,
        kind: "repair",
      });
    }
  });
  return result;
};
