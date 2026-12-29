// `workit fanout brief <slice>`: the complete worker brief, opening with the
// worker orders (worker-orders.ts) and the standing orders in force for the
// fanout (`workit ledger standing`), then the plan's slice and its scratch
// dir, so the lead passes it to the worker verbatim.
//
// MODE is `resume` when the branch already exists with work on it (a retry
// continues it), else `new`, also for a branch `fanout worktree create` made
// that still sits at its base SHA (#432); `--attempt <n>` renders one
// attempt of a race on its own branch `<branch>-try<n>` (refused when
// another slice has that branch), worktree `<worktree>+try<n>` and session
// `<lead>-w-<slice>+try<n>`: slice ids cannot contain `+`, so no attempt
// collides with another slice's path or session.
// The worker's host (`--host`, else the lead's: WORKIT_HOST or its own
// session variable) picks the model lines, the Co-Authored-By trailer and the
// identity rules: Claude Code workers use the WORKIT_SESSION_ID in their env (the
// lead's: SubagentStart issues ids only to judges); OpenCode and Codex
// workers export nothing (the host derives the id);
// CI and plain terminals export `<lead>-w-<slice>`. Once
// `workit fanout worktree create` made the slice's worktree, WORKTREE and the
// RULES name it: every git and check command runs as `workit <verb> --cwd <worktree> …`.
// The lead must have a WORKIT_SESSION_ID: worker ids derive from it. A
// worker id longer than the ledger's 128 characters hashes its slice part. The fan-in line follows the plan's `fanIn`:
// one PR per slice forbids every merge; integration mode has the worker rebase
// onto the integration tip (`workit git rebase --onto`) before reporting, and
// nothing else. It only reads, apart from hiding `.workit-scratch/` in the repository's info/exclude.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gateCheckNames, loadCheckConfig } from "./check-config";
import { neededChecks } from "./core/policy/check-evidence";
import {
  RISK_PATHS_FILE,
  implementerTierFloor,
  isRiskPath,
  kindOf,
  parseRiskPaths,
} from "./core/policy/lane";
import { fileAt } from "./git/rev";
import {
  CLAUDE_AGENT_FILES,
  claudeSpawnArgs,
  resolveRoleModel,
  type RoleSelector,
} from "./core/role-models";
import { mintBinding, repoIdentity } from "./core/lineage";
import { TaskReader } from "./core/task-read";
import { bindingLine } from "./core/worker-binding";
import { activeStanding, type LedgerActor } from "./ledger";
import {
  branchRef,
  fanoutFail,
  planLeads,
  type FanoutFile,
  type FanoutResult,
  type Slice,
} from "./fanout";
import {
  SCRATCH_DIR,
  excludeScratch,
  findSlice,
  listWorktrees,
  samePath,
  slicePath,
  isWorkerScratch,
  workerScratch,
} from "./fanout-worktree";
import { workerOrders } from "./worker-orders";
import {
  formatSliceTestKindLine,
  formatVerifierTestKindClause,
  sliceTestGuidance,
  type TestKindRecipe,
} from "./core/test-guidance";
import { frozenInstall, installCommand, linkedFrom } from "./worktree-deps";
import { fanoutRows, standingRows } from "./ledger-queries";

export type BriefMode = "new" | "resume";

export type BriefOutcome = {
  fanout: string;
  slice: string;
  mode: BriefMode;
  attempt: number | null;
  branch: string;
  base: string;
  tier: string;
  /** Issues the slice's PR links (the brief's ISSUE line). */
  issues: string[];
  /** The model `models.roles` (or `fanout.tierModels`) names for the tier on the lead's host, else null. */
  model: string | null;
  /** Its effort, when one is configured. */
  effort: string | null;
  /** The model and effort the lead spawns this slice's non-author verifier with, else null. */
  verifier: { model: string; effort: string | null } | null;
  /** The worker's scratch dir, absolute and outside every working tree (`<state>/scratch/<repo dir>/<worker>`). */
  scratch: string;
  /** The host the brief was rendered for (`--host`, else the lead's), or null. */
  host: string | null;
  /** RULE 3's Co-Authored-By trailer for that host, or null when it has none. */
  coAuthor: string | null;
  /** The id a worker exports, or null when its host issues or derives it. */
  session: string | null;
  standing: Array<{ id: string; what: string }>;
  /** Recommended test-kind recipe(s) for this slice when special code kinds apply. */
  testKinds?: TestKindRecipe[];
  text: string;
};

