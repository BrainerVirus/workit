// The OpenCode leg of the local bench (docs/agents/eval.md): one
// `opencode run --format json` per case with the Workit OpenCode plugin pinned
// from the checkout under test, on free models in order: the next one takes
// over when one reports its limit. The paid go provider runs only when a flag
// asks for it.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import type { EvalCase } from "./cases";
import { runErrorOf } from "./grade";
import { passed } from "./isolation";
import type { World } from "./scaffold";

export type Provider = { name: "free" | "go"; model: string };

/** The free models a run without `--model` goes through, in order (`--models` replaces the list). */
export const FREE_MODELS = [
  "opencode/muse-ember-1.1-free",
  "commandcode/flint-v1.1:free",
  "commandcode/glyph-cluster:free",
  "commandcode/beam-contributor:free",
];

/**
 * Every agent OpenCode 2.6.7 builds in, each pinned to the run's model. The
 * hidden ones (title, compaction, summary) else pick a model themselves: for a
 * title a small, paid one of the same provider.
 */
const BUILT_IN = ["build", "plan", "general", "explore", "title", "compaction", "summary"];

/** The ids that cost nothing: OpenCode's `opencode/…-free` and Command Code's `commandcode/…:free`. */
const FREE_ID = /^(?:opencode\/[\w.-]+-free|commandcode\/[\w./-]+:free)$/u;

/** `deepseek-v4.1-flash` on each provider: `opencode/deepseek-v4.1-flash-free` and `opencode-go/deepseek-v4.1-flash`. */
export const providersFor = (model: string): [Provider, Provider] => [
  { name: "free", model: `opencode/${model}-free` },
  { name: "go", model: `opencode-go/${model}` },
];

/**
 * What the flags let a run call, in order, or why they are refused. Only free
 * ids, unless `--provider go` asks for the paid one: a limit never leads to it.
 */
export const providersOf = (flags: {
  model?: string;
  models?: string;
  provider?: string;
}): Provider[] | string => {
  const { model, models, provider } = flags;
  if (model !== undefined && models !== undefined) return "--model and --models exclude each other";
  if (provider === "go")
    return model === undefined || model.includes("/")
      ? "--provider go needs --model <name> without a provider"
      : [providersFor(model)[1]];
  const one = model?.includes("/") ? model : model && providersFor(model)[0].model;
  const ids = one ? [one] : (models?.split(",").filter(Boolean) ?? FREE_MODELS);
  const paid = ids.filter((id) => !FREE_ID.test(id));
  if (ids.length === 0) return "--models names no model";
  if (paid.length > 0)
    return `not a free model: ${paid.join(", ")} (opencode/<name>-free or commandcode/<name>:free)`;
  return [...new Set(ids)].map((id) => ({ name: "free", model: id }));
};

const COMMANDCODE = "@brainervirus/opencode-commandcode";

/**
 * The newest installed copy of the plugin that serves `commandcode/…`: its
 * install dir (what it imports sits there too) and the package in it. Null
 * when it is not installed: its models are then unavailable.
 */
export const commandcodePlugin = (home: string): { dir: string; plugin: string } | null => {
  const [scope = "", name = ""] = COMMANDCODE.split("/");
  const cache = path.join(home, ".cache", "opencode", "npm", scope);
  const list = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
  const found = list(cache)
    .filter((entry) => entry.startsWith(`${name}@`))
    .flatMap((entry) => list(path.join(cache, entry)).map((at) => ({ at, entry })))
    .toSorted((a, b) => Number(b.at) - Number(a.at))
    .map(({ at, entry }) => path.join(cache, entry, at))
    .map((dir) => ({ dir, plugin: path.join(dir, "node_modules", scope, name) }))
    .find(({ plugin }) => existsSync(path.join(plugin, "package.json")));
  return found ?? null;
};

const LIMIT =
  /provider\.(quota|free-limit)|\b429\b|FreeUsageLimit|rate.?limit|quota|usage limit|too many requests/i;

/** OpenCode has no such model now (withdrawn, or its plugin is missing): passed over like a limited one. */
const UNAVAILABLE = /provider\.no-route/u;

/** OpenCode serves no free model of its own to an account that has its Go plan (seen on 2.6.7). */
const GO_ACTIVE = /provider\.go-active|OpenCode Go is active/iu;

