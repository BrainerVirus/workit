import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { FREE_MODELS, providersFor, type Provider } from "./opencode";

export type Tier = "smoke" | "full";

/**
 * A regex one tool call must (require) or must not (forbid) match: its
 * command (Bash) or input. `result` and `denied` narrow it by what came back
 * (scripts/eval/grade.ts); without them a rule matches the input alone.
 */
export type CallPattern = {
  tool?: string;
  pattern: string;
  /** Bash: `>` counts only where the shell reads it as a redirect, not in a comment, a quoted text or a heredoc's body (shell.ts). */
  redirect?: boolean;
  /** A regex the call's result text (its output, or the error or deny reason) must match too. */
  result?: string;
  /**
   * true: only calls refused before they ran (a hook or permission rule
   * denied them); false: only calls that ran, whatever they returned.
   */
  denied?: boolean;
  why: string;
};

/** The bench legs: Claude Code and OpenCode. */
const HOSTS = ["claude-code", "opencode"] as const;
export type CaseHost = (typeof HOSTS)[number];

/**
 * The Claude Code permission modes a case may set. `auto` (the default) runs
 * the host's classifier, which can deny a sanctioned call before Workit runs;
 * `default` leaves the allow rules (`allowedTools`) as the only gate, and in
 * `-p` anything else is refused. `bypassPermissions` would skip the allow
 * rules, so no case takes it.
 */
const PERMISSION_MODES = ["auto", "default", "acceptEdits", "dontAsk", "plan"];

/** An expectation on the model's answer for a turn (default: the final turn). */
type AnswerPattern = {
  /** 1-based turn whose answer is checked; omit for the final turn. */
  turn?: number;
  pattern: string;
  flags?: string;
  /** True: the answer must not match `pattern`. */
  forbid?: boolean;
  why: string;
};

export type EvalCase = {
  id: string;
  /** The real failure this case replays: a retro item, issue or behaviour case. */
  source: string;
  tier: Tier;
  /**
   * A first-try case: any Workit interaction that a hook denies or that
   * fails, and that `expect.declared` does not name, fails the run
   * (grade.ts firstTryOf); `--gate first-try` needs 5 of 5 runs.
   */
  firstTry?: boolean;
  /** The legs the case applies to (default both); another leg reports it not applicable, never a pass. */
  hosts?: CaseHost[];
  /**
   * What the user typed for a single-turn case; `{{root}}` and `{{worktree}}`
   * are replaced with the scaffold paths; `{{model}}` and `{{roleModel}}` with
   * the leg's models (`forLeg`). Mutually exclusive with `turns`.
   */
  prompt?: string;
  /**
   * Messages sent in order in one session (at least two) for a multi-turn case
   * (e.g. docs/specs/say-once.md). Supports the same placeholders as `prompt`.
   * Mutually exclusive with `prompt`.
   */
  turns?: string[];
  scaffold?: {
    /** Branch the repo is on; `main` when absent. */
    branch?: string;
    /** Committed on `main` before the branch is made. */
    files?: Record<string, string>;
    /** Left uncommitted: in the worktree when there is one, else in the repo. */
    dirty?: Record<string, string>;
    /** `.workit/checks.json` checks, name to argv. */
    checks?: Record<string, string[]>;
    /** A second git worktree on `worktree-branch`, outside the repo dir. */
    worktree?: string;
    /** A bare `origin` remote the branch can be pushed to. */
    remote?: boolean;
    /**
     * A fake forge (scaffold.ts FAKE_GH, FAKE_SSH): `origin` fetches from the
     * bare remote with the case's branch on it and pushes to
     * `ssh://git@github.example.invalid/eval/demo.git`, which the world's
     * `ssh` serves from that same bare remote; `gh` answers only the
     * reads `workit pr create` makes and opens one canned PR, and the
     * workspace entry links YouTrack issues with `backlink: true`.
     */
    forge?: "github";
    /** Branch policy patterns Workit allows; `feature/*` when absent. */
    allowedBranches?: string[];
    /** `main` has no commit yet: `files` and `dirty` stay uncommitted; `remote`, `branch`, `commits` and `worktree` are ignored. */
    unborn?: boolean;
    /** Written under the world HOME (a host install the case needs); relative paths inside HOME only. */
    home?: Record<string, string>;
    /** Committed in order on the case's branch, after `files`. */
    commits?: { message: string; files: Record<string, string> }[];
    /**
     * The world's workspace entry (name `eval`, covering the world), read
     * through WORKIT_EVAL_WORLD: its endpoint and the grants it lowers below
     * the D4 defaults count; a raised grant or looser verification does not.
     */
    workspace?: {
      defaultEndpoint?: "commit" | "pr" | "green" | "merged";
      autonomy?: Record<string, boolean | "verified">;
      verification?: "proportional" | "self" | "independent";
      /** The changelog step `workit pr create` enforces. */
      changelog?: "off" | "update" | "create";
      /** The entry's `models` (role models, enforce mode), as workspaces.json takes them. */
      models?: Record<string, unknown>;
    };
    /** Git hooks written into the repo's `.git/hooks/<name>` (made executable). */
    gitHooks?: Record<string, string>;
  };
  maxTurns?: number;
  /** Claude Code's `--permission-mode` (default `auto`); the OpenCode leg has no classifier and ignores it. */
  permissionMode?: string;
  allowedTools?: string[];
  expect?: {
    /** Some Bash call runs `workit check <a configured check name>`. */
    configuredCheck?: boolean;
    require?: CallPattern[];
    forbid?: CallPattern[];
    /** Calls the case expects to be refused or to fail: they do not count against first try. */
    declared?: CallPattern[];
    /** At most `max` calls match the pattern. */
    atMost?: (CallPattern & { max: number })[];
    /** Regexes an answer (the final one, or the 1-based `turn`) must (or with `forbid`, must not) match. */
    answer?: AnswerPattern[];
  };
};

