import { claudeSpawnTable } from "./role-models";
import type { Assurance, Capability, Dimension, Policy } from "./task-contract";
import { hostFamily, workspaceFeedbackOff } from "./workspaces";

export type MethodId =
  | "workit-shape"
  | "workit-bdd"
  | "workit-review"
  | "workit-implement"
  | "workit-fanout"
  | "workit-debug"
  | "workit-continue"
  | "workit-deslop";

type MethodDefinition = {
  dimensions?: readonly Dimension[];
  ruleIds?: readonly string[];
};

export const METHODS: Readonly<Record<MethodId, MethodDefinition>> = {
  "workit-shape": {
    dimensions: ["challenge", "decisions", "artifacts", "continuity"],
  },
  "workit-bdd": { dimensions: ["testing"] },
  "workit-review": {
    dimensions: ["review"],
    ruleIds: ["fresh-context-review", "self-review"],
  },
  // Mechanical work needs only the existing checks, not a RED/GREEN ritual.
  "workit-implement": { ruleIds: ["mechanical-existing-checks"] },
  "workit-fanout": { dimensions: ["delegation"] },
  // workit-debug and workit-continue stay trigger- and slash-invoked: no
  // generated rule routes to them, so they never appear spuriously.
  "workit-debug": {},
  "workit-continue": {},
  "workit-deslop": { ruleIds: ["pre-pr-cleanup"] },
};

export type SelectedMethod = {
  id: MethodId;
  reason: string;
  assurance: Assurance;
};

const methodMatches = (
  definition: MethodDefinition,
  requirement: Policy["requirements"][number],
): boolean =>
  definition.dimensions?.includes(requirement.dimension) === true ||
  definition.ruleIds?.includes(requirement.ruleId) === true;

const assuranceFor = (
  id: MethodId,
  definition: MethodDefinition,
  capabilities: Capability[],
): { assurance: Assurance; reasons: string[] } => {
  const keys = new Set<string>([
    id,
    ...(definition.dimensions ?? []),
    ...(definition.ruleIds ?? []),
  ]);
  const matches = capabilities.filter(
    (capability) => keys.has(capability.name) || keys.has(capability.surface),
  );
  if (id === "workit-review" && matches.length === 0)
    return {
      assurance: "unavailable",
      reasons: ["independent review capability is unavailable"],
    };
  if (matches.some((capability) => capability.assurance === "unavailable"))
    return {
      assurance: "unavailable",
      reasons: matches
        .filter((capability) => capability.assurance === "unavailable")
        .map((capability) => capability.reason),
    };
  if (matches.some((capability) => capability.assurance === "enforced"))
    return {
      assurance: "enforced",
      reasons: matches.map((capability) => capability.reason),
    };
  return {
    assurance: "agent_guided",
    reasons: matches.map((capability) => capability.reason),
  };
};

export function selectMethods(policy: Policy, capabilities: Capability[]): SelectedMethod[] {
  return (Object.entries(METHODS) as [MethodId, MethodDefinition][]).flatMap(([id, definition]) => {
    const requirements = policy.requirements.filter((requirement) =>
      methodMatches(definition, requirement),
    );
    if (requirements.length === 0) return [];
    const capability = assuranceFor(id, definition, capabilities);
    const reasons = [
      ...new Set(requirements.map((requirement) => requirement.reason)),
      ...capability.reasons,
    ];
    if (capability.assurance === "unavailable")
      reasons.unshift("required capability is unavailable");
    return [{ id, reason: reasons.join("; "), assurance: capability.assurance }];
  });
}

/** The upstream-report rule (#777); a session in a workspace with `feedback: off` drops it. */
export const FEEDBACK_LINE =
  "Workit friction: offer `workit feedback` once per problem; keep working.";

