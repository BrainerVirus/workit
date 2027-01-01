// The doctor's row for T3 Code: it starts the person's own agents, so Workit works in its threads
// where it is in those agents. The row names the ones that lack it, also with a config folder of their own.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { t3UserdataDir } from "@workit-dev/core/src/hooks/t3-state";
import { detectHosts } from "./detect-hosts";
import type { DoctorCheck } from "./doctor";
import { isClaudeWorkitInstalled, isCodexWorkitInstalled, type HostId } from "./host-install";

/** One agent in T3 Code's settings; an account of its own may have its own config folder (`homePath`). */
type Instance = {
  driver?: string;
  enabled?: boolean;
  config?: { enabled?: boolean; homePath?: string };
};
type Agent = {
  host: HostId;
  driver: string;
  name: string;
  /** Off there until the person adds it. */
  isOptIn?: true;
  /** The variable that T3 Code sets to `homePath`, and who looks for Workit there. */
  own?: [variable: string, has: (home: string, env: NodeJS.ProcessEnv) => boolean];
};
const AGENTS: readonly Agent[] = [
  {
    host: "claude-code",
    driver: "claudeAgent",
    name: "Claude Code",
    own: ["CLAUDE_CONFIG_DIR", isClaudeWorkitInstalled],
  },
  {
    host: "codex",
    driver: "codex",
    name: "Codex",
    own: ["CODEX_HOME", (home, env) => isCodexWorkitInstalled(home, env)],
  },
  { host: "opencode", driver: "opencode", name: "OpenCode", isOptIn: true },
  { host: "antigravity", driver: "antigravity", name: "Antigravity", isOptIn: true },
];

const instancesIn = (data: string): Instance[] => {
  try {
    const settings = JSON.parse(readFileSync(path.join(data, "settings.json"), "utf8"));
    return Object.values(
      (settings.providerInstances ?? {}) as Record<string, Instance | null>,
    ).filter((each) => each !== null);
  } catch {
    // It has all its defaults.
    return [];
  }
};

/** Null where T3 Code never ran. */
export const checkT3Code = ({
  home,
  env,
}: {
  home: string;
  env: NodeJS.ProcessEnv;
}): DoctorCheck | null => {
  const data = t3UserdataDir(home, env);
  if (!existsSync(data)) return null;
  const all = instancesIn(data);
  const found = detectHosts({ home, env });
  const ready: string[] = [];
  const lacking: { name: string; fix: string }[] = [];
  for (const { host, driver, name, own, isOptIn } of AGENTS) {
    if (!found[host].detected) continue;
    const named = all.filter((each) => each.driver === driver);
    const mine = named.length || isOptIn ? named : [{} as Instance];
    const install = `workit install --hosts=${host} --yes`;
    for (const { enabled, config } of mine) {
      if (enabled === false || config?.enabled === false) continue;
      if (isOptIn && !(enabled ?? config?.enabled)) continue;
      const dir = config?.homePath?.trim().replace(/^~(?=$|[\\/])/u, () => home);
      const isIn = own && dir ? own[1](home, { ...env, [own[0]]: dir }) : found[host].configured;
      const label = own && dir ? `${name} (${dir})` : name;
      if (isIn) ready.push(label);
      else
        lacking.push({
          name: label,
          fix: own && dir ? `${install}, with ${own[0]} set to ${dir}` : install,
        });
    }
  }
  const says = [
    ready.length ? `with Workit: ${ready.join(", ")}` : "",
    lacking.length ? `without it: ${lacking.map(({ name }) => name).join(", ")}` : "",
  ].filter(Boolean);
  return {
    id: "t3_code",
    status: lacking.length ? "warn" : ready.length ? "pass" : "info",
    detail: `threads of T3 Code ${says.join("; ") || "have none of the agents that Workit knows"}`,
    ...(lacking.length ? { fix: lacking.map(({ fix }) => fix).join("; ") } : {}),
  };
};
