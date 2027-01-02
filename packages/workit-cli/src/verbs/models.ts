// `workit models show [--role <r>] [--tier <t>] [--host <h>]` (#395): the
// model and effort each role runs on for a host, from `models.roles` in
// workspaces.json (workspace, then global default), then Claude Code's
// built-in defaults. Skills call it
// to know what to pass as `model` (and `effort`) when they spawn a role. A
// role's list falls back past a provider exhausted by a usage limit (#655);
// `exhausted` lists those providers and their resets. Per host and role it
// says how the model reaches a spawn (`agent file`, `spawn fill` or
// `advisory`, D1). `workit models clear
// <provider[/model]>` ends a usage-limit mark by hand, for a limit that was
// lifted early where no hook saw a later answer.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ENFORCEMENT_HOSTS,
  MODEL_ROLES,
  MODEL_TIERS,
  REVIEW_TIERS,
  ROLE_SELECTORS,
  fallbackText,
  leadSwitchNotice,
  resolveAvailableRoleModel,
  resolveLeadModel,
  resolveLeadModels,
  resolveRoleModel,
  resolveRoleModels,
  roleEnforcement,
  roleForAgentType,
  roleModelIssues,
  t3OptionKey,
  whenUsedUp,
  type AnyRoleTier,
  type Enforcement,
  type ModelRole,
  type WhenUsedUp,
} from "@workit-dev/core/src/core/role-models";
import {
  clearExhausted,
  exhaustedProviders,
  shortTime,
  inOwnWords,
} from "@workit-dev/core/src/core/model-fallback";
import { actorFromEnv } from "@workit-dev/core/src/ledger";
import { emit, fail, ok, type Io } from "../output";

const USAGE =
  "workit models show [--role <role>] [--tier <tier>] [--host <host>] [--report [--days <n>]] [--json]";

const CLEAR_USAGE = "workit models clear <provider[/model]> [--json]";

const flag = (argv: string[], name: string): string | null | Error => {
  const at = argv.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  if (at < 0) return null;
  const value = argv[at].includes("=") ? argv[at].slice(name.length + 1) : argv[at + 1];
  return value && !value.startsWith("--") ? value : new Error(`${name} needs a value`);
};

type Row = {
  model: string | null;
  effort: string | null;
  provider?: string;
  source: string;
  fallbacks?: Array<{ model: string; effort: string | null; provider?: string }>;
  fallback?: string;
};
type HostEnforcement = Record<string, Enforcement>;

const enforcementText = (hosts: HostEnforcement): string => {
  const of = (kind: Enforcement) => Object.keys(hosts).filter((host) => hosts[host] === kind);
  return (["agent file", "spawn fill", "advisory"] as const)
    .filter((kind) => of(kind).length)
    .map((kind) => `${kind} on ${of(kind).join(", ")}`)
    .join("; ");
};

const formatModelRef = (entry: {
  model: string;
  effort: string | null;
  provider?: string;
}): string =>
  entry.provider
    ? `${entry.provider}:${entry.model}${entry.effort ? ` (${t3OptionKey(entry.provider)}=${entry.effort})` : ""}`
    : `${entry.model}${entry.effort ? ` (effort ${entry.effort})` : ""}`;

const line = (label: string, entry: Row, hosts?: HostEnforcement): string =>
  `  ${label}: ${
    entry.model
      ? `${formatModelRef({ model: entry.model, effort: entry.effort, provider: entry.provider })}  [${entry.source}]`
      : "host default (nothing configured)"
  }${hosts ? `; ${enforcementText(hosts)}` : ""}${
    entry.fallbacks?.length
      ? `\n    fallback: ${entry.fallbacks.map(formatModelRef).join(" -> ")}`
      : ""
  }${entry.fallback ? `\n    ${entry.fallback}` : ""}`;

type AgentUse = {
  role: string | null;
  defaults: string[];
  models: Record<string, number>;
  flagged: string[];
};