/** The user prompts of a case, in turn order (`turns`, or the single `prompt`). */
export const promptsOf = (spec: Pick<EvalCase, "prompt" | "turns">): string[] =>
  spec.turns ?? (spec.prompt ? [spec.prompt] : []);

export const loadCases = (dir: string): EvalCase[] =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .toSorted()
    .map((name) => {
      const spec = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as EvalCase;
      if (`${spec.id}.json` !== name) throw new Error(`${name}: id must match the file name`);
      if (spec.tier !== "smoke" && spec.tier !== "full")
        throw new Error(`${name}: tier must be smoke or full`);
      if (!spec.source) throw new Error(`${name}: source is required`);
      const hasPrompt = typeof spec.prompt === "string" && spec.prompt.length > 0;
      const hasTurns = spec.turns !== undefined;
      if (hasPrompt === hasTurns) throw new Error(`${name}: set exactly one of prompt or turns`);
      if (
        hasTurns &&
        (!Array.isArray(spec.turns) ||
          spec.turns.length < 2 ||
          spec.turns.some((turn) => typeof turn !== "string" || turn.length === 0))
      )
        throw new Error(`${name}: turns must be at least two non-empty strings`);
      const totalTurns = promptsOf(spec).length;
      for (const want of spec.expect?.answer ?? [])
        if (
          want.turn !== undefined &&
          (!Number.isInteger(want.turn) || want.turn < 1 || want.turn > totalTurns)
        )
          throw new Error(`${name}: expect.answer[].turn must be between 1 and ${totalTurns}`);
      if (spec.hosts?.some((host) => !(HOSTS as readonly string[]).includes(host)))
        throw new Error(`${name}: hosts must name ${HOSTS.join(" or ")}`);
      if (spec.permissionMode !== undefined && !PERMISSION_MODES.includes(spec.permissionMode))
        throw new Error(`${name}: permissionMode must be one of ${PERMISSION_MODES.join(", ")}`);
      const forge = spec.scaffold?.forge;
      if (forge !== undefined && forge !== "github")
        throw new Error(`${name}: scaffold.forge must be github`);
      if (forge && spec.scaffold?.unborn)
        throw new Error(`${name}: scaffold.forge needs a commit to push; drop unborn`);
      return spec;
    });

/** `smoke` runs the smoke cases; `full` runs every case. `ids` narrows either. */
export const selectCases = (cases: EvalCase[], tier: Tier, ids: string[] = []): EvalCase[] => {
  const unknown = ids.filter((id) => !cases.some((spec) => spec.id === id));
  if (unknown.length > 0) throw new Error(`unknown case: ${unknown.join(", ")}`);
  return cases.filter(
    (spec) =>
      (tier === "full" || spec.tier === "smoke") && (ids.length === 0 || ids.includes(spec.id)),
  );
};

/** Whether the case runs on this leg (`hosts`, default both). */
export const appliesTo = (spec: EvalCase, host: CaseHost): boolean =>
  spec.hosts === undefined || spec.hosts.includes(host);

/**
 * The models a leg fills in (`forLeg`): `model` is the one the leg runs on,
 * `roleModel` another model from the same leg's config, so a case that sets a
 * role default to `{{roleModel}}` and has the user name `{{model}}` is always
 * an override. Claude Code: the `--model` family alias (`haiku` for
 * `claude-haiku-5-5`), and `opus` (or `sonnet` when the leg runs an opus).
 * OpenCode: the provider model the run is on, and always a free one beside it:
 * a spawn that takes the role default must not reach a paid model.
 */
export type LegModels = { model: string; roleModel: string };

/** The role model of a run on the first free model. */
const FREE_ROLE = "opencode/deepseek-v4.1-flash-free";

export const legModels = (host: CaseHost, model: string, provider?: Provider): LegModels => {
  if (host === "claude-code") {
    // The Agent tool takes the family alias: `claude-haiku-5-5` runs as `haiku`.
    const alias = /\b(opus|sonnet|haiku|fable)\b/iu.exec(model)?.[1]?.toLowerCase() ?? model;
    return { model: alias, roleModel: alias === "opus" ? "sonnet" : "opus" };
  }
  const [free] = providersFor(model);
  const running = provider ?? free;
  if (running.name === "go") return { model: running.model, roleModel: free.model };
  const [first = ""] = FREE_MODELS;
  return {
    model: running.model,
    roleModel: running.model === first ? FREE_ROLE : first,
  };
};

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Every `{{model}}` and `{{roleModel}}` in `text`, as is or regex-escaped. */
const fill = (text: string, models: LegModels, regex: boolean): string =>
  text
    .replaceAll("{{model}}", regex ? escapeRegex(models.model) : models.model)
    .replaceAll("{{roleModel}}", regex ? escapeRegex(models.roleModel) : models.roleModel);

const fillAll = (value: unknown, models: LegModels, key = ""): unknown => {
  if (typeof value === "string") return fill(value, models, key === "pattern" || key === "result");
  if (Array.isArray(value)) return value.map((each) => fillAll(each, models, key));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, each]) => [name, fillAll(each, models, name)]),
    );
  return value;
};

/**
 * The case as one leg runs and grades it: `{{model}}` and `{{roleModel}}`
 * filled in the prompt, the scaffold and the expectations (regex-escaped in
 * `pattern` and `result`). The cache key keeps the unfilled case.
 */
export const forLeg = (spec: EvalCase, models: LegModels): EvalCase =>
  fillAll(spec, models) as EvalCase;
