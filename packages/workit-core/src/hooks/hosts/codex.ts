// Codex CLI and Desktop: command hooks (hooks/hooks.json) mapped onto the protocol.
import type { HostDescriptor } from "../descriptor";
import type { HookDecision, HookEvent, HookEventKind, HostAdapter } from "../protocol";
import { hookFolder } from "../cwd-normalize";
import { commandText, isRecord, isWriteTool, nonEmpty, optionalText, writeTargets } from "./fields";

export type CodexHost = "codex_cli" | "codex_desktop";
export type CodexHookEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PostToolUse"
  | "SubagentStart"
  | "SubagentStop"
  | "Stop";
// The session-start.command.input schema in codex-cli 0.160.1 lists fork as a source.
type SessionSource = "startup" | "resume" | "clear" | "compact" | "fork";

export type CodexHookInput = {
  hook_event_name: CodexHookEvent;
  session_id: string;
  cwd: string;
  goneCwd?: string;
  model: string | null;
  permission_mode: string | null;
  transcript_path: string | null;
  source?: SessionSource;
  turn_id?: string;
  /** UserPromptSubmit: the prompt about to be sent. */
  prompt?: string | null;
  tool_name?: string;
  tool_input?: unknown;
  /** The shell command as one string; argv arrays are joined. */
  command?: string;
  tool_use_id?: string;
  /** PostToolUse: the model-facing tool output. */
  tool_response?: string;
  agent_id?: string;
  agent_type?: string;
  agent_transcript_path?: string | null;
  last_assistant_message?: string | null;
  stop_hook_active?: boolean;
};

export type CodexParseResult = { ok: true; data: CodexHookInput } | { ok: false; error: string };

export function detectCodexSurface(env: NodeJS.ProcessEnv): CodexHost {
  return env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE === "Codex Desktop" ||
    Boolean(env.CODEX_ELECTRON_RESOURCES_PATH)
    ? "codex_desktop"
    : "codex_cli";
}