/** Models the assistant messages of one subagent transcript ran on. */
const modelsOf = (file: string): Set<string> => {
  const found = new Set<string>();
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return found;
  }
  for (const row of text.split("\n"))
    if (row.includes('"type":"assistant"'))
      try {
        const model = (JSON.parse(row) as { message?: { model?: unknown } }).message?.model;
        if (typeof model === "string" && model && !model.startsWith("<")) found.add(model);
      } catch {
        // a torn line is not a model
      }
  return found;
};

/** Does the model a subagent ran on (`claude-sonnet-5-5`) match a configured one (`sonnet`)? */
const matches = (ran: string, configured: string): boolean =>
  ran.toLowerCase().includes(configured.toLowerCase());

/**
 * Claude Code's subagent transcripts (`<projects>/<project>/<session>/subagents/
 * agent-<id>.{meta.json,jsonl}`) from the last `days` days: the models each
 * agent type ran on, flagged when one is not the role's configured default.
 */
const usageReport = (cwd: string, env: NodeJS.ProcessEnv, days: number) => {
  const projects = path.join(
    env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".claude"),
    "projects",
  );
  const since = Date.now() - days * 86_400_000;
  const types: Record<string, AgentUse> = {};
  let agents = 0;
  const dirs = (dir: string): string[] => {
    try {
      return readdirSync(dir).map((name) => path.join(dir, name));
    } catch {
      return [];
    }
  };
  for (const project of dirs(projects))
    for (const session of dirs(project))
      for (const meta of dirs(path.join(session, "subagents")).filter((f) =>
        f.endsWith(".meta.json"),
      )) {
        try {
          if (statSync(meta).mtimeMs < since) continue;
          const agentType = (JSON.parse(readFileSync(meta, "utf8")) as { agentType?: unknown })
            .agentType;
          const transcript = meta.replace(/\.meta\.json$/, ".jsonl");
          if (typeof agentType !== "string" || !existsSync(transcript)) continue;
          const ran = modelsOf(transcript);
          if (!ran.size) continue;
          agents += 1;
          const selector = roleForAgentType(agentType);
          const entry = (types[agentType] ??= {
            role: selector?.role ?? null,
            defaults: selector
              ? [
                  ...new Set(
                    (selector.role === "implementer"
                      ? MODEL_TIERS.map((tier) => ({ ...selector, tier }))
                      : [selector]
                    ).flatMap((one) => resolveRoleModel(cwd, one, "claude_code")?.model ?? []),
                  ),
                ]
              : [],
            models: {},
            flagged: [],
          });
          for (const model of ran) {
            entry.models[model] = (entry.models[model] ?? 0) + 1;
            // First sight of this model for the entry: flag it once if no default matches.
            if (
              entry.models[model] === 1 &&
              entry.defaults.length &&
              !entry.defaults.some((d) => matches(model, d))
            )
              entry.flagged.push(model);
          }
        } catch {
          // an unreadable transcript is skipped
        }
      }
  return { days, agents, types };
};

const AT_LIMIT: Readonly<Record<WhenUsedUp, string>> = {
  ask: "one line names the next model and /wk-next-model",
  auto: "the session goes on with the next model, whose provider gets the whole conversation, and comes back after the reset",
  off: "nothing",
};

type Marks = ReturnType<typeof exhaustedProviders>;
/** As the person wants to read them: `models.whenUsedUp: "off"` leaves out the host's sentence, which may advise another model. */
const asWanted = (marks: Marks, cwd: string): Marks =>
  whenUsedUp(cwd) === "off" ? marks.map(inOwnWords) : marks;
const markLines = (marks: Marks): string[] =>
  marks.map(
    (one) =>
      `  ${one.provider}: ${one.lasting ? "no reset" : `until ${shortTime(one.until)}`}  [${one.reason}]${one.covers === "unknown" && one.model ? `; hit by ${one.model}` : ""}`,
  );