export const DEFAULT_TIMEBOX = "30 minutes";

const REPORT = [
  "REPORT: branch, head SHA, files changed, each VERIFY command with its exit code,",
  "  each ACCEPTANCE line met / not met, rulings you made (`workit ledger ruling`),",
  "  anything out of scope as a follow-up, not a diff. Report heads when pushed; CI is waited on once, at the end.",
  "  A PR body goes through `--body-file -` (stdin), never a shared scratch path.",
];

/**
 * How a worker's identity is settled on the lead's host (host-session.ts,
 * docs/agents/hosts.md):
 *   - `issued`: Claude Code. SubagentStart issues ids only to verifiers and
 *     reviewers, so an implementer keeps the lead's WORKIT_SESSION_ID from its
 *     env and never mints an id;
 *   - `derived`: OpenCode, Codex. The worker's shell carries the host's own
 *     session id, which exporting WORKIT_SESSION_ID cannot replace;
 *   - `declared`: CI, a plain terminal. Nothing vouches for an id, so
 *     the brief declares `<lead>-w-<slice>`.
 */
export type BriefIdentity = "issued" | "derived" | "declared";

/** The hosts a brief renders for, as `--host` spells them. */
export const BRIEF_HOSTS = ["claude_code", "codex", "opencode", "antigravity"] as const;

const familyOf = (host: string | null): string => host?.replace(/_(?:cli|desktop|t3)$/, "") ?? "";

/**
 * A known worker host for `host` (`codex` names Codex's CLI; `claude-code`
 * and `_cli`/`_desktop`/`_t3` spellings are accepted), else null: unset, `cli` (a
 * plain terminal) or a typo.
 */
export const briefHost = (host: string | null): string | null => {
  const spelled = host?.trim().toLowerCase().replaceAll("-", "_") ?? "";
  if (spelled === "codex") return "codex_cli";
  if (spelled === "antigravity") return "antigravity_cli";
  if (spelled === "t3code") return "antigravity_t3";
  return (BRIEF_HOSTS as readonly string[]).includes(familyOf(spelled)) ? spelled : null;
};

/**
 * The Co-Authored-By trailer a host's agents sign commits with, or null for
 * a host with no convention or no host. Claude Code names the model
 * family when the brief's model is a Claude alias (`opus` -> Claude Opus).
 */
export const coAuthorTrailer = (host: string | null, model: string | null): string | null => {
  const family = familyOf(host);
  if (family === "claude_code") {
    const named = /\b(opus|sonnet|haiku|fable)\b/iu.exec(model ?? "")?.[1].toLowerCase();
    const who = named ? `Claude ${named[0].toUpperCase()}${named.slice(1)}` : "Claude";
    return `Co-Authored-By: ${who} <noreply@anthropic.com>`;
  }
  return null;
};

const identityOf = (host: string | null): BriefIdentity => {
  const family = familyOf(host);
  if (family === "claude_code") return "issued";
  if (family === "opencode" || family === "codex" || family === "antigravity") return "derived";
  return "declared";
};

const identityLines = (identity: BriefIdentity, session: string): string[] => {
  if (identity === "issued")
    return [
      "  Session: your env already has WORKIT_SESSION_ID (the lead's id; SubagentStart issues ids only to verifiers and reviewers). Use it as is: workit commands read it and `workit git commit` adds the Workit-Session trailer; never export or hand-mint one.",
    ];
  if (identity === "derived")
    return [
      "  Session: your host already sets WORKIT_SESSION_ID in your shell; export nothing and never hand-mint one.",
    ];
  return [`  export WORKIT_SESSION_ID=${session}`];
};

