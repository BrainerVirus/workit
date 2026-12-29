// Role models (#395): the model and effort a role runs on, per host.
//
// `models.roles` in workspaces.json (top level = global default, per
// workspace = override, nested workspaces inherit like `fanout.tierModels`):
//
//   { "decider": { "claude_code": { "model": "fable", "effort": "high" } },
//     "implementer": { "hard": { "claude_code": "opus" }, "standard": … },
//     "verifier": { "claude_code": "sonnet", "default": "…" } }
//
// A role maps to a per-host object (keys: claude_code, opencode, codex,
// default; cursor and pi, retired hosts, are read and ignored) whose values
// are a model name or `{ model, effort? }`.
// A bare model name or `{ model, effort? }` applies to every host. The
// implementer takes one such value per fanout tier. `fanout.tierModels` is
// read as the implementer tiers (a model name per tier and host, no effort);
// within one workspace `models.roles` wins over it. Any value may be an
// ordered list (`["opus", "openai/gpt-5"]`, or a list per host): the first
// model whose provider is not exhausted by a usage limit runs
// (core/model-fallback.ts, #655); `models.limitWindow` sets how long a limit
// with no reset time lasts (default 5h). Everything is read
// leniently: a malformed entry is skipped and reported (`roleModelIssues`),
// never an error. Claude Code has built-in defaults; other hosts inherit
// their own default model when nothing is configured.
//
// The `default` role is a spawn no Workit role claims (Claude Code's
// general-purpose, OpenCode's general). `models.lead` names the lead's own
// model, advisory on every host; at a usage limit `models.whenUsedUp: "auto"`
// lets an OpenCode session go on with the next one (docs/specs/smart-breaks.md).
// A role's model lives in the host's own agent definition (Claude Code's
// plugin agents, OpenCode's registered agents, Codex agent files),
// and a model the lead names on a spawn always wins. Only `models.enforce:
// "strict"` holds a spawn to a configured role model (unless
// `models.allowLeadOverride` is true).
import {
  claimTry,
  exhaustionFor,
  firstSighting,
  parseWindow,
  promptKey,
  providerOf,
  inOwnWords,
  untilText,
  type Mark,
  type Scope,
} from "./model-fallback";
import { hostFamily, modelSources } from "./workspaces";

