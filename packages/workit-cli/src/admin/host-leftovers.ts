// What a Workit install left with a host's own plugin manager, and the host
// commands that take it out: Codex's plugin, marketplace and copied agents,
// and Claude Code's marketplace. Pure readers of the host's files: uninstall
// plans from them, and reads them again to tell what a stopped run left.
import { lstatSync, readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import {
  CODEX_AGENT_MARKER,
  CODEX_LEGACY_MARKETPLACE,
  CODEX_MARKETPLACE,
  codexMarketplace,
  codexMarketplaceClone,
  codexWorkitPlugins,
} from "../upgrade/codex-marketplace";
import {
  CLAUDE_MARKETPLACE_NAME,
  claudeConfigDir,
  isCanonicalCodexPackage,
  type ClaudeWorkitInstall,
} from "./host-install";

/** The repository Workit's install adds as a marketplace, as a URL, an SSH address or `owner/repo`. */
const WORKIT_REPO = /(?:^|[/:])brainervirus\/workit(?:\.git)?\/?$/iu;

/** One host command that removes a part of Workit; `left` names that part. */
export type RemovalStep = { args: string[]; path: string; left: string };

/** A marketplace that carries Workit's name or serves someone else, and stays. */
export type KeptPart = { path: string; detail: string };

/**
 * The Codex commands that remove Workit, under its present and its earlier
 * marketplace name. The plugin goes first: `codex plugin remove` also works
 * without its marketplace, and removing a marketplace that is not there fails.
 */
export const codexRemoval = (codexHome: string): { steps: RemovalStep[]; kept: KeptPart[] } => {
  const names = [CODEX_MARKETPLACE, CODEX_LEGACY_MARKETPLACE];
  const steps: RemovalStep[] = codexWorkitPlugins(codexHome)
    .filter(
      ({ marketplace, cache, versions }) =>
        names.includes(marketplace) ||
        versions.some((version) => isCanonicalCodexPackage(path.join(cache, version))),
    )
    .map(({ id, cache }) => ({
      args: ["plugin", "remove", id],
      path: cache,
      left: `plugin ${id}`,
    }));
  const kept: KeptPart[] = [];
  for (const name of names) {
    const configured = codexMarketplace(codexHome, name);
    const clone = codexMarketplaceClone(codexHome, name);
    if (!configured && !existsSync(clone)) continue;
    const args = ["plugin", "marketplace", "remove", name];
    // A `workit` marketplace from elsewhere (a checkout) is not the one install adds.
    if (configured && name === CODEX_MARKETPLACE && !WORKIT_REPO.test(configured.source))
      kept.push({
        path: path.join(codexHome, "config.toml"),
        detail: `kept: the marketplace ${name} comes from ${configured.source || "another source"}, which Workit's install did not add; \`codex ${args.join(" ")}\` removes it`,
      });
    else steps.push({ args, path: clone, left: `marketplace ${name}` });
  }
  return { steps, kept };
};

/** The agent files the Workit plugin copied for Codex; a same-named file without its marker is the user's. */
export const codexAgentFiles = (codexHome: string): string[] => {
  const dir = path.join(codexHome, "agents");
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => /^workit-[\w-]+\.toml$/u.test(name));
  } catch {
    return [];
  }
  return names
    .toSorted()
    .map((name) => path.join(dir, name))
    .filter(isWorkitCodexAgent);
};

export const isWorkitCodexAgent = (file: string): boolean => {
  try {
    return (
      lstatSync(file).isFile() && readFileSync(file, "utf8").startsWith(`${CODEX_AGENT_MARKER} `)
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

export const claudeMarketplacesFile = (home: string, env: NodeJS.ProcessEnv): string =>
  path.join(claudeConfigDir(home, env), "plugins", "known_marketplaces.json");

/**
 * The command that removes Claude Code's `workit` marketplace, null when it is
 * not there or not the one Workit's install adds. Claude Code drops a removed
 * marketplace's plugins, so it stays while a Workit install not in `removing`
 * (another project's) updates from it.
 */
export const claudeMarketplaceRemoval = (
  home: string,
  env: NodeJS.ProcessEnv,
  removing: readonly ClaudeWorkitInstall[],
): { step: RemovalStep } | { kept: KeptPart } | null => {
  const file = claudeMarketplacesFile(home, env);
  const source = field(field(readJson(file), CLAUDE_MARKETPLACE_NAME), "source");
  const from = field(source, "repo") ?? field(source, "url");
  if (typeof from !== "string" || !WORKIT_REPO.test(from)) return null;
  const id = `workit@${CLAUDE_MARKETPLACE_NAME}`;
  const registry = readJson(
    path.join(claudeConfigDir(home, env), "plugins/installed_plugins.json"),
  );
  const records = field(field(registry, "plugins"), id);
  const others = (Array.isArray(records) ? records : []).filter((record) => {
    const scope = field(record, "scope") ?? "user";
    return (
      scope !== "user" &&
      !removing.some(
        (install) =>
          install.id === id &&
          install.scope === scope &&
          install.projectPath === (field(record, "projectPath") ?? null),
      )
    );
  });
  if (others.length > 0) {
    const where = others.map((record) => field(record, "projectPath") ?? field(record, "scope"));
    return {
      kept: {
        path: file,
        detail: `kept: Workit installs elsewhere update from the marketplace ${CLAUDE_MARKETPLACE_NAME} (${where.join(", ")}); run \`workit uninstall --hosts=claude-code\` there first`,
      },
    };
  }
  return {
    step: {
      args: ["plugin", "marketplace", "remove", CLAUDE_MARKETPLACE_NAME],
      path: file,
      left: `marketplace ${CLAUDE_MARKETPLACE_NAME}`,
    },
  };
};