/**
 * RULES: only what this slice adds to the worker orders. With the slice's
 * worktree made (`worktree`) it is already on the branch, and the orders name
 * its absolute path as every `--cwd`; Workit's hooks keep an implementer
 * inside it (#310).
 */
const rules = (
  mode: BriefMode,
  branch: string,
  base: string,
  worktree: string | null,
  trailer: string | null,
  host: string | null,
): string[] => {
  let first = `First command: \`workit git branch ${branch} --base ${base}\` (your worktree may start on another name).`;
  if (worktree)
    first = `WORKTREE is already on ${branch}${mode === "resume" ? " at its head" : ""}. An implementer's change outside it is denied.`;
  else if (mode === "resume")
    first = `First command: \`git switch ${branch}\`, then continue from its head.`;
  const items = [
    first,
    trailer
      ? `Add \`--trailer "${trailer}"\` to each commit: Co-Authored-By rides in the same commit, never an amend.`
      : null,
    familyOf(host) === "claude_code"
      ? "Only a Claude Code host-isolated worktree (`.claude/worktrees/agent-<id>`) takes plain git instead, as its SubagentStart text says: that isolation refuses a git wrapper."
      : null,
    "A check is a configured one (`workit check <name>`) or an ad-hoc light command (a formatter, one linter, one test file) as `workit check --name <n> -- <cmd>`, which takes no lease. `--heavy` is only for full suites, packaging, builds and knip: one machine-wide lease queues every agent, so never a hand-made flock; `workit lock status` shows who holds it.",
    "A failed review gets one fix round and one recheck. Still failing: stop and report the open finding, never a third round (the lead spawns a decider). A product choice is the user's: report it, do not decide it.",
  ].filter((item): item is string => item !== null);
  return ["RULES:", ...items.map((item, index) => `  ${index + 1}. ${item}`)];
};

/** This repository's skill gates, named only where all of them exist (retro W2.36). */
const WORKIT_SKILL_TESTS = [
  "test/workit-core/skill-set.test.ts",
  "test/workit-core/methods.test.ts",
  "test/behavior/context-budget.test.ts",
  "test/workit-core/generated-copies.test.ts",
];

/**
 * Does a SCOPE entry reach skills or agent definitions (`**\/skills/**`,
 * `**\/agents/**`)? Not under a `docs` dir: `docs/agents/*.md` is prose
 * about agents, not a definition (retro W2.41).
 */
const touchesSkills = (scope: readonly string[]): boolean =>
  scope.some((entry) => {
    const segments = entry.split(/[\\/]/u);
    const hit = segments.findIndex((segment) => segment === "skills" || segment === "agents");
    return hit >= 0 && !segments.slice(0, hit).includes("docs");
  });

/**
 * The extra VERIFY line for a slice whose SCOPE touches skills or agents:
 * targeted tests miss the skill cap, pinned phrases and context budget, which
 * fail only in CI. A `skills` check or group in the checks config is the
 * portable form; else this repository's test files, else a generic rule.
 * `root` is the slice's worktree once made: the worker runs the checks its
 * branch defines, not those of the lead's checkout, which may be behind
 * (retro W2.41: a stale main had no `skills` check).
 */
function skillsVerify(root: string, scope: readonly string[], verify: readonly string[]) {
  if (!touchesSkills(scope)) return [];
  const config = loadCheckConfig(root);
  const named =
    !config.error &&
    (config.checks.some((check) => check.name === "skills") || "skills" in config.groups);
  let command = "run the repo's skill and context-budget checks";
  if (named) command = "workit check skills";
  else if (WORKIT_SKILL_TESTS.every((file) => fs.existsSync(path.join(config.root, file))))
    command = `workit check --name unit -- bun test ${WORKIT_SKILL_TESTS.join(" ")}`;
  if (verify.some((line) => line.includes(command))) return [];
  return [
    `  skills: ${command}  (SCOPE touches skills or agents; targeted tests miss these gates)`,
  ];
}

