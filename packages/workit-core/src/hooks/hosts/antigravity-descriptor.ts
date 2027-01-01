// Pure metadata descriptor for Google Antigravity CLI (`agy`) and T3 Code
// Antigravity provider. Kept free of runtime I/O / SQLite so every host hook
// bundle can inspect descriptors without pulling optional store readers.
import type { HostDescriptor } from "../descriptor";
import { nonEmpty } from "./fields";

export type AntigravityHost = "antigravity_cli" | "antigravity_t3";

export function detectAntigravitySurface(env: NodeJS.ProcessEnv): AntigravityHost {
  return nonEmpty(env.T3CODE_THREAD_ID) ? "antigravity_t3" : "antigravity_cli";
}

export const ANTIGRAVITY_DESCRIPTOR: HostDescriptor = {
  host: "antigravity_cli",
  label: "Antigravity",
  verifiedAgainst: "agy 1.6.7 (tried, and antigravity.google/docs/hooks); T3 Code Antigravity ACP",
  docs: ["https://antigravity.google/docs/hooks", "https://antigravity.google/docs/plugins"],
  transport: "hook-process",
  events: {
    "session.start": { support: "native", native: "SessionStart" },
    // Antigravity has no SessionEnd hook; start-time orphan reap covers teardown.
    "session.end": { support: "none", native: null },
    "context.turn": { support: "native", native: "PreInvocation" },
    "shell.pre": { support: "native", native: "PreToolUse" },
    "tool.pre": { support: "native", native: "PreToolUse" },
    "write.pre": { support: "native", native: "PreToolUse" },
    "shell.post": { support: "native", native: "PostToolUse" },
    // agy 1.6.7 has the answer as text in `result`: a line `A1: Blue` for each question.
    "question.post": { support: "native", native: "PostToolUse" },
    // Native subagents carry ANTIGRAVITY_ROOT_CONVERSATION_ID != ANTIGRAVITY_CONVERSATION_ID in
    // their shell; in agy 1.6.7 their hooks have it only as the payload's `rootConversationId`,
    // and their role only from the lead's call (hooks/antigravity-helpers.ts).
    // T3 delegated children carry lineage.relationshipToParent === "subagent" in statev2.sqlite.
    "subagent.start": { support: "native", native: "SessionStart" },
    // A helper's own Stop.
    "subagent.stop": { support: "native", native: "Stop" },
    "prompt.submit": { support: "native", native: "PreInvocation" },
    "compact.pre": { support: "none", native: null },
    "compact.post": { support: "none", native: null },
    stop: { support: "native", native: "Stop" },
  },
  shellPolicy: {
    deny: "native",
    channel: "permissionDecision",
    failClosed: false,
    rewrite: "native",
  },
  context: {
    sessionStart: "native",
    perTurn: "native",
    afterCompact: "partial",
    task: "single-active",
    // injectSteps systemMessage persists across turns in the Antigravity trajectory.
    turnResend: "on-change",
  },
  subagents: {
    identity: "native",
    parentBinding: "native",
    blockStart: "native",
    worktreeIsolation: "native",
    maxConcurrency: "undocumented",
    agentPrefix: "workit-",
  },
  provenance: {
    sessionId: "native",
    agentIdOnTool: "native",
    postToolObserve: "native",
  },
  interaction: { questions: "native", writeBoundary: "partial" },
  stopControl: "native",
  shellAvailable: "native",
  perEventCost: "low",
  capabilities: [
    {
      name: "known_product_writes",
      surface: "PreToolUse",
      refs: ["PreToolUse"],
      requires: [],
      assurance: "unavailable",
      reason: "PreToolUse hooks fail open; host file-write permissions remain authoritative",
    },
    {
      name: "fresh-context-review",
      surface: "SessionStart",
      refs: ["SessionStart", "PreToolUse"],
      requires: ["event:subagent.start", "provenance.sessionId"],
      observed: ["session.start"],
      assurance: "agent_guided",
      reason:
        "each Antigravity subagent and T3 delegate carries its own ANTIGRAVITY_CONVERSATION_ID so verdicts stay distinct from the author",
      unavailableReason: "Antigravity SessionStart hook is unavailable for independent review",
    },
    {
      name: "native_subagents",
      surface: "SessionStart/PreToolUse",
      refs: ["SessionStart", "PreToolUse"],
      requires: ["event:subagent.start", "subagents.blockStart"],
      observed: ["session.start"],
      assurance: "agent_guided",
      reason:
        "PreToolUse gates invoke_subagent and delegate_task before launch; SessionStart detects child identity via root conversation ID or T3 lineage",
      unavailableReason: "Antigravity subagent hooks are unavailable",
    },
    {
      name: "arbitrary_shell_write",
      surface: "unobservable_shell",
      refs: ["PreToolUse"],
      requires: [],
      assurance: "unavailable",
      reason:
        "Only literal run_command strings are interceptable; arbitrary shell writes are not provable",
    },
    {
      name: "compact_context",
      surface: "PreInvocation",
      refs: ["PreInvocation"],
      requires: ["context.perTurn"],
      observed: ["session.start"],
      assurance: "agent_guided",
      reason: "PreInvocation re-injects changed turn context when trajectory state shifts",
    },
  ],
};

export const antigravityDescriptor = (host: AntigravityHost): HostDescriptor => ({
  ...ANTIGRAVITY_DESCRIPTOR,
  host,
  label: host === "antigravity_t3" ? "Antigravity (T3 Code)" : "Antigravity",
});
