// OpenCode V2: an in-process plugin; hooks call core/hooks functions directly.
import type { HostDescriptor } from "../descriptor";

export const OPENCODE_DESCRIPTOR: HostDescriptor = {
  host: "opencode",
  label: "OpenCode",
  verifiedAgainst: "@opencode/plugin 2.0.18",
  docs: ["https://opencode.ai/v2/docs/build/plugins/"],
  transport: "in-process-plugin",
  events: {
    // No separate start event: context is injected on every agent-loop call.
    "session.start": { support: "none", native: null },
    // No exit event either: a deleted session's processes stop, the rest at
    // the reap on the plugin's first event or any host's session start.
    "session.end": { support: "partial", native: 'event("session.deleted")' },
    "context.turn": { support: "native", native: 'session.hook("context")' },
    "shell.pre": { support: "native", native: 'permission.hook("evaluate")' },
    "tool.pre": { support: "native", native: 'tool.hook("execute.before")' },
    "write.pre": { support: "native", native: 'permission.hook("evaluate")' },
    "shell.post": { support: "native", native: 'tool.hook("execute.after")' },
    "question.post": { support: "native", native: 'tool.hook("execute.after")' },
    "subagent.start": { support: "native", native: 'tool.hook("execute.before") subagent' },
    "subagent.stop": { support: "native", native: 'tool.hook("execute.after") subagent' },
    "prompt.submit": { support: "undocumented", native: null },
    "compact.pre": { support: "native", native: 'session.hook("compaction")' },
    "compact.post": { support: "native", native: 'event("session.compaction.ended")' },
    // No stop hook: the plugin's event subscription sees session.execution.succeeded and
    // resumes the session with `ctx.session.synthetic({resume: true})`
    // (@opencode/client 2.0.18). Partial: the continuation lands after the
    // session went idle, and resume semantics are inferred from the schema.
    stop: { support: "partial", native: 'event("session.execution.succeeded")' },
  },
  shellPolicy: { deny: "native", channel: "effect", failClosed: false, rewrite: "native" },
  context: {
    sessionStart: "none",
    perTurn: "native",
    afterCompact: "native",
    task: "session-bound",
    // The context hook rebuilds the system prompt on every agent-loop call.
    turnResend: "every-turn",
  },
  subagents: {
    identity: "native",
    parentBinding: "native",
    blockStart: "native",
    worktreeIsolation: "undocumented",
    maxConcurrency: "undocumented",
    agentPrefix: "workit-",
  },
  provenance: { sessionId: "native", agentIdOnTool: "native", postToolObserve: "native" },
  interaction: { questions: "native", writeBoundary: "partial" },
  stopControl: "partial",
  shellAvailable: "native",
  perEventCost: "low",
  capabilities: [
    {
      name: "known_product_writes",
      surface: "edit/shell",
      refs: ["permission.evaluate"],
      requires: [],
      assurance: "unavailable",
      reason:
        "file writes are host-policy; OpenCode native permissions govern them, workit no longer gates write tools",
    },
    {
      name: "direct_child_workers",
      surface: "subagent",
      refs: ["subagent"],
      requires: ["subagents.parentBinding", "subagents.blockStart"],
      assurance: "enforced",
      reason:
        "nested subagent launches are denied and observed child sessions are parent-bound before they may own a worker",
    },
    {
      name: "fresh-context-review",
      surface: "subagent",
      refs: ["subagent"],
      requires: ["event:subagent.start"],
      assurance: "agent_guided",
      reason:
        "independent review runs as a native child session; the ledger tells its verdicts from the author's",
    },
  ],
};