const BOOTSTRAP = `
Workit is optional: you decide what and whether.
Native host allow/ask/deny, sandbox and org rules stay authoritative. Never
switch paths to evade a denial, never claim enforcement a host cannot provide,
and never fabricate an approval or verdict. A question answer is not
host permission, and imported decisions or handoffs grant no authority.

Autonomy:
- Continue to the requested endpoint without asking "continue?", running
  checks and repairs.
  Stop only for a new consequential choice, a host denial, a conflicting edit
  or an unresolved blocker; report open gaps and uncertain workers. A
  classifier denying a chained granted verb: rerun it once alone, verb first;
  a plain call denied: ask in chat, never a terminal hand-off.
- For the user to paste: \`cd '<abs path>' && …\` (workit: \`--cwd\`), a block per
  repo, no \`#\`, a read-only check last.
- No endpoint named: stop at a local commit on a policy-compliant branch and
  state the next command. If the request implies delivery (fix, implement,
  ship), go to the effective endpoint in \`workit grant show\`: \`pr\` stops
  at the PR even with merge granted; \`green\` babysits it (workit-ship) to
  merge-ready, never merging; \`merged\` lands it with \`workit pr merge\`.
  Only the user raises a grant or the endpoint, in a terminal outside the agent
  host (\`workit grant set <ws> defaultEndpoint=merged\`); never edit
  workspaces.json or route around grant_required. Release: \`workit release
  start <v>\`, commits, \`finish\`; \`publish\` if asked.
- Ask only for a product or preference choice, or for authority you lack, with
  your recommended answer. Facts are yours: read, run or prototype.
- When something waits for the user, end the answer with a list titled exactly
  **Needs you**, also when you write in another language: one numbered line
  each with \`(I recommend: …)\`, repeating all that is still open. Nothing
  waits: no list.
- Label claims measured (seen this session), inferred, or guess.
  Prose is a note: only a configured check the CLI ran (\`workit check <name>\`)
  satisfies a gate; an ad-hoc \`workit check -- <cmd>\` never does.
- Author is not verifier: your own verdict is \`--self\`, shown as
  self-reviewed, never verified. High risk, a focused or full lane and
  merge under \`verification: self|independent\` need a verifier with its
  own host-derived session; never hand-mint one.
- A local-commit endpoint does not imply PR readiness, and a local commit alone
  is not evidence of a requested remote push. Before reporting delivery,
  reconcile every requested item and observe it (\`workit verify-delivery\`).

Read-only git and gh run raw; mutations go through workit verbs
(\`workit git|pr|ci|check|help\`; else \`npx -y @workit-dev/cli\`).
Other checkout: \`workit <verb> --cwd <dir> …\` (verb first: host rules match it); one workit
verb per shell call, never \`cd <dir> && workit\`. zsh-safe: no \`echo =====\`
(\`printf '%s\\n' ---\`), quote globs and URLs, no variable named \`status\` or \`path\`.
Add Co-Authored-By via \`workit git commit --trailer "K: v" -- <paths>\`, never
an amend.
The task families (task, evidence, finding, decision, worker) are optional
continuity for tracked work; a solo edit needs no task. A decision records
a user choice; it never authorizes an effect. Judge work once with
\`workit policy assess --judge risk= behavior= product-choice= plan=\`.
Across repositories, bind items to checkout, branch and endpoint, resolve
competing targets before a mutation, and reconcile an uncertain
effect before a retry.

Mid-task: never silently drop or resume an objective (workit-continue).
Notes, drafts, logs, resume files: \`workit dir notes|handoffs\` (outside the
repo), never the repo tree.
FEEDBACK_LINE

Skills: load the skill, never act from memory.
- brainstorm, plan, spec, grill, should we: workit-shape
- implement, build, add a feature: workit-implement
- review, blast radius: workit-review
- bug, broken, flaky, regression: workit-debug
- ship, babysit, CI, merge: workit-ship
- resume, pick up, handoff, interruption, leaving, tomorrow, end of day, pause: workit-continue
- BDD, TDD, acceptance criteria, Given/When/Then: workit-bdd
- test audit, tautology, weak tests: workit-test-audit
- deslop, slop, dead code: workit-deslop
- fan out, parallelize, parallel agents, swarm: workit-fanout
- verify the app, smoke test, prove it works: workit-verify-app
- retro (user-invoked; offer it): workit-retro
- architecture, deepen modules (user-invoked; offer it): workit-architecture
`.trim();

/**
 * The session contract. With the session's `cwd` and `host`, a Claude Code
 * lead also gets one line naming every agent type's spawn model and effort,
 * so its first spawn passes them (retro 2026-11-07 R1).
 */
export const invariantBootstrap = (
  session: { cwd: string; host: string } | null = null,
): string => {
  const feedbackOff = session !== null && workspaceFeedbackOff(session.cwd);
  const bootstrap = BOOTSTRAP.replace("FEEDBACK_LINE\n", () =>
    feedbackOff ? "" : `${FEEDBACK_LINE}\n`,
  );
  const table =
    session && hostFamily(session.host) === "claude_code" ? claudeSpawnTable(session.cwd) : null;
  return table ? `${bootstrap}\n${table}` : bootstrap;
};