/** Why a model was passed over, for a person: the cause first, then the provider's words. */
export const passedOver = (limit: { provider: string; model?: string; error: string }): string =>
  `${limit.model ?? limit.provider}: ${GO_ACTIVE.test(limit.error) ? "this account has OpenCode Go, and OpenCode gives such an account no free models: " : ""}${limit.error}`;

/** The rate or quota limit a run stopped on (or that its model is unavailable), or null. */
export const limitOf = (transcript: string, stderr: string): string | null => {
  const error = runErrorOf(transcript);
  if (error !== null) return LIMIT.test(error) || UNAVAILABLE.test(error) ? error : null;
  const line = stderr.split("\n").find((each) => LIMIT.test(each));
  return line === undefined ? null : line.trim().slice(0, 300);
};

/** Claude Code tool names (the cases' `allowedTools`) as OpenCode permission actions. */
const ACTIONS: Record<string, string[]> = {
  Bash: ["shell"],
  Agent: ["subagent"],
  Read: ["read"],
  Edit: ["edit", "patch"],
  Write: ["write"],
  Glob: ["glob"],
  Grep: ["grep"],
  Skill: ["skill"],
};

type Rule = { action: string; resource: string; effect: "allow" | "deny" };

/** Deny everything, then allow the case's tools; the last matching rule wins. Workit's own tools stay allowed. */
const permissionsFor = (tools: string[]): Rule[] => [
  { action: "*", resource: "*", effect: "deny" },
  { action: "workit_*", resource: "*", effect: "allow" },
  ...tools.flatMap((tool): Rule[] => {
    const scoped = /^(\w+)\((.*)\)$/.exec(tool);
    const name = scoped?.[1] ?? tool;
    const resource = scoped?.[2] ?? "*";
    return (ACTIONS[name] ?? [name.toLowerCase()]).map((action) => ({
      action,
      resource,
      effect: "allow",
    }));
  }),
];

/**
 * The world's OpenCode config dir (`XDG_CONFIG_HOME/opencode`): only the
 * plugins (Workit's first), the case's tools and its step cap, and one model of
 * one provider for whatever OpenCode asks a model for. The repo gets a
 * Workit store, as a repo in use has one: without it Workit keeps nothing and
 * sends the text for that.
 */
export const writeOpencodeConfig = (
  world: World,
  spec: EvalCase,
  tools: string[],
  pluginDirs: string[],
  model: string,
): string => {
  mkdirSync(path.join(world.repo, ".git", "workit"), { recursive: true });
  const home = path.join(world.dir, "xdg");
  mkdirSync(path.join(home, "opencode"), { recursive: true });
  writeFileSync(
    path.join(home, "opencode", "opencode.json"),
    `${JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: pluginDirs.map((dir) => pathToFileURL(dir).href),
        permissions: permissionsFor(tools),
        model,
        policies: [
          { action: "provider.use", resource: "*", effect: "deny" },
          { action: "provider.use", resource: model.split("/")[0], effect: "allow" },
        ],
        agents: Object.fromEntries(
          BUILT_IN.map((id) => [
            id,
            { model, ...(id === "build" ? { steps: spec.maxTurns ?? 10 } : {}) },
          ]),
        ),
      },
      null,
      2,
    )}\n`,
  );
  return home;
};

/**
 * Args for `opencode run`: on turn 2+ of a multi-turn case, `session`
 * continues the same session (`--session <id>`, or `--continue` if no id was
 * seen).
 */
export const opencodeArgs = (provider: Provider, session?: string | null): string[] => [
  "run",
  "--standalone",
  "--format",
  "json",
  "--auto",
  "--archived",
  "--model",
  provider.model,
  ...(session === undefined || session === null
    ? []
    : session
      ? ["--session", session]
      : ["--continue"]),
];

/**
 * The host's environment: what every host gets (isolation.ts `passed`), and nothing of your config, Claude
 * Code skills, provider keys or parent session. The one login a run has is the
 * copy of its provider's credential (isolation.ts). OpenCode takes its project
 * dir from PWD, and the plugin would put an installed Workit CLI first on
 * PATH: both point at the world.
 */
export const opencodeEnv = (
  base: Record<string, string>,
  configHome: string,
  world: World,
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (passed(key)) env[key] = value;
  env.PWD = world.repo;
  env.WORKIT_INSTALL_ROOT = path.join(world.dir, "install");
  env.XDG_CONFIG_HOME = configHome;
  env.OPENCODE_DISABLE_CLAUDE_CODE = "1";
  env.OPENCODE_DISABLE_AUTOUPDATE = "1";
  return env;
};