/**
 * The VERIFY line naming each check a verdict on this slice needs (the
 * repo's verification gate) that its VERIFY lines do not already run by
 * name: a check run ad hoc leaves it missing on the verdict (retro 2026-11-07
 * R5).
 */
/** True when every path in `scope` explicitly names a doc file or PNG asset off risk paths (#1261). */
function isDocsOrAssetsScope(scope: readonly string[], riskPaths: readonly string[]): boolean {
  if (!scope.length) return false;
  return scope.every((entry) => {
    if (isRiskPath(entry, riskPaths)) return false;
    // Open directory globs (`src/**`, `docs/*`) map to extensionless `file` and fail closed.
    const sample = entry
      .replace(/\/\*\*$/u, "/file")
      .replace(/\/\*$/u, "/file")
      .replace(/\*\*/gu, "dir")
      .replace(/\*/gu, "file");
    if (isRiskPath(sample, riskPaths)) return false;
    if (/\.png$/iu.test(sample)) return true;
    return kindOf({ path: sample, added: 1, deleted: 0 }) === "doc";
  });
}

function configuredVerify(
  root: string,
  scope: readonly string[],
  lines: readonly string[],
  riskPaths: readonly string[] = [],
): string[] {
  if (isDocsOrAssetsScope(scope, riskPaths)) return [];
  const config = loadCheckConfig(root);
  if (config.error) return [];
  const named = new Set(
    lines.flatMap((line) =>
      [...line.matchAll(/\bworkit check (?:--cwd \S+ )?([\w.-]+)/gu)].map((match) => match[1]),
    ),
  );
  const missing = neededChecks("full", gateCheckNames(config, "verification")).filter(
    (name) => !named.has(name),
  );
  return missing.length
    ? [
        `  checks: ${missing.map((name) => `workit check ${name}`).join("; ")}  (the configured checks a verdict records: run each by name, never ad hoc)`,
      ]
    : [];
}

/** What a judge's prompt says about findings: the record tools refuse it a resolve. */
const JUDGE_FINDINGS =
  "record findings, never resolve one: a judge cannot, so report whether each is fixed and the lead resolves it";

/**
 * The SPAWN lines a Claude Code lead copies into its Agent calls: the exact
 * args its spawn hook passes as written (retro 2026-11-07 R1: a spawn the hook
 * rewrote is refused in auto mode, and a re-issue dropped run_in_background).
 */
/**
 * A Claude Code spawn's Agent args up to the prompt: `model` and `effort`
 * only where the role's configured value differs from its agent file's
 * (the agent file carries the rest, #899).
 */
const agentCall = (cwd: string, type: string, selector: RoleSelector, slice: string): string => {
  const args = claudeSpawnArgs(cwd, selector);
  const file = CLAUDE_AGENT_FILES[selector.role];
  const same = args && file?.model === args.model && (file.effort ?? null) === args.effort;
  const fields = [
    `subagent_type: "${type}"`,
    ...(args && !same ? [`model: "${args.model}"`] : []),
    ...(args?.effort && !same ? [`effort: "${args.effort}"`] : []),
    "run_in_background: true",
    `description: "${slice}"`,
  ];
  return `Agent ${fields.join(", ")}`;
};

/** `workit fanout brief <slice> --name <plan>`, the plan name quoted when a shell needs it. */
const briefCommand = (slice: string, plan: string): string =>
  `workit fanout brief ${slice} --name ${/^[\w.@%+=:,/-]+$/u.test(plan) ? plan : `'${plan.replaceAll("'", `'\\''`)}'`}`;

