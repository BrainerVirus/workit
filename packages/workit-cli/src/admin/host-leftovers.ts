// What a Workit install left with a host's own plugin manager, and the host
// commands that take it out: Codex's plugin, marketplace and copied agents,
// and Claude Code's marketplace. Pure readers of the host's files: uninstall
// plans from them, and reads them again to tell what a stopped run left.
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  CODEX_AGENT_FILES,
  CODEX_AGENT_MARKER,
  CODEX_MARKETPLACES,
  codexMarketplaceClone,
  codexMarketplaceDoubt,
  codexPluginDoubt,
  codexWorkitPlugins,
  isWorkitRepository,
} from "../upgrade/codex-marketplace";
import {
  CLAUDE_MARKETPLACE_NAME,
  claudeConfigDir,
  claudeFilesMissing,
  claudeMarketplacesFile,
  claudeMarketplaceSource,
  type ClaudeWorkitInstall,
} from "./host-install";

/** One host command that removes a part of Workit; `left` names that part. */
type RemovalStep = { args: string[]; path: string; left: string };

/** A plugin or marketplace with Workit's name that is not proven to be Workit's, and stays. */
type KeptPart = { path: string; detail: string };

/** What a host's plugin manager has under Workit's names: what goes, and what stays and why. */
type Removal = { steps: RemovalStep[]; kept: KeptPart[] };

const keptPart = (file: string, what: string, why: string, command: string): KeptPart => ({
  path: file,
  detail: `kept: the ${what} is not proven to be Workit's (${why}); \`${command}\` removes it if you do not need it`,
});

/**
 * The Codex commands that remove Workit, under its present and its earlier
 * marketplace name. The plugin goes first: `codex plugin remove` also works
 * without its marketplace, and removing a marketplace that is not there fails.
 */
export const codexRemoval = (codexHome: string): Removal => {
  const config = path.join(codexHome, "config.toml");
  const steps: RemovalStep[] = [];
  const kept: KeptPart[] = [];
  for (const plugin of codexWorkitPlugins(codexHome)) {
    const args = ["plugin", "remove", plugin.id];
    const doubt = codexPluginDoubt(codexHome, plugin);
    if (doubt === null) steps.push({ args, path: plugin.cache, left: `plugin ${plugin.id}` });
    // A `workit` from any other marketplace is plainly the user's: no row.
    else if (CODEX_MARKETPLACES.includes(plugin.marketplace))
      kept.push(keptPart(config, `plugin ${plugin.id}`, doubt, `codex ${args.join(" ")}`));
  }
  for (const name of CODEX_MARKETPLACES) {
    const args = ["plugin", "marketplace", "remove", name];
    const doubt = codexMarketplaceDoubt(codexHome, name);
    if (doubt === null)
      steps.push({
        args,
        path: codexMarketplaceClone(codexHome, name),
        left: `marketplace ${name}`,
      });
    else if (doubt !== undefined)
      kept.push(keptPart(config, `marketplace ${name}`, doubt, `codex ${args.join(" ")}`));
  }
  return { steps, kept };
};

/** The agent files the Workit plugin copied for Codex; one without its marker, or of another name, is the user's. */
export const codexAgentFiles = (codexHome: string): string[] =>
  CODEX_AGENT_FILES.map((name) => path.join(codexHome, "agents", name)).filter(isWorkitCodexAgent);

export const isWorkitCodexAgent = (file: string): boolean => {
  try {
    return (
      CODEX_AGENT_FILES.includes(path.basename(file)) &&
      lstatSync(file).isFile() &&
      readFileSync(file, "utf8").startsWith(`${CODEX_AGENT_MARKER} `)
    );
  } catch {
    return false;
  }
};

/** What Codex still has of Workit and the commands that remove it, for a row that could not. */
export const codexStillThere = (codexHome: string): string => {
  const { steps } = codexRemoval(codexHome);
  const agents = codexAgentFiles(codexHome).length;
  const left = [
    ...steps.map((step) => step.left),
    ...(agents > 0
      ? [`${agents} agent file${agents === 1 ? "" : "s"} (${path.join(codexHome, "agents")})`]
      : []),
  ];
  const commands = steps.map((step) => `codex ${step.args.join(" ")}`).join(" && ");
  return `still there: ${left.join(", ")}${commands ? `; \`${commands}\` removes what Codex manages, and running this again removes the rest` : ""}`;
};

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;

/**
 * The command that removes Claude Code's `workit` marketplace once the
 * installs in `removing` are gone, and what stays under Workit's name. Claude
 * Code drops a removed marketplace's plugins, so it stays while any other
 * plugin (another project's Workit too) comes from it.
 */
export const claudeRemoval = (
  home: string,
  env: NodeJS.ProcessEnv,
  removing: readonly ClaudeWorkitInstall[],
): Removal => {
  const file = claudeMarketplacesFile(home, env);
  const registry = path.join(claudeConfigDir(home, env), "plugins", "installed_plugins.json");
  const name = CLAUDE_MARKETPLACE_NAME;
  const plugins = field(readJson(registry), "plugins");
  const kept: KeptPart[] = [];
  const users: string[] = [];
  const source = claudeMarketplaceSource(home, env, name);
  const workits = source === null || isWorkitRepository(source);
  for (const [id, records] of Object.entries(plugins ?? {})) {
    if (!id.endsWith(`@${name}`) || !Array.isArray(records)) continue;
    for (const record of records) {
      const scope = String(field(record, "scope") ?? "user");
      const project = field(record, "projectPath") ?? null;
      const going = removing.some(
        (install) =>
          install.id === id &&
          install.scope === scope &&
          (scope === "user" || install.projectPath === project),
      );
      const own = id === `workit@${name}`;
      const missing = claudeFilesMissing(field(record, "installPath"));
      // Workit's own record without its files loads nothing, so it holds nothing back.
      if (going || (own && workits && missing && scope === "user")) continue;
      users.push(typeof project === "string" ? `${id} in ${project}` : id);
      if (own && scope === "user")
        kept.push(
          keptPart(
            registry,
            `plugin ${id}`,
            missing
              ? `its files are missing and its marketplace comes from ${source}`
              : "its files do not name Workit's repository",
            `claude plugin uninstall ${id} --scope user`,
          ),
        );
    }
  }
  if (source === null) return { steps: [], kept };
  const args = ["plugin", "marketplace", "remove", name];
  const command = `claude ${args.join(" ")}`;
  if (!workits)
    kept.push(
      keptPart(
        file,
        `marketplace ${name}`,
        `it comes from ${source}, not from Workit's repository`,
        command,
      ),
    );
  else if (users.length > 0)
    kept.push({
      path: file,
      detail: `kept: other plugins come from the marketplace ${name} (${users.join(", ")}); uninstall them first, then \`${command}\` removes it`,
    });
  else return { steps: [{ args, path: file, left: `marketplace ${name}` }], kept };
  return { steps: [], kept };
};