export const CODEX_DESCRIPTOR: HostDescriptor = {
  host: "codex_cli",
  label: "Codex",
  // The hook JSON schemas embedded in the codex-cli 0.160.1 binary
  // (pre-tool-use, user-prompt-submit, subagent-start .command.input/output)
  // and the hooks page: "PreToolUse can intercept Bash, file edits performed
  // through apply_patch, MCP tool calls…"; apply_patch arrives as tool_name
  // "apply_patch" with the patch in tool_input.command (Edit and Write are
  // matcher aliases only).
  verifiedAgainst:
    "codex-cli 0.160.1 (hook JSON schemas in the binary); Codex Desktop 26.901.20858",
  docs: ["https://developers.openai.com/codex/hooks"],
  transport: "hook-process",
  events: {
    "session.start": { support: "native", native: "SessionStart" },
    // codex-cli 0.169.0-alpha.11.1 runs SessionEnd hooks, but the payload has
    // no agent id and subagents carry the lead's session_id, so a subagent's
    // end could not be told from the lead's (L): not registered. The next
    // session start's orphan reap stops a Codex session's processes once its
    // host exits.
    "session.end": { support: "none", native: null },
    "context.turn": { support: "native", native: "UserPromptSubmit" },
    "shell.pre": { support: "native", native: "PreToolUse" },
    "tool.pre": { support: "native", native: "PreToolUse" },
    // PreToolUse covers apply_patch; the files come from the patch body.
    "write.pre": { support: "native", native: "PreToolUse" },
    "shell.post": { support: "native", native: "PostToolUse" },
    // No hook sees request_user_input: PreToolUse fires for the shell, apply_patch and MCP tools.
    "question.post": { support: "none", native: null },
    "subagent.start": { support: "native", native: "SubagentStart" },
    "subagent.stop": { support: "native", native: "SubagentStop" },
    "prompt.submit": { support: "native", native: "UserPromptSubmit" },
    // Codex ignores what PreCompact prints and gives PostCompact no summary
    // (its documentation), so neither is registered.
    "compact.pre": { support: "none", native: null },
    "compact.post": { support: "none", native: null },
    // stop.command.input (codex-cli 0.160.1): stop_hook_active,
    // last_assistant_message, turn_id; output `{"decision":"block","reason"}`.
    stop: { support: "native", native: "Stop" },
  },
  shellPolicy: {
    deny: "native",
    channel: "permissionDecision",
    failClosed: false,
    rewrite: "none",
  },
  context: {
    sessionStart: "native",
    perTurn: "native",
    afterCompact: "native",
    task: "single-active",
    // UserPromptSubmit additionalContext stays in the thread as developer context.
    turnResend: "on-change",
  },
  subagents: {
    identity: "native",
    parentBinding: "none",
    blockStart: "none",
    worktreeIsolation: "undocumented",
    maxConcurrency: "undocumented",
    agentPrefix: "workit-",
  },
  // Measured on codex-cli 0.171: a subagent's tool hooks carry agent_id (its own
  // thread) and agent_type beside the lead's session_id; the lead's carry no agent_id.
  provenance: { sessionId: "native", agentIdOnTool: "partial", postToolObserve: "native" },
  interaction: { questions: "none", writeBoundary: "partial" },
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
      reason: "file writes are host-policy; PreToolUse allows write tools",
    },
    {
      name: "fresh-context-review",
      surface: "SubagentStart",
      refs: ["SubagentStart"],
      requires: ["event:subagent.start"],
      observed: ["subagent.start"],
      assurance: "agent_guided",
      reason:
        "independent review runs as a bounded subagent; the ledger tells its verdicts from the author's, and stops remain untrusted",
      unavailableReason: "Codex subagent lifecycle hooks are unavailable for independent review",
    },
    {
      name: "native_subagents",
      surface: "SubagentStart/SubagentStop",
      refs: ["SubagentStart", "SubagentStop"],
      requires: ["event:subagent.start", "event:subagent.stop"],
      observed: ["subagent.start", "subagent.stop"],
      assurance: "agent_guided",
      reason: "Codex reports stable child identities, but cannot block creation",
      unavailableReason: "Codex subagent lifecycle hooks are untrusted or incomplete",
    },
    {
      name: "native_subagent_start",
      surface: "SubagentStart",
      refs: ["SubagentStart"],
      requires: ["event:subagent.start"],
      observed: ["subagent.start"],
      assurance: "agent_guided",
      reason:
        "SubagentStart supplies identity and bounded read-only guidance; continue:false cannot stop creation",
      unavailableReason: "SubagentStart hook is untrusted or unavailable",
    },
    {
      name: "arbitrary_shell_write",
      surface: "unobservable_shell",
      refs: ["PreToolUse"],
      requires: [],
      assurance: "unavailable",
      reason:
        "Only covered known tool inputs are interceptable; specialized and write_stdin paths are not complete",
    },
    {
      name: "compact_context",
      surface: "SessionStart",
      refs: ["SessionStart"],
      requires: ["context.afterCompact"],
      observed: ["session.start"],
      assurance: "agent_guided",
      reason: "SessionStart source=compact is the single restore path",
    },
  ],
};

export const codexDescriptor = (host: CodexHost): HostDescriptor => ({ ...CODEX_DESCRIPTOR, host });

const EVENTS: Record<CodexHookEvent, HookEventKind> = {
  SessionStart: "session.start",
  UserPromptSubmit: "context.turn",
  PreToolUse: "shell.pre",
  PostToolUse: "shell.post",
  SubagentStart: "subagent.start",
  SubagentStop: "subagent.stop",
  Stop: "stop",
};
const SHELL_TOOLS = new Set(["bash", "unified-exec"]);
const isShellTool = (name: unknown) => SHELL_TOOLS.has(String(name).toLowerCase());
const SOURCES = new Set<string>(["startup", "resume", "clear", "compact", "fork"]);

/**
 * Read a Codex payload, checking only what each mapping needs (D17): the
 * event and cwd always, the shell command for shell tools, the tool name for
 * PreToolUse, and the agent id for SubagentStart. Every other field is
 * optional, and unknown keys or values (a new permission mode, say) are
 * ignored, so a Codex release can never turn branch policy off.
 */