/**
 * What `workit fanout worktree create` prints for a made slice: the pointer
 * prompt (WORKTREE first, so the spawn gate reads it however the prompt is
 * spelled, then WORKER, TIER, TIMEBOX and the brief to render) and the spawn
 * that carries it: Claude Code's Agent args, or the host's own implementer.
 */
export function slicePointer(
  cwd: string,
  plan: FanoutFile,
  slice: Slice,
  worktree: string,
  host: string | null,
): { prompt: string; spawn: string } {
  const repoRisk = parseRiskPaths(fileAt(cwd, slice.base, RISK_PATHS_FILE) ?? "");
  const effectiveTier = implementerTierFloor(slice.scope, slice.tier, repoRisk);
  const prompt = [
    `WORKTREE: ${worktree}`,
    `WORKER: ${slice.id}`,
    `TIER: ${effectiveTier}`,
    `TIMEBOX: ${slice.timebox ?? DEFAULT_TIMEBOX}`,
    `Run \`${briefCommand(slice.id, plan.name)}\` and follow it exactly.`,
  ].join("\n");
  const call =
    familyOf(host) === "claude_code"
      ? agentCall(cwd, "workit:implementer", { role: "implementer", tier: effectiveTier }, slice.id)
      : "your host's Workit implementer subagent";
  return { prompt, spawn: `SPAWN: ${call}, prompt: ${JSON.stringify(prompt)}` };
}

function spawnLines(
  cwd: string,
  host: string | null,
  slice: string,
  plan: string,
  tier: RoleSelector["tier"],
  scratch: string,
  candidate: string,
  deps: string | null,
  testKindClause: string | null,
): string[] {
  if (familyOf(host) !== "claude_code") return [];
  const line = (label: string, type: string, selector: RoleSelector, prompt: string) =>
    `${label}: ${agentCall(cwd, type, selector, slice)}, prompt: ${prompt}`;
  return [
    line(
      "SPAWN",
      "workit:implementer",
      { role: "implementer", tier },
      `this brief, or its WORKTREE, WORKER, TIER and TIMEBOX lines plus "Run \`${briefCommand(slice, plan)}\` and follow it exactly."`,
    ),
    line(
      "  verifier SPAWN",
      "workit:verifier",
      { role: "verifier" },
      `the candidate branch with this slice's ACCEPTANCE and VERIFY; probes go in ${scratch}; ${deps ? `${deps}; ` : ""}${testKindClause ? `${testKindClause}; ` : ""}record the verdict as \`workit ledger verdict --cwd ${candidate} --head <commit judged> …\` from any shell directory; ${JUDGE_FINDINGS}`,
    ),
  ];
}

/**
 * The worktree's node_modules as the brief states it (#934), read from the
 * filesystem so a later install or link shows: none yet (INSTALL), an own
 * install (DEPS), or links into another checkout's installed packages, which
 * can drift from the worktree's lockfile (DEPS: LINKED, and the verifier is
 * told). `verifier` is the clause the verifier SPAWN line carries.
 */