/** `models clear`: the limit is over, whatever its reset said. */
const clear = (args: string[], io: Io): number => {
  const [name, ...more] = args;
  if (!name?.trim() || name.startsWith("-") || more.length)
    return emit(
      io,
      fail("invalid_input", `usage: ${CLEAR_USAGE}`, {
        unblock: "workit models show  # lists the exhausted providers",
      }),
    );
  const cleared = asWanted(clearExhausted(name), io.cwd);
  const exhausted = asWanted(exhaustedProviders(), io.cwd);
  return emit(io, ok({ cleared, exhausted }), (data) => [
    ...(data.cleared.length
      ? ["cleared (usage limit):", ...markLines(data.cleared)]
      : [`nothing to clear: no usage limit is marked for ${name}`]),
    ...(data.exhausted.length
      ? ["still exhausted:", ...markLines(data.exhausted)]
      : ["still exhausted: none"]),
  ]);
};

export async function run(argv: string[], io: Io): Promise<number> {
  const [sub, ...args] = argv.filter((arg) => arg !== "--json");
  if (sub === "clear") return clear(args, io);
  if (sub !== "show")
    return emit(
      io,
      fail("invalid_input", `usage: ${USAGE} | ${CLEAR_USAGE}`, { unblock: "workit help models" }),
    );
  const role = flag(args, "--role");
  const tier = flag(args, "--tier");
  const hostFlag = flag(args, "--host");
  const daysFlag = flag(args, "--days");
  for (const value of [role, tier, hostFlag, daysFlag])
    if (value instanceof Error) return emit(io, fail("invalid_input", value.message));
  if (role && !(MODEL_ROLES as readonly string[]).includes(role as string))
    return emit(io, fail("invalid_input", `unknown role ${role}: ${MODEL_ROLES.join(", ")}`));
  const validTiers = [...new Set([...MODEL_TIERS, ...REVIEW_TIERS])];
  if (tier && !validTiers.includes(tier as AnyRoleTier))
    return emit(io, fail("invalid_input", `unknown tier ${tier}: ${validTiers.join(", ")}`));
  const days = daysFlag === null ? 7 : Number(daysFlag);
  if (!Number.isFinite(days) || days <= 0)
    return emit(io, fail("invalid_input", "--days needs a positive number"));
  if (args.includes("--report")) {
    const report = usageReport(io.cwd, io.env, days);
    return emit(io, ok(report), (data) => [
      `subagent models over the last ${data.days} days (${data.agents} agents)`,
      ...Object.entries(data.types).flatMap(([type, use]) => [
        `  ${type}${use.role ? ` (role ${use.role}, default ${use.defaults.join("/") || "host default"})` : ""}: ${Object.entries(
          use.models,
        )
          .map(([model, count]) => `${model} x${count}`)
          .join(", ")}`,
        ...use.flagged.map((model) => `    flag: ran on ${model}, not the role default`),
      ]),
    ]);
  }
  const envHost = actorFromEnv(io.env).host;
  const host = (hostFlag as string | null) ?? (envHost === "cli" ? "claude_code" : envHost);
  const t3 =
    host === "t3code" ||
    host.endsWith("_t3") ||
    (!hostFlag && Boolean(io.env.T3CODE_THREAD_ID?.trim()));
  const extraFallbacks = (
    all: Array<{ model: string; effort: string | null; provider?: string }>,
    activeModel: string,
    activeProvider?: string,
  ) =>
    all
      .filter((one) => one.model !== activeModel || one.provider !== activeProvider)
      .map((one) => ({
        model: one.model,
        effort: one.effort,
        ...(one.provider ? { provider: one.provider } : {}),
      }));
  const row = (selector: { role: ModelRole; tier?: AnyRoleTier }): Row => {
    const all = resolveRoleModels(io.cwd, selector, host, undefined, t3);
    const chosen = resolveAvailableRoleModel(io.cwd, selector, host, new Date(), undefined, t3);
    if (!chosen) return { model: null, effort: null, source: "none" };
    const fallback = fallbackText(chosen, whenUsedUp(io.cwd));
    const fallbacks = extraFallbacks(all, chosen.model, chosen.provider);
    return {
      model: chosen.model,
      effort: chosen.effort,
      ...(chosen.provider ? { provider: chosen.provider } : {}),
      source: chosen.source,
      ...(fallbacks.length ? { fallbacks } : {}),
      ...(fallback ? { fallback } : {}),
    };
  };
  const hostsFor = (selector: Parameters<typeof roleEnforcement>[1]): HostEnforcement =>
    Object.fromEntries(
      ENFORCEMENT_HOSTS.map((each) => [each, roleEnforcement(io.cwd, selector, each)]),
    );
  const roles: Record<string, Row | Record<string, Row>> = {};
  const enforcement: Record<string, HostEnforcement> = {};
  const JUDGE_ROLES = new Set(["verifier", "reviewer"]);
  for (const selector of ROLE_SELECTORS) {
    if (role && selector.role !== role) continue;
    if (selector.tier) {
      if (tier && selector.tier !== tier) continue;
      const tiers = (roles[selector.role] ??= {}) as Record<string, Row>;
      tiers[selector.tier] = row(selector);
      enforcement[`${selector.role} ${selector.tier}`] = hostsFor(selector);
    } else if (typeof tier === "string" && JUDGE_ROLES.has(selector.role)) {
      const tiered = { role: selector.role, tier: tier as AnyRoleTier };
      const tiers = (roles[selector.role] ??= {}) as Record<string, Row>;
      tiers[tier] = row(tiered);
      enforcement[`${selector.role} ${tier}`] = hostsFor(tiered);
    } else {
      roles[selector.role] = row(selector);
      enforcement[selector.role] = hostsFor(selector);
    }
  }
  const leadAll = role ? [] : resolveLeadModels(io.cwd, host, undefined, t3);
  const leadChosen = role ? null : resolveLeadModel(io.cwd, host, undefined, t3);
  const leadFallbacks = leadChosen
    ? extraFallbacks(leadAll, leadChosen.model, leadChosen.provider)
    : [];
  const lead: Row | null = role
    ? null
    : leadChosen
      ? {
          model: leadChosen.model,
          effort: leadChosen.effort,
          ...(leadChosen.provider ? { provider: leadChosen.provider } : {}),
          source: leadChosen.source,
          ...(leadFallbacks.length ? { fallbacks: leadFallbacks } : {}),
        }
      : { model: null, effort: null, source: "none" };
  if (lead) enforcement.lead = hostsFor("lead");
  const issues = roleModelIssues(io.cwd);
  const exhausted = asWanted(exhaustedProviders(), io.cwd);
  const leadSwitch = lead ? leadSwitchNotice(io.cwd, host, null) : null;
  const data = {
    host,
    ...(lead ? { lead, whenUsedUp: whenUsedUp(io.cwd) } : {}),
    roles,
    enforcement,
    exhausted,
    ...(leadSwitch ? { leadSwitch } : {}),
    ...(issues.length ? { issues } : {}),
  };
  return emit(io, ok(data), (shown) => [
    `models for ${shown.host} (a model the spawn names wins)`,
    ...(shown.lead ? [line("lead", shown.lead, shown.enforcement.lead)] : []),
    ...(shown.whenUsedUp && (shown.host === "opencode" || shown.whenUsedUp !== "ask")
      ? [`    at a usage limit: ${AT_LIMIT[shown.whenUsedUp]} (models.whenUsedUp)`]
      : []),
    ...Object.entries(shown.roles).flatMap(([name, entry]) =>
      "source" in entry
        ? [line(name, entry as Row, shown.enforcement[name])]
        : Object.entries(entry).map(([t, tierRow]) =>
            line(`${name} ${t}`, tierRow, shown.enforcement[`${name} ${t}`]),
          ),
    ),
    ...(shown.exhausted.length
      ? [
          "exhausted providers (usage limit):",
          ...shown.exhausted.flatMap((one) => [
            ...markLines([one]),
            `    over already? workit models clear ${one.provider}`,
          ]),
        ]
      : ["exhausted providers: none"]),
    ...(shown.leadSwitch ? [`note: ${shown.leadSwitch}`] : []),
    ...(shown.issues ?? []).map((issue) => `note: ${issue}`),
  ]);
}