export const parseCodexHookInput = (value: unknown): CodexParseResult => {
  if (!isRecord(value) || !Object.hasOwn(EVENTS, String(value.hook_event_name)))
    return { ok: false, error: "hook_event_name is required" };
  const event = value.hook_event_name as CodexHookEvent;
  const folder = hookFolder(value.cwd);
  if (!folder) return { ok: false, error: "cwd must be an existing absolute directory" };
  const toolEvent = event === "PreToolUse" || event === "PostToolUse";
  if (toolEvent && !nonEmpty(value.tool_name)) return { ok: false, error: "tool_name is required" };
  const command = isRecord(value.tool_input) ? commandText(value.tool_input.command) : null;
  if (toolEvent && isShellTool(value.tool_name) && !command)
    return { ok: false, error: "tool_input.command is required for shell tools" };
  if (event === "SubagentStart" && !nonEmpty(value.agent_id))
    return { ok: false, error: "agent_id is required" };
  return {
    ok: true,
    data: {
      hook_event_name: event,
      session_id: nonEmpty(value.session_id) ? value.session_id : "",
      model: optionalText(value.model),
      permission_mode: optionalText(value.permission_mode),
      transcript_path: optionalText(value.transcript_path),
      ...folder,
      // An unknown start source restores context but never offers history.
      ...(event === "SessionStart"
        ? { source: SOURCES.has(String(value.source)) ? (value.source as SessionSource) : "resume" }
        : {}),
      ...(nonEmpty(value.turn_id) ? { turn_id: value.turn_id } : {}),
      ...(event === "UserPromptSubmit" ? { prompt: optionalText(value.prompt) } : {}),
      ...(nonEmpty(value.tool_name) ? { tool_name: value.tool_name } : {}),
      ...(toolEvent ? { tool_input: value.tool_input } : {}),
      ...(event === "PostToolUse" && typeof value.tool_response === "string"
        ? { tool_response: value.tool_response }
        : {}),
      ...(command ? { command } : {}),
      ...(nonEmpty(value.tool_use_id) ? { tool_use_id: value.tool_use_id } : {}),
      ...(nonEmpty(value.agent_id) ? { agent_id: value.agent_id } : {}),
      ...(nonEmpty(value.agent_type) ? { agent_type: value.agent_type } : {}),
      ...(event === "Stop"
        ? {
            last_assistant_message: optionalText(value.last_assistant_message),
            stop_hook_active: value.stop_hook_active === true,
          }
        : {}),
      ...(event === "SubagentStop"
        ? {
            agent_transcript_path: optionalText(value.agent_transcript_path),
            last_assistant_message: optionalText(value.last_assistant_message),
            stop_hook_active: value.stop_hook_active === true,
          }
        : {}),
    },
  };
};

const protocolEvent = (input: CodexHookInput): HookEvent => {
  switch (input.hook_event_name) {
    case "SessionStart":
      return { kind: "session.start", source: input.source! };
    case "UserPromptSubmit":
      return { kind: "context.turn", prompt: input.prompt ?? null };
    case "PreToolUse": {
      const toolUseId = input.tool_use_id ?? null;
      if (isShellTool(input.tool_name))
        return { kind: "shell.pre", command: input.command ?? "", toolUseId };
      // apply_patch: the files are the patch body's `*** … File:` headers.
      if (isWriteTool(input.tool_name))
        return {
          kind: "write.pre",
          tool: input.tool_name!,
          paths: writeTargets(input.tool_input),
          toolUseId,
          text: JSON.stringify(input.tool_input),
        };
      return { kind: "tool.pre", tool: input.tool_name!, toolUseId };
    }
    case "PostToolUse": {
      const toolUseId = input.tool_use_id ?? null;
      return isShellTool(input.tool_name)
        ? {
            kind: "shell.post",
            command: input.command ?? "",
            stdout: input.tool_response ?? "",
            // Codex reports the model-facing output, not an exit code.
            exitCode: null,
            toolUseId,
          }
        : // A non-shell tool result carries nothing workit observes.
          { kind: "tool.pre", tool: input.tool_name!, toolUseId };
    }
    case "SubagentStart":
      return {
        kind: "subagent.start",
        agentId: input.agent_id!,
        agentType: input.agent_type ?? "unknown",
        task: null,
      };
    case "SubagentStop":
      return {
        kind: "subagent.stop",
        agentId: input.agent_id ?? null,
        agentType: input.agent_type ?? null,
        lastMessage: input.last_assistant_message ?? null,
        stopHookActive: input.stop_hook_active ?? false,
      };
    case "Stop":
      return {
        kind: "stop",
        lastMessage: input.last_assistant_message ?? null,
        stopHookActive: input.stop_hook_active ?? false,
      };
  }
};