function dependencyLines(
  worktree: string,
  made: Record<string, unknown> | undefined,
): { lines: string[]; verifier: string | null } {
  const frozen = frozenInstall(worktree);
  const command = frozen ? installCommand(frozen, worktree) : null;
  const fallback = typeof made?.depsFallback === "string" ? made.depsFallback : null;
  // A lockfile without dependencies installs nothing: no node_modules, still installed.
  if (!fs.existsSync(path.join(worktree, "node_modules")) && made?.deps !== "installed") {
    const install = typeof made?.install === "string" ? made.install : command;
    return {
      lines: install
        ? [
            `INSTALL: \`${install}\` first: this worktree has no node_modules yet${fallback ? ` (${fallback})` : ""}`,
          ]
        : [],
      verifier: null,
    };
  }
  const from = linkedFrom(worktree);
  if (from)
    return {
      lines: [
        `DEPS: LINKED: node_modules links into the installed packages of ${from}${fallback ? ` (the own install failed: ${fallback})` : ""}; they can drift from this worktree's lockfile, so a test that reads installed packages may fail only here${command ? `: before reporting such a failure, replace the links with an own install (remove the worktree's node_modules, then \`${command}\`)` : ""}`,
      ],
      verifier: `the worktree's node_modules is LINKED from ${from}, not its own install: reproduce a failure that reads installed packages on an own install before failing the candidate`,
    };
  return command
    ? {
        lines: [`DEPS: own install (\`${command}\`): nothing is linked from the main checkout`],
        verifier: "the worktree's node_modules is its own install of its lockfile",
      }
    : { lines: [], verifier: null };
}

/** VERIFY's extra lines: the skill gates, then the configured checks neither names. */
function verifyLines(
  root: string,
  scope: readonly string[],
  verify: readonly string[],
  riskPaths: readonly string[] = [],
): string[] {
  const skills = skillsVerify(root, scope, verify);
  return [...skills, ...configuredVerify(root, scope, [...verify, ...skills], riskPaths)];
}

/** A session id fragment that the ledger accepts ([A-Za-z0-9_.:@/+-]). */
const sessionSafe = (text: string): string => text.replace(/[^A-Za-z0-9_.:@/+-]/gu, "-");

/** The ledger's session id limit. */
const SESSION_MAX = 128;

/**
 * The brief's `BINDING:` line (core/lineage.ts): the worker id, the lead's
 * current task (read only; none yet renders null), this repository and the
 * lead. A claim the launch checks, never authority; none when the store does
 * not resolve.
 */
function briefBinding(cwd: string, workerId: string, lead: string): string[] {
  const reader = new TaskReader(cwd);
  const location = reader.location();
  if (!location.ok) return [];
  const report = reader.keyReport();
  const minted = mintBinding({
    workerId,
    taskKey: report.ok ? (report.data.bound[0]?.id ?? null) : null,
    repo: repoIdentity(location.data),
    role: "implementer",
    lead,
  });
  return minted.ok ? [bindingLine(minted.data)] : [];
}

/** `<lead>-w-<slice>[+try<n>]`, with the slice part hashed when the whole would be too long. */
function workerSession(lead: string, slice: string, attempt: number | null): string {
  const tail = attempt === null ? "" : `+try${attempt}`;
  const full = `${lead}-w-${slice}${tail}`;
  if (full.length <= SESSION_MAX) return full;
  const digest = createHash("sha256").update(slice).digest("hex").slice(0, 12);
  return `${lead.slice(0, SESSION_MAX - 3 - digest.length - tail.length)}-w-${digest}${tail}`;
}

export function renderBrief(
  cwd: string,
  plan: FanoutFile,
  input: {
    slice: string;
    mode: BriefMode | null;
    attempt: number | null;
    actor: LedgerActor;
    /** The worker's host (`--host`, normalized by briefHost), else the lead's. */
    host?: string | null;
  },
): FanoutResult<BriefOutcome> {
  const found = findSlice(plan, input.slice);
  if (!found.ok) return found;
  const slice = found.data;
  const ledger = fanoutRows(cwd, plan);
  if (!ledger.ok) return fanoutFail(ledger.code, ledger.error, ledger.unblock);
  if (!input.actor.session)
    return fanoutFail(
      "blocked",
      "WORKIT_SESSION_ID is not set: worker session ids derive from the lead's",
      "export WORKIT_SESSION_ID=<your session id>, then render the brief again",
    );
  const branch = input.attempt === null ? slice.branch : `${slice.branch}-try${input.attempt}`;
  const taken = plan.slices.find((other) => other.id !== slice.id && other.branch === branch);
  if (taken)
    return fanoutFail(
      "invalid_input",
      `attempt branch ${branch} is slice ${taken.id}'s branch`,
      "pick another --attempt number, or rename one of the branches in the plan",
    );
  const head = branchRef(cwd, branch);
  const planned = `${slicePath(cwd, slice)}${input.attempt === null ? "" : `+try${input.attempt}`}`;
  const made = ledger.value.findLast(
    (row) =>
      row.type === "fanout.worktree.created" &&
      row.fanout === plan.name &&
      row.slice === slice.id &&
      typeof row.path === "string" &&
      samePath(row.path, planned),
  );
  const fresh = Boolean(head) && made?.baseSha === head;
  // A dependent slice made after its dependencies landed starts on the trunk (#506).
  const sliceBase = typeof made?.startBase === "string" ? made.startBase : slice.base;
  const mode: BriefMode = input.mode ?? (head && !fresh ? "resume" : "new");
  if (mode === "resume" && !head)
    return fanoutFail(
      "not_found",
      `MODE resume needs the branch ${branch}, which does not exist here`,
      `workit fanout brief ${slice.id} --mode new`,
    );

  const exists = listWorktrees(cwd).some((entry) => samePath(entry.path, planned));
  const deps = exists ? dependencyLines(planned, made) : null;
  // Judges' probes stay in the candidate worktree, hidden through info/exclude.
  excludeScratch(cwd);
  const probes = exists
    ? `${planned}/${SCRATCH_DIR}`
    : `${SCRATCH_DIR}/ at the candidate worktree root`;
  const recorded = typeof made?.scratch === "string" ? made.scratch : null;
  const scratch =
    recorded && isWorkerScratch(recorded)
      ? recorded
      : workerScratch(cwd, `${slice.id}${input.attempt === null ? "" : `+try${input.attempt}`}`);
  const scratchLine = fs.existsSync(scratch)
    ? `SCRATCH: ${scratch}  (yours alone, outside the repo; temp files go here, never a shared path)`
    : `SCRATCH: ${scratch}  (mkdir -p it; yours alone, outside the repo; never a shared path)`;

  const orders = standingRows(cwd);
  if (!orders.ok) return fanoutFail(orders.code, orders.error, orders.unblock);
  const standing = activeStanding(orders.value, plan.name, planLeads(plan)).map((row) => ({
    id: row.id,
    what: String(row.what),
  }));
  const host = input.host ?? input.actor.host;
  const identity = identityOf(host);
  const repoRisk = parseRiskPaths(fileAt(cwd, sliceBase, RISK_PATHS_FILE) ?? "");
  const effectiveTier = implementerTierFloor(slice.scope, slice.tier, repoRisk);
  const model = resolveRoleModel(cwd, { role: "implementer", tier: effectiveTier }, host);
  const verifier = resolveRoleModel(cwd, { role: "verifier" }, host);
  const coAuthor = coAuthorTrailer(host, model?.model ?? null);
  const minted = workerSession(sessionSafe(input.actor.session), slice.id, input.attempt);
  const session = identity === "declared" ? minted : null;
  const workerId = `${slice.id}${input.attempt === null ? "" : `+try${input.attempt}`}`;
  const testKinds = sliceTestGuidance({ scope: slice.scope, branch, goal: slice.goal });
  const testKindLine = formatSliceTestKindLine(testKinds);
  const verifierTestKind = formatVerifierTestKindClause(testKinds);
  const fanIn =
    plan.fanIn === "integration"
      ? [
          `FAN-IN: integration branch ${plan.trunk}. Before you report, run \`workit git${exists ? ` --cwd ${planned}` : ""} rebase --onto ${plan.trunk}\``,
          "  and re-run VERIFY, so the lead's merge is a fast-forward. A conflict aborts the rebase: report its paths.",
          "  No other rebase, and no merge, retarget, push or force-push.",
        ]
      : [
          "FAN-IN: one PR per slice. Never rebase, retarget, merge or force-push: the lead owns topology.",
        ];

  const lines = [
    workerOrders(exists ? planned : null, host === "opencode" ? undefined : { maxDepth: 1 }),
    "STANDING:",
    ...(standing.length
      ? standing.map((order) => `  - ${order.what}`)
      : ["  - none recorded beyond this brief"]),
    `MODE: ${mode}${input.attempt === null ? "" : `  (race attempt ${input.attempt}: the lead keeps the attempt with the best verdict)`}`,
    `WORKER: ${workerId}`,
    ...briefBinding(cwd, workerId, input.actor.session),
    `GOAL: ${slice.goal}`,
    `SCOPE: ${slice.scope.join(", ")}`,
    ...(slice.owns.length ? [`  owns: ${slice.owns.join(", ")}`] : []),
    `  branch: ${branch}   base: ${sliceBase}`,
    `CONTEXT: ${slice.context ?? "none given: read the files in SCOPE and the neighbours they import"}`,
    ...(slice.issues.length
      ? [
          `ISSUE: ${slice.issues.join(", ")}  (\`workit pr create\` on ${branch} links ${slice.issues.length === 1 ? "it" : "them"} by itself; no --issue needed)`,
        ]
      : []),
    ...(mode === "resume" && head
      ? [
          `  resume: continue ${branch} from ${head.slice(0, 12)}; read \`git log ${sliceBase}..${branch}\` and \`workit ledger list --branch ${branch}\` (the last report, verdicts, rulings)`,
        ]
      : []),
    "ACCEPTANCE:",
    ...slice.acceptance.map((line) => `  - ${line}`),
    `VERIFY: ${slice.verify.join("; ")}`,
    ...verifyLines(exists ? planned : cwd, slice.scope, slice.verify, repoRisk),
    ...(testKindLine ? [testKindLine] : []),
    ...(slice.reason ? [`REASON: ${slice.reason}`] : []),
    `TIER: ${effectiveTier}`,
    ...(model
      ? [
          `  model: ${model.model}${model.effort ? `  effort: ${model.effort}` : ""}  (${model.source})`,
        ]
      : []),
    ...(verifier
      ? [
          `  verifier: model ${verifier.model}${verifier.effort ? `  effort ${verifier.effort}` : ""}  (${verifier.source})`,
        ]
      : []),
    // Claude Code's verifier SPAWN line carries it in the prompt.
    ...(identity === "derived"
      ? [`  judges: tell the verifier or reviewer you launch: ${JUDGE_FINDINGS}`]
      : []),
    ...spawnLines(
      cwd,
      host,
      slice.id,
      plan.name,
      effectiveTier,
      probes,
      exists ? planned : "<candidate worktree>",
      deps?.verifier ?? null,
      verifierTestKind,
    ),
    `TIMEBOX: ${slice.timebox ?? DEFAULT_TIMEBOX}; past it without a new commit you will be replaced`,
    scratchLine,
    `FORBIDDEN: ${slice.forbidden.join("; ")}`,
    ...fanIn,
    ...REPORT,
    exists
      ? `WORKTREE: ${planned}  (made by \`workit fanout worktree create ${slice.id}\`; yours alone)`
      : `WORKTREE: ${planned}  (not made yet: the lead runs \`workit fanout worktree create ${slice.id}\` before spawning, then renders this brief again)`,
    ...(deps?.lines ?? []),
    ...identityLines(identity, minted),
    ...rules(mode, branch, sliceBase, exists ? planned : null, coAuthor, host),
  ];
  return {
    ok: true,
    data: {
      fanout: plan.name,
      slice: slice.id,
      mode,
      attempt: input.attempt,
      branch,
      base: sliceBase,
      tier: effectiveTier,
      issues: slice.issues,
      model: model?.model ?? null,
      effort: model?.effort ?? null,
      verifier: verifier ? { model: verifier.model, effort: verifier.effort } : null,
      scratch,
      host,
      coAuthor,
      session,
      standing,
      ...(testKinds.length ? { testKinds } : {}),
      text: `${lines.join("\n")}\n`,
    },
  };
}