export const MODEL_ROLES = [
  "decider",
  "implementer",
  "verifier",
  "reviewer",
  "explore",
  "babysit",
  "default",
] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
export const MODEL_TIERS = ["mundane", "standard", "hard"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
/** Judge tiers accepted by `models.roles.reviewer` and `models.roles.verifier` (#1261). */
export const REVIEW_TIERS = ["light", "standard", "hard"] as const;
export type ReviewTier = (typeof REVIEW_TIERS)[number];
export type AnyRoleTier = ModelTier | ReviewTier;

export type RoleSelector = {
  role: ModelRole;
  tier?: AnyRoleTier;
  /** The prompt's own TIER word when `tier` was mapped from it (`high` read as `hard`). */
  tierWord?: string;
  /** A TIER word that names no tier: no model is chosen for it. */
  unknownTier?: string;
};
export type RoleModel = {
  model: string;
  effort: string | null;
  source: string;
};
/** A role model chosen past exhausted providers: `skipped` names each model passed over. */
export type AvailableRoleModel = RoleModel & {
  skipped: Array<
    {
      model: string;
      provider: string;
      until: string;
      since: string;
      reason: string;
    } & Pick<Scope, "covers" | "window" | "lasting">
  >;
  /** Every candidate is exhausted: the primary runs anyway. */
  allExhausted: boolean;
};

// cursor and pi: retired hosts, accepted so an older config still parses.
const HOST_KEYS = new Set([
  "claude_code",
  "opencode",
  "codex",
  "codex_cli",
  "codex_desktop",
  "antigravity",
  "antigravity_cli",
  "antigravity_t3",
  "t3code",
  "cursor",
  "pi",
  "default",
]);

/** The `model:` and `effort:` of each Workit Claude Code agent file (packages/workit-claude-code/agents). */
export const CLAUDE_AGENT_FILES: Record<string, { model: string; effort?: string }> = {
  decider: { model: "fable", effort: "high" },
  implementer: { model: "sonnet" },
  verifier: { model: "sonnet" },
  reviewer: { model: "opus" },
  babysit: { model: "haiku" },
};

const BUILT_IN_CLAUDE_CODE: Record<string, { model: string; effort?: string }> = {
  ...CLAUDE_AGENT_FILES,
  "implementer.hard": { model: "opus" },
  "implementer.standard": { model: "sonnet" },
  "implementer.mundane": { model: "haiku" },
  // #1261: no smallest-class model judges by default.
  "verifier.light": { model: "sonnet" },
  "verifier.standard": { model: "sonnet" },
  "verifier.hard": { model: "opus" },
  "reviewer.light": { model: "sonnet" },
  "reviewer.standard": { model: "sonnet" },
  "reviewer.hard": { model: "opus" },
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const name = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/** `"model"` or `{ model, effort? }` as a model and effort; null when it names no model. */
const leaf = (value: unknown): { model: string; effort: string | null } | null => {
  const text = name(value);
  if (text) return { model: text, effort: null };
  if (!isObject(value)) return null;
  const model = name(value.model);
  return model ? { model, effort: name(value.effort) } : null;
};

const isFlat = (value: unknown): boolean =>
  typeof value === "string" || (isObject(value) && Object.hasOwn(value, "model"));

type Leaf = { model: string; effort: string | null };

/** The ordered models for `host` in a value: a list, a per-host object or a flat value. */
const forHostList = (value: unknown, host: string | null): Leaf[] => {
  if (Array.isArray(value)) return value.flatMap((item) => forHostList(item, host));
  if (isFlat(value)) {
    const found = leaf(value);
    return found ? [found] : [];
  }
  if (!isObject(value)) return [];
  const family = host ? hostFamily(host) : null;
  for (const key of [family, host, "default"])
    if (key && Object.hasOwn(value, key)) {
      const found = Array.isArray(value[key])
        ? forHostList(value[key], host)
        : [leaf(value[key])].filter((one): one is Leaf => !!one);
      if (found.length) return found;
    }
  return [];
};

const rolesOf = (models: unknown): Record<string, unknown> | null =>
  isObject(models) && isObject(models.roles) ? models.roles : null;

const JUDGE_ROLES: ReadonlySet<string> = new Set(["verifier", "reviewer"]);
const REVIEW_TIER_SET: ReadonlySet<string> = new Set(REVIEW_TIERS);

/** Whether a `verifier`/`reviewer` config entry is a tier object (`light`/`standard`/`hard`) rather than a per-host or leaf value. */
const isJudgeTierObject = (value: unknown): value is Record<string, unknown> =>
  isObject(value) && !isFlat(value) && Object.keys(value).some((key) => REVIEW_TIER_SET.has(key));

/** Fallback chain for a missing judge tier: next higher tier (`light -> standard -> hard`). */
const judgeTierChain = (tier: AnyRoleTier | undefined): ReviewTier[] => {
  if (tier === "hard") return ["hard"];
  if (tier === "standard") return ["standard", "hard"];
  if (tier === "light" || tier === "mundane") return ["light", "standard", "hard"];
  return ["standard", "hard", "light"];
};

const forJudgeRole = (
  configured: unknown,
  tier: AnyRoleTier | undefined,
  host: string | null,
): Leaf[] => {
  if (!isJudgeTierObject(configured)) return forHostList(configured, host);
  for (const candidate of judgeTierChain(tier)) {
    if (!Object.hasOwn(configured, candidate)) continue;
    const found = forHostList(configured[candidate], host);
    if (found.length) return found;
  }
  return [];
};

/**
 * The model and effort for a role on a host now (the first of its list whose
 * provider is not exhausted), or null (the host's own default applies). Order: the selected workspace, each enclosing workspace, the
 * global default (each: `models.roles`, then `fanout.tierModels` for an
 * implementer tier), then Claude Code's built-in defaults.
 */
export const resolveRoleModel = (
  cwd: string,
  selector: RoleSelector,
  host: string | null,
  dir?: string,
): RoleModel | null => {
  const chosen = firstAvailable(resolveRoleModels(cwd, selector, host, dir), host);
  return chosen ? { model: chosen.model, effort: chosen.effort, source: chosen.source } : null;
};

/** Every model configured for a role on a host, in fallback order (see resolveRoleModel). */
export const resolveRoleModels = (
  cwd: string,
  selector: RoleSelector,
  host: string | null,
  dir?: string,
): RoleModel[] => {
  const { role, tier } = selector;
  for (const source of modelSources(cwd, dir)) {
    const where = source.global ? "the global default" : `workspace ${source.name}`;
    const roles = rolesOf(source.models);
    const configured = roles && Object.hasOwn(roles, role) ? roles[role] : undefined;
    const fromRoles =
      role === "implementer"
        ? tier && isObject(configured) && Object.hasOwn(configured, tier)
          ? forHostList(configured[tier], host)
          : []
        : JUDGE_ROLES.has(role)
          ? forJudgeRole(configured, tier, host)
          : forHostList(configured, host);
    if (fromRoles.length)
      return fromRoles.map((one) => ({
        ...one,
        source: `models.roles in ${where}`,
      }));
    if (role === "implementer" && tier && isObject(source.tierModels)) {
      const fromTiers = Object.hasOwn(source.tierModels, tier)
        ? forHostList(source.tierModels[tier], host)
        : [];
      if (fromTiers.length)
        return fromTiers.map((one) => ({
          model: one.model,
          effort: null,
          source: `fanout.tierModels in ${where}`,
        }));
    }
  }
  if (host && hostFamily(host) === "claude_code") {
    const key =
      tier && JUDGE_ROLES.has(role)
        ? `${role}.${tier === "mundane" ? "light" : tier}`
        : tier
          ? `${role}.${tier}`
          : role;
    const builtIn = BUILT_IN_CLAUDE_CODE[key] ?? BUILT_IN_CLAUDE_CODE[role];
    if (builtIn)
      return [
        {
          model: builtIn.model,
          effort: builtIn.effort ?? null,
          source: "built-in",
        },
      ];
  }
  return [];
};

/**
 * The first of `candidates` whose provider is not exhausted at `now`; the
 * primary when every one is (a limit already past its reset never counts).
 * `mayTry` lets a blocked one run all the same.
 */
export const firstAvailable = (
  candidates: RoleModel[],
  host: string | null,
  now: Date = new Date(),
  mayTry: (mark: Mark, model: string) => boolean = () => false,
): AvailableRoleModel | null => {
  const [primary] = candidates;
  if (!primary) return null;
  const skipped: AvailableRoleModel["skipped"] = [];
  for (const candidate of candidates) {
    const blocked = exhaustionFor(candidate.model, host, now);
    if (!blocked || (candidates.length > 1 && mayTry(blocked, candidate.model)))
      return { ...candidate, skipped, allExhausted: false };
    skipped.push({ ...blocked, model: candidate.model });
  }
  return { ...primary, skipped, allExhausted: true };
};

/** The role's model on a host now: past every provider exhausted by a usage limit. */
export const resolveAvailableRoleModel = (
  cwd: string,
  selector: RoleSelector,
  host: string | null,
  now: Date = new Date(),
  dir?: string,
): AvailableRoleModel | null =>
  firstAvailable(resolveRoleModels(cwd, selector, host, dir), host, now);

/**
 * Why a role runs on a fallback (or on an exhausted primary), for notes; null
 * when it does not. With `mode` "off" it advises no other model.
 */
export const fallbackText = (chosen: AvailableRoleModel, mode: WhenUsedUp): string | null => {
  if (!chosen.skipped.length) return null;
  const off = mode === "off";
  const clear = `Is a limit over already? \`workit models clear ${chosen.skipped[0].provider}\``;
  const passed = (off ? chosen.skipped.map(inOwnWords) : chosen.skipped)
    .map((one) => `${one.model} (${one.provider} ${untilText(one)})`)
    .join(", ");
  return chosen.allExhausted
    ? `every model configured for it is exhausted: ${passed}; it runs on ${chosen.model} anyway.${off ? "" : " Add a model of another provider to the list in workspaces.json, then run `workit models show`."} ${clear}`
    : `fell back past ${passed}. ${clear}`;
};

/** `models.lead` for a host (nearest workspace, then the global default), or null. */
export const resolveLeadModel = (
  cwd: string,
  host: string | null,
  dir?: string,
): RoleModel | null => resolveLeadModels(cwd, host, dir)[0] ?? null;

/** Every `models.lead` model for a host, in fallback order. */
export const resolveLeadModels = (cwd: string, host: string | null, dir?: string): RoleModel[] => {
  for (const source of modelSources(cwd, dir)) {
    if (!isObject(source.models) || !Object.hasOwn(source.models, "lead")) continue;
    const found = forHostList(source.models.lead, host);
    if (found.length)
      return found.map((one) => ({
        ...one,
        source: `models.lead in ${source.global ? "the global default" : `workspace ${source.name}`}`,
      }));
  }
  return [];
};

const SWITCH_HOW: Record<string, string> = {
  claude_code: "/model",
  opencode: "/models",
  codex: "/model",
};

/**
 * One line telling the lead to switch its own model, where Workit does not:
 * when `current` (the session's model, or
 * else the primary `models.lead`) runs on an exhausted provider. Names the
 * first available `models.lead` fallback; null when nothing is exhausted, and
 * with `models.whenUsedUp: "off"`: the lead is to stay where it is.
 */
export const leadSwitchNotice = (
  cwd: string,
  host: string,
  current: string | null,
  now: Date = new Date(),
  dir?: string,
): string | null => {
  const leads = resolveLeadModels(cwd, host, dir);
  const model = current ?? leads[0]?.model ?? null;
  if (!model) return null;
  const blocked = exhaustionFor(model, host, now);
  if (!blocked || whenUsedUp(cwd, dir) === "off") return null;
  const next = leads.find((one) => !exhaustionFor(one.model, host, now));
  const how = SWITCH_HOW[hostFamily(host) ?? ""] ?? "the host's model switch";
  const opening =
    hostFamily(host) === "opencode"
      ? "This session's model is past its usage limit"
      : "Workit cannot switch this session's model";
  return next
    ? `${opening}: ${blocked.provider} is ${untilText(blocked)}. Switch the lead to ${next.model} with ${how}${hostFamily(host) === "claude_code" && providerOf(next.model, host) !== "anthropic" ? " (another host: Claude Code runs only Anthropic models)" : ""}.`
    : `${opening}: ${blocked.provider} is ${untilText(blocked)}, and models.lead names no model of another provider. Add one to models.lead in workspaces.json, then run \`workit models show\`.`;
};

/** A `models.<key>` value from the nearest source that sets it. */
const modelsKey = (cwd: string, key: string, dir?: string): unknown => {
  for (const source of modelSources(cwd, dir))
    if (isObject(source.models) && Object.hasOwn(source.models, key)) return source.models[key];
  return undefined;
};

/** `models.allowLeadOverride`: true lets a spawn's own model win under `strict`. */
export const leadOverrideAllowed = (cwd: string, dir?: string): boolean =>
  modelsKey(cwd, "allowLeadOverride", dir) === true;

/** `models.enforce`: `strict` holds a spawn to its configured role model; `advise` (the default) only says so. */
export const enforceMode = (cwd: string, dir?: string): "advise" | "strict" =>
  modelsKey(cwd, "enforce", dir) === "strict" ? "strict" : "advise";

export const WHEN_USED_UP = ["ask", "auto", "off"] as const;
export type WhenUsedUp = (typeof WHEN_USED_UP)[number];
/**
 * `models.whenUsedUp`: what a session of OpenCode does at a usage limit; `ask`
 * when it is missing or no such word. With `off` no text on any host advises
 * another model.
 */
export const whenUsedUp = (cwd: string, dir?: string): WhenUsedUp =>
  WHEN_USED_UP.find((mode) => mode === modelsKey(cwd, "whenUsedUp", dir)) ?? "ask";

/** The hosts `models show` reports enforcement for, in the order it prints them. */
export const ENFORCEMENT_HOSTS = ["claude_code", "opencode", "codex"] as const;
export type Enforcement = "agent file" | "spawn fill" | "advisory";

const FILE_ROLES = new Set(["decider", "verifier", "reviewer", "babysit"]);

/**
 * How a role's model reaches a spawn on a host: `agent file` (the host's own
 * agent definition carries it: Claude Code's plugin agents, OpenCode's
 * registered agents, Codex's agent files), `spawn fill` (set on a spawn that
 * names no model: Claude Code's hook outside auto mode, OpenCode's
 * execute.before) or `advisory` (the lead passes it). A Codex implementer
 * counts only when its three tiers agree. The lead's
 * own model is advisory everywhere.
 */
export const roleEnforcement = (
  cwd: string,
  selector: RoleSelector | "lead",
  host: string,
  dir?: string,
): Enforcement => {
  if (selector === "lead") return "advisory";
  const family = hostFamily(host);
  const { role } = selector;
  if (family === "claude_code") {
    const file = CLAUDE_AGENT_FILES[role];
    const want = resolveRoleModel(cwd, selector, host, dir);
    if (!file) return want ? "spawn fill" : "advisory";
    return !want || (want.model === file.model && (want.effort ?? undefined) === file.effort)
      ? "agent file"
      : "spawn fill";
  }
  const uniform = role === "implementer" && !!uniformImplementerModel(cwd, host, dir);
  if (family === "opencode") {
    if (!FILE_ROLES.has(role) && !uniform) return "spawn fill";
    // The registered agent takes only `provider/model[#variant]`; any other value is left to the lead.
    const want =
      role === "implementer"
        ? uniformImplementerModel(cwd, host, dir)
        : resolveRoleModel(cwd, selector, host, dir);
    return !want || /^[^\s/#]+\/[^\s#]+(?:#\S+)?$/u.test(want.model) ? "agent file" : "advisory";
  }
  if (family === "codex") return FILE_ROLES.has(role) || uniform ? "agent file" : "advisory";
  if (family === "antigravity") {
    const want = resolveRoleModel(cwd, selector, host, dir);
    return want && want.source !== "built-in" ? "spawn fill" : "advisory";
  }
  return "advisory";
};

export type SpawnModelChoice = {
  /** The model the spawn should run on, or null to leave its own. */
  model: string | null;
  /** The effort to fill (only when the spawn names none), or null. */
  effort: string | null;
  /** Why Workit changed the spawn, for the lead; null when nothing changed. */
  note: string | null;
  /** Where the chosen model comes from (`role verifier, built-in`), or null when none is chosen. */
  basis: string | null;
  /** Why the spawn must not run (an unknown TIER word), with the corrected line. */
  refusal?: string;
};

/** The Claude Code Agent tool's `model` and `effort` enums (claude 2.1.309); anything else fails its schema. */
const CLAUDE_ALIASES = new Set(["sonnet", "opus", "haiku", "fable"]);
export const CLAUDE_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
/** A full Claude model id (`claude-sonnet-5-5`, `anthropic/claude-opus-5`, `us.anthropic.claude-haiku-…`). */
const FULL_CLAUDE_ID =
  /^(?:[\w.-]+[./])?claude-(?:\d[\d.-]*-)?(sonnet|opus|haiku|fable)(?:[-.@[]|$)/u;

/**
 * What the Agent tool's `model` takes for a configured value: an alias as is,
 * a full Claude id as its family alias (the tool takes only aliases), anything
 * else null.
 */
export const claudeAgentModel = (value: string): string | null => {
  const lower = value.trim().toLowerCase();
  if (CLAUDE_ALIASES.has(lower)) return lower;
  return FULL_CLAUDE_ID.exec(lower)?.[1] ?? null;
};

const roleLabel = (selector: RoleSelector): string => {
  if (!selector.tier) return selector.role;
  const read =
    selector.tierWord && selector.tierWord !== selector.tier
      ? ` (TIER: ${selector.tierWord} read as ${selector.tier})`
      : "";
  return `${selector.role} ${selector.tier}${read}`;
};

const unknownTierText = (word: string, role?: ModelRole): string => {
  const valid = role && JUDGE_ROLES.has(role) ? REVIEW_TIERS : MODEL_TIERS;
  return `workit spawn gate: TIER: ${word.slice(0, 40)} is not a tier; the tiers are ${valid.join(", ")}.\nRetry as: \`TIER: standard\` (or another of them) in place of that line, then spawn again.`;
};

/** The model each session answers with, where the host's events say it (OpenCode). */
const sessionModels = new Map<string, string>();
const MAX_SESSIONS = 256;
export const rememberSessionModel = (session: string, model: string): void => {
  sessionModels.delete(session);
  sessionModels.set(session, model);
  if (sessionModels.size > MAX_SESSIONS) sessionModels.delete(sessionModels.keys().next().value!);
};

type Accept = (model: string) => string | null;
/** A list for every host may name models this host cannot take: those are passed over. */
const takenBy = (all: RoleModel[], accept: Accept): RoleModel[] => {
  const takes = all.filter((one) => accept(one.model));
  return takes.length ? takes : all;
};

/** The model a spawn for `selector` would get now, as the host takes it; null when none has room. */
export const nextSpawnModel = (
  cwd: string,
  selector: RoleSelector,
  host: string,
  accept: Accept,
  now: Date = new Date(),
): string | null => {
  const next = firstAvailable(takenBy(resolveRoleModels(cwd, selector, host), accept), host, now);
  return next && !next.allExhausted ? accept(next.model) : null;
};

export const sessionModel = (session: string): string | null => sessionModels.get(session) ?? null;

export type SpawnContext = {
  dir?: string;
  /** The lead's session: each hears once why a role is past its models. */
  session?: string | null;
  /** Only the names are read: nothing is claimed for a spawn that is not one. */
  quiet?: boolean;
};

/** Whether this lead has yet to hear why the role is past its models: once per limit. */
const limitUnsaid = (who: string, label: string, { skipped }: AvailableRoleModel): boolean =>
  firstSighting(
    `limit-note:${promptKey(
      [who, label, ...skipped.map((one) => `${one.model} ${one.provider} ${one.since}`)].join("\n"),
    )}`,
  );

/**
 * The model and effort a spawn for `selector` runs on: a spawn that names no
 * model gets the role's; one that names another model keeps it, except under
 * `models.enforce: "strict"` with a configured role model and no
 * `models.allowLeadOverride`.
 * `accept` maps a configured value to what the host's spawn takes (null: it
 * cannot take it, and the spawn runs as written with a note naming the fix).
 * The usage limit behind a fallback is named once per lead session (per
 * checkout when the host's call does not name it), and now and then one spawn
 * tries a marked model (claimTry).
 */
export const chooseSpawnModel = (
  cwd: string,
  selector: RoleSelector,
  host: string,
  given: { model?: unknown; effort?: unknown },
  accept: (model: string) => string | null,
  { dir, session, quiet = false }: SpawnContext = {},
): SpawnModelChoice => {
  const none: SpawnModelChoice = {
    model: null,
    effort: null,
    note: null,
    basis: null,
  };
  const givenModel = name(given.model);
  const yields = enforceMode(cwd, dir) === "advise" || leadOverrideAllowed(cwd, dir);
  if (selector.unknownTier && !(givenModel && yields))
    return { ...none, refusal: unknownTierText(selector.unknownTier, selector.role) };
  let all = resolveRoleModels(cwd, selector, host, dir);
  // A mapped word (`TIER: high`) must not free a spawn that `standard` would hold.
  if (selector.tierWord && !yields && !all.some((one) => one.source !== "built-in")) {
    const standard = resolveRoleModels(cwd, { role: selector.role, tier: "standard" }, host, dir);
    if (standard.some((one) => one.source !== "built-in")) all = standard;
  }
  // A lead on that provider shows by its own answers whether the limit is over.
  const lead = providerOf(sessionModels.get(session ?? "") ?? "", host);
  const mayTry = (mark: Mark, model: string): boolean =>
    !quiet && !givenModel && !!lead && providerOf(model, host) !== lead && claimTry(mark);
  const resolved = firstAvailable(takenBy(all, accept), host, new Date(), mayTry);
  if (!resolved) return none;
  const label = roleLabel(selector);
  const configured = resolved.source !== "built-in";
  if (givenModel && (!configured || yields)) return none;
  const model = accept(resolved.model);
  const effort = resolved.effort && !name(given.effort) ? resolved.effort : null;
  const limits = fallbackText(resolved, whenUsedUp(cwd, dir));
  const fallback =
    limits && !quiet && limitUnsaid(`${session ?? ""}\n${cwd}`, label, resolved) ? limits : null;
  const why = fallback ? ` Role ${label} ${fallback}` : "";
  const basis = `role ${label}, ${resolved.source}${fallback ? `; it ${fallback}` : ""}`;
  if (!model)
    return {
      model: null,
      effort,
      basis,
      note: `Workit could not apply ${resolved.model} (role ${label}, ${resolved.source}): this host's spawn does not take that model name, so the spawn runs on ${givenModel ?? "its default model"}.${why} Fix the value in workspaces.json, then run \`workit models show --role ${selector.role}\`.`,
    };
  if (givenModel && accept(givenModel) === model)
    return {
      ...none,
      effort,
      basis,
      note: fallback ? `Workit kept ${model} on this spawn.${why}` : null,
    };
  // The exact spawn to write next time, so the lead's next call needs no rewrite.
  const next = `pass model: ${model}${resolved.effort ? `, effort: ${resolved.effort}` : ""}`;
  return {
    model,
    effort,
    basis,
    note: givenModel
      ? `Workit replaced model ${givenModel} with ${model} on this spawn: role ${label} is set in ${resolved.source}.${why} Next time ${next} on the spawn, or set models.enforce "advise" so a named model wins.`
      : `Workit set ${model}${effort ? ` (effort ${effort})` : ""} on this spawn: role ${label}, ${resolved.source}.${why}${configured ? "" : " Name a model to choose another."}`,
  };
};

/** The model and effort a Claude Code Agent spawn names so the spawn hook leaves it as written. */
export type ClaudeSpawnArgs = { model: string; effort: string | null };

/**
 * The `model` and `effort` a Claude Code Agent spawn for `selector` passes
 * (the hook's own choice for a spawn that names neither), or null when the
 * role has no model the Agent tool takes.
 */
export const claudeSpawnArgs = (
  cwd: string,
  selector: RoleSelector,
  dir?: string,
): ClaudeSpawnArgs | null => {
  // Only the names are read here: the spawn itself still has the limit to say.
  const choice = chooseSpawnModel(cwd, selector, "claude_code", {}, claudeAgentModel, {
    dir,
    quiet: true,
  });
  if (!choice.model) return null;
  const effort = choice.effort?.toLowerCase() ?? null;
  return {
    model: choice.model,
    effort: effort && CLAUDE_EFFORTS.has(effort) ? effort : null,
  };
};

/** Claude Code's spawn for each role. */
const CLAUDE_SPAWNS: Array<{ label: string; selector: RoleSelector }> = [
  ...MODEL_TIERS.map((tier) => ({
    label: `workit:implementer ${tier}`,
    selector: { role: "implementer" as const, tier },
  })),
  ...(["verifier", "reviewer", "decider"] as const).map((role) => ({
    label: `workit:${role}`,
    selector: { role },
  })),
  { label: "workit:babysitter", selector: { role: "babysit" } },
  { label: "Explore", selector: { role: "explore" } },
  { label: "general-purpose", selector: { role: "default" } },
];

/**
 * The SessionStart spawn line: spawn roles by name and pass no model, plus
 * every role whose configured model or effort differs from its agent file.
 */
export const claudeSpawnTable = (cwd: string, dir?: string): string => {
  const rows = CLAUDE_SPAWNS.flatMap(({ label, selector }) => {
    const want = resolveRoleModel(cwd, selector, "claude_code", dir);
    const model = want && want.source !== "built-in" ? claudeAgentModel(want.model) : null;
    const effort = want?.effort?.toLowerCase();
    const file = label.startsWith("workit:") ? CLAUDE_AGENT_FILES[selector.role] : undefined;
    return model && (model !== file?.model || effort !== file.effort)
      ? [`${label} ${model}${effort ? `/${effort}` : ""}`]
      : [];
  });
  return `Spawn Workit roles by name (workit:implementer, workit:verifier, workit:reviewer, workit:decider, workit:babysitter; search: Explore), workers with run_in_background: true, and pass no model or effort unless the user named one${rows.length ? `; configured here (pass them): ${rows.join(", ")}` : ""}. Implementer prompt: \`workit fanout brief <slice>\` after \`workit fanout worktree create <slice>\`, even for one slice.`;
};

/**
 * The SessionStart role-model line for Antigravity / T3 Code: names every
 * configured role model and effort so delegated spawns pass them on the first
 * call; returns null when no role models are configured for the host.
 */
export const antigravitySpawnTable = (cwd: string, host: string, dir?: string): string | null => {
  const rows = ROLE_SELECTORS.flatMap((selector) => {
    const want = resolveRoleModel(cwd, selector, host, dir);
    if (!want || want.source === "built-in") return [];
    const label = selector.tier ? `${selector.role}:${selector.tier}` : selector.role;
    return [`${label} ${want.model}${want.effort ? `/${want.effort}` : ""}`];
  });
  if (!rows.length) return null;
  const mode = enforceMode(cwd, dir);
  return `Configured role models (${mode}; \`workit models show --role <role>\`): ${rows.join(", ")}. Pass matching \`target.model\` and \`target.options\` on \`delegate_task\` (or \`Model\` on \`invoke_subagent\`).`;
};

/**
 * The implementer model when a host's agent serves every fanout tier (a Codex
 * agent file): set only when all three tiers resolve to the same
 * model and effort, else null (the spawn or session decides per slice).
 */
export const uniformImplementerModel = (
  cwd: string,
  host: string | null,
  dir?: string,
): RoleModel | null => {
  const tiers = MODEL_TIERS.map((tier) =>
    resolveRoleModel(cwd, { role: "implementer", tier }, host, dir),
  );
  const [first] = tiers;
  return first && tiers.every((t) => t?.model === first.model && t.effort === first.effort)
    ? first
    : null;
};

/** Every selector `models show` lists, in role order. */
export const ROLE_SELECTORS: RoleSelector[] = MODEL_ROLES.flatMap((role): RoleSelector[] =>
  role === "implementer" ? MODEL_TIERS.map((tier) => ({ role, tier })) : [{ role }],
);

const valueIssues = (where: string, value: unknown, out: string[]): void => {
  if (Array.isArray(value)) {
    if (!value.length) out.push(`${where}: an empty list; ignored`);
    value.forEach((item, at) => valueIssues(`${where}[${at}]`, item, out));
    return;
  }
  if (isFlat(value)) {
    if (!leaf(value)) out.push(`${where}.model: not a model name; ignored`);
    if (isObject(value) && value.effort !== undefined && !name(value.effort))
      out.push(`${where}.effort: not an effort name; ignored`);
    return;
  }
  if (!isObject(value)) {
    out.push(`${where}: not a model name or a per-host object; ignored`);
    return;
  }
  for (const [host, entry] of Object.entries(value)) {
    if (!HOST_KEYS.has(host)) out.push(`${where}.${host}: unknown host; ignored`);
    else if (Array.isArray(entry)) valueIssues(`${where}.${host}`, entry, out);
    else {
      if (!leaf(entry)) out.push(`${where}.${host}.model: not a model name; ignored`);
      if (isObject(entry) && entry.effort !== undefined && !name(entry.effort))
        out.push(`${where}.${host}.effort: not an effort name; ignored`);
    }
  }
};

/**
 * What `models.roles` holds that Workit ignores (an unknown role, tier or
 * host, a value that is not a model name or effort), across the global
 * default and every workspace matching cwd. `workit doctor` and `workit grant
 * show` report them.
 */
export const roleModelIssues = (cwd: string, dir?: string): string[] => {
  const issues: string[] = [];
  for (const source of modelSources(cwd, dir)) {
    if (source.models === undefined) continue;
    const owner = `${source.global ? "global default" : `workspace ${source.name}`} models`;
    const base = `${owner}.roles`;
    if (
      !isObject(source.models) ||
      (source.models.roles !== undefined && !rolesOf(source.models))
    ) {
      issues.push(`${base} is not an object; ignored`);
      continue;
    }
    if (source.models.lead !== undefined) valueIssues(`${owner}.lead`, source.models.lead, issues);
    if (source.models.limitWindow !== undefined && !parseWindow(source.models.limitWindow))
      issues.push(`${owner}.limitWindow: not a duration such as "5h" or "1d 12h"; read as 5h`);
    if (
      source.models.allowLeadOverride !== undefined &&
      typeof source.models.allowLeadOverride !== "boolean"
    )
      issues.push(`${owner}.allowLeadOverride: not true or false; read as false`);
    if (![undefined, "advise", "strict"].includes(source.models.enforce as string))
      issues.push(`${owner}.enforce: not "advise" or "strict"; read as advise`);
    if (![undefined, ...WHEN_USED_UP].includes(source.models.whenUsedUp as WhenUsedUp))
      issues.push(`${owner}.whenUsedUp: not "ask", "auto" or "off"; read as ask`);
    for (const [role, value] of Object.entries(rolesOf(source.models) ?? {})) {
      const where = `${base}.${role}`;
      if (!(MODEL_ROLES as readonly string[]).includes(role))
        issues.push(`${base}.${role}: unknown role; ignored`);
      else if (role === "implementer") {
        if (!isObject(value)) issues.push(`${where}: not an object keyed by tier; ignored`);
        else
          for (const [tier, entry] of Object.entries(value))
            if (!(MODEL_TIERS as readonly string[]).includes(tier))
              issues.push(`${where}.${tier}: unknown tier; ignored`);
            else valueIssues(`${where}.${tier}`, entry, issues);
      } else if (JUDGE_ROLES.has(role) && isJudgeTierObject(value)) {
        for (const [tier, entry] of Object.entries(value))
          if (!REVIEW_TIER_SET.has(tier)) issues.push(`${where}.${tier}: unknown tier; ignored`);
          else valueIssues(`${where}.${tier}`, entry, issues);
      } else valueIssues(where, value, issues);
    }
  }
  return issues;
};

/** A Workit agent by name on any host: `workit:<role>`, `workit-<role>` or the bare role. */
const AGENT_ROLE =
  /^(?:workit[:-])?(decider|implementer|verifier|reviewer|explore|babysit)(?:(?<=babysit)ter)?$/iu;
/** A `ROLE: <role>` line in a spawn prompt, for a host agent Workit does not ship. */
const ROLE_LINE = /^[ \t]*ROLE:[ \t]*(decider|implementer|verifier|reviewer|explore|babysit)\b/imu;
/**
 * A tier declaration as the brief prints it: `TIER:` in upper case, one word,
 * then the line's end or a separator (`;`, `,`, `:`, `.`, a spaced dash, two
 * spaces, a parenthesis). Prose and the template's `<mundane | …>` are not one.
 */
const TIER_LINE =
  /^[ \t]*TIER:[ \t]*[*_`"']*([\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*?)[*_`"']*(?=[ \t]*$|[;,:.](?:[ \t]|$)|[ \t]{2}|[ \t]+[-–—][ \t]|[ \t]*\()/gmu;
/**
 * A tier's own name after `TIER:`, in any case and with any text behind it.
 * Read first, and what it matches is final: under `models.enforce: "strict"` a
 * prompt held to a tier's model must not escape it by its spelling.
 */
const TIER_NAME = /^[ \t]*TIER:[ \t]*(mundane|standard|hard)\b/imu;
/** Words agents write for a tier, read as the tier they mean (as policy/judgment.ts reads risk). */
const TIER_WORDS: Record<string, ModelTier> = {
  mundane: "mundane",
  low: "mundane",
  trivial: "mundane",
  minor: "mundane",
  simple: "mundane",
  easy: "mundane",
  mechanical: "mundane",
  standard: "standard",
  normal: "standard",
  medium: "standard",
  med: "standard",
  moderate: "standard",
  default: "standard",
  hard: "hard",
  high: "hard",
  critical: "hard",
  major: "hard",
  complex: "hard",
  difficult: "hard",
};
/** The words of a prompt's TIER lines, lowercase. */
const tierWords = (text: string): string[] =>
  [...text.matchAll(TIER_LINE)].map((match) => match[1].toLowerCase());
/** The tier of a prompt: the first TIER_NAME, else the first mapped word, else `standard`. */
const tierOf = (text: string): Pick<RoleSelector, "tier" | "tierWord" | "unknownTier"> => {
  const named = TIER_NAME.exec(text)?.[1].toLowerCase();
  if (named) return { tier: named as ModelTier };
  const words = tierWords(text);
  const mapped = words.find((word) => Object.hasOwn(TIER_WORDS, word));
  if (mapped) return { tier: TIER_WORDS[mapped], tierWord: mapped };
  return words.length ? { unknownTier: words[0] } : { tier: "standard" };
};
/** A Workit implementer brief: a WORKTREE line and a TIER line naming a tier by its own name. */
const isBrief = (text: string): boolean => /^WORKTREE:/mu.test(text) && TIER_NAME.test(text);
/** Spawn types with no role of their own: Claude Code's general-purpose (also its default), OpenCode's general. */
const GENERAL = new Set(["", "general-purpose", "general"]);

/**
 * The role a subagent spawn runs as, on any host: a Workit agent by name
 * (`workit:verifier`, `workit-verifier`, `verifier`, Claude Code's
 * `Explore`), else a `ROLE: <role>` line in the prompt, else an implementer
 * brief (TIER and WORKTREE lines) or `default` for a general spawn. A fork
 * (it inherits its parent's model) and any other type map to none. An
 * implementer's tier is its prompt's `TIER: <tier>` line, `standard` without
 * one; an obvious synonym is mapped (`tierWord`), any other word is `unknownTier`.
 */
const JUDGE_TIER_NAME = /^[ \t]*TIER:[ \t]*(light|standard|hard)\b/imu;
const JUDGE_TIER_WORDS: Record<string, ReviewTier> = {
  light: "light",
  mundane: "light",
  low: "light",
  trivial: "light",
  minor: "light",
  simple: "light",
  easy: "light",
  standard: "standard",
  normal: "standard",
  medium: "standard",
  med: "standard",
  moderate: "standard",
  default: "standard",
  hard: "hard",
  high: "hard",
  critical: "hard",
  major: "hard",
  complex: "hard",
  difficult: "hard",
};
/** The judge tier of a prompt when a TIER: line is present; unknown words are refused (#1266 parity). */
const judgeTierOf = (text: string): Pick<RoleSelector, "tier" | "tierWord" | "unknownTier"> => {
  const named = JUDGE_TIER_NAME.exec(text)?.[1].toLowerCase();
  if (named) return { tier: named as ReviewTier };
  const words = tierWords(text);
  if (!words.length) return {};
  const mapped = words.find((word) => Object.hasOwn(JUDGE_TIER_WORDS, word));
  return mapped ? { tier: JUDGE_TIER_WORDS[mapped], tierWord: mapped } : { unknownTier: words[0] };
};

export const roleForAgentType = (agentType: unknown, prompt?: unknown): RoleSelector | null => {
  const type = typeof agentType === "string" ? agentType.trim() : agentType == null ? "" : null;
  if (type === null || type === "fork") return null;
  const text = typeof prompt === "string" ? prompt : "";
  const general = GENERAL.has(type) ? (isBrief(text) ? "implementer" : "default") : null;
  const role = AGENT_ROLE.exec(type)?.[1] ?? ROLE_LINE.exec(text)?.[1] ?? general;
  if (!role) return null;
  const lower = role.toLowerCase() as ModelRole;
  if (lower === "implementer") return { role: lower, ...tierOf(text) };
  if (JUDGE_ROLES.has(lower)) return { role: lower, ...judgeTierOf(text) };
  return { role: lower };
};