const output = (event: string, extra: Record<string, unknown> = {}) => ({
  hookSpecificOutput: { hookEventName: event, ...extra },
});

const render = (decision: HookDecision, native: string | null) => {
  // stop.command.output takes no hookSpecificOutput: a block with a reason continues.
  if (native === "Stop" && decision.kind === "continue")
    return {
      json: {
        decision: "block",
        reason: decision.reason,
        ...(decision.userMessage ? { systemMessage: decision.userMessage } : {}),
      },
      exitCode: 0,
    };
  // The person's screen only: a field of every event's output.
  if (decision.kind === "notice" && (native === "Stop" || native === "UserPromptSubmit"))
    return { json: { systemMessage: decision.userMessage }, exitCode: 0 };
  if (native === "SubagentStop" || native === "Stop" || native === null)
    return { json: {}, exitCode: 0 };
  if (decision.kind === "deny")
    return {
      json: output(native, {
        permissionDecision: "deny",
        permissionDecisionReason: decision.reason,
      }),
      exitCode: 0,
    };
  if (decision.kind === "context")
    return {
      json: {
        ...output(native, { additionalContext: decision.text }),
        ...(decision.userMessage ? { systemMessage: decision.userMessage } : {}),
      },
      exitCode: 0,
    };
  return { json: output(native), exitCode: 0 };
};

export const codexAdapter: HostAdapter = {
  descriptor: CODEX_DESCRIPTOR,
  parse(raw, env) {
    const host = detectCodexSurface(env);
    const parsed = parseCodexHookInput(raw);
    if (!parsed.ok) {
      const native =
        isRecord(raw) && Object.hasOwn(EVENTS, String(raw.hook_event_name))
          ? (raw.hook_event_name as CodexHookEvent)
          : null;
      return { ok: false, error: parsed.error, native, event: native ? EVENTS[native] : null };
    }
    const input = parsed.data;
    return {
      ok: true,
      native: input.hook_event_name,
      input: {
        host,
        cwd: input.cwd,
        ...(input.goneCwd ? { goneCwd: input.goneCwd } : {}),
        session: {
          id: input.session_id,
          agentId: input.agent_id ?? null,
          agentType: input.agent_type ?? null,
          parentId: null,
        },
        permissionMode: input.permission_mode,
        transcriptPath: input.transcript_path,
        model: input.model,
        event: protocolEvent(input),
      },
    };
  },
  render,
  addendum: (input) =>
    `<workit-codex-mutations>Codex MCP is read-only: unattested callers cannot mutate. Run workit verbs with the workit CLI on the shell (node_modules/.bin/workit, or npx -y @workit-dev/cli): check, git branch|commit|push, pr, ci, stack, ledger, handoff; task-family mutations take --json${input.session.id ? ` --actor ${input.session.id}` : ""}. workit acts as this thread (CODEX_THREAD_ID${input.session.id ? `=${input.session.id}` : ""}) unless WORKIT_SESSION_ID is set. A verifier or reviewer records workit ledger verdict under its own session, never the author's: a Codex subagent's shell is its own thread (CODEX_THREAD_ID), so it passes no --session or --token; <lead>:<agent id> or a made-up <lead>-v1 is refused as forged_session. Merge and release need a workspace grant (workit grant show); a question answer is not host permission.</workit-codex-mutations>`,
};
