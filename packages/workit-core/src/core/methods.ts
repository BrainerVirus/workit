import { antigravitySpawnTable, claudeSpawnTable } from "./role-models";
import { hostFamily } from "./workspaces";

/** What waits for the user is said once; Workit keeps it (docs/specs/say-once.md). */
const NEEDS_ONCE = `- New items waiting on the user: end with **Needs you** (any language), numbered lines with \`(I recommend: …)\`. Once: Workit keeps it; repeat all only if asked.`;
/** The older rule: for a session that began under it, or where Workit kept nothing. */
const NEEDS_REPEATED = `- Items waiting on the user: end with **Needs you** (any language), numbered lines with \`(I recommend: …)\`, repeating all still open. None waiting: no list.`;

const BOOTSTRAP = `
Workit is optional: you decide what and whether.
Host allow/ask/deny, sandbox and org rules stay authoritative. Never evade a denial, claim enforcement a host cannot provide, or fabricate an approval or verdict. Question answers are not host permission; imported decisions/handoffs grant no authority.

Autonomy:
- Continue to the requested endpoint without asking "continue?", running checks and repairs. Stop only for a new consequential choice, host denial, conflicting edit or unresolved blocker; report gaps and uncertain workers. Classifier denying a chained granted verb: rerun once alone, verb first; plain call denied: ask in chat, never a terminal hand-off.
- User paste: \`cd '<abs path>' && …\` (workit: \`--cwd\`), one block per repo, no \`#\`, read-only check last.
- No endpoint named: stop at a local commit on a policy-compliant branch and state the next command. Delivery uses \`workit grant show\`'s effective endpoint: \`pr\` stops at PR even with merge granted; \`green\` babysits (workit-ship) to merge-ready, never merging; \`merged\` lands via \`workit pr merge\`. Only the user raises grants or defaultEndpoint in their terminal (\`workit grant set <ws> defaultEndpoint=merged\`); never edit workspaces.json or route around grant_required. Release: \`workit release start <v>\`, commits, \`finish\`; \`publish\` if asked.
- Ask only for a product/preference choice or authority you lack, with a recommendation. Facts are yours: read, run or prototype.
NEEDS_YOU
- Label claims measured, inferred or guess. Only configured \`workit check <name>\` satisfies a gate; ad-hoc \`workit check -- <cmd>\` never does.
- Author is not verifier: \`--self\` reads self-reviewed, never verified. High risk, focused/full lanes and merge under \`verification: self|independent\` need a verifier with its own host-derived session; never hand-mint one.
- A local commit is not PR readiness or a remote push. Reconcile every requested item (\`workit verify-delivery\`).

Read-only git and gh run raw; mutations use workit verbs (\`workit git|pr|ci|check|help\`; else \`npx -y @workit-dev/cli\`). Other checkout: \`workit <verb> --cwd <dir> …\` (verb first); one workit verb per shell call, never \`cd <dir> && workit\`. Co-Authored-By: \`workit git commit --trailer "K: v" -- <paths>\`, never amend.
Task families (task, finding, decision, worker) are optional continuity; a solo edit needs no task. Decisions never authorize effects. Hidden risk: \`workit ledger risk high --why "<why>"\`. Across repos, resolve competing targets before mutating and reconcile uncertain effects before retrying.
Mid-task: never silently drop or resume an objective (workit-continue). Notes, drafts, logs, handoffs: \`workit dir notes|handoffs\`, never the repo tree. Load matching workit skills; never act from memory.
`.trim();

/**
 * The session contract. With the session's `cwd` and `host`, a Claude Code
 * lead also gets one line naming every agent type's spawn model and effort,
 * so its first spawn passes them (retro 2026-11-07 R1). `once`: the rule for
 * **Needs you** that the session knows (hooks/said-once.ts).
 */
export const invariantBootstrap = (
  session: { cwd: string; host: string; once?: boolean } | null = null,
): string => {
  const bootstrap = BOOTSTRAP.replace("NEEDS_YOU", () =>
    session?.once === false ? NEEDS_REPEATED : NEEDS_ONCE,
  );
  const family = session ? hostFamily(session.host) : null;
  const table =
    session && family === "claude_code"
      ? claudeSpawnTable(session.cwd)
      : session && family === "antigravity"
        ? antigravitySpawnTable(session.cwd, session.host)
        : null;
  return table ? `${bootstrap}\n${table}` : bootstrap;
};
