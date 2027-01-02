// Google Antigravity CLI (`agy`) and T3 Code Antigravity provider: native
// command hooks (`hooks.json`, protojson camelCase payloads) mapped onto the
// Workit hook protocol.
import type {
  HookDecision,
  HookEvent,
  HookEventKind,
  HostAdapter,
  RenderedHook,
} from "../protocol";
import { helperIsDue, helperRole, helperRoles, settleHelperCall } from "../antigravity-helpers";
import { hookFolder } from "../cwd-normalize";
import { withoutT3Guidance } from "../prompt-text";
import {
  ANTIGRAVITY_DESCRIPTOR,
  antigravityDescriptor,
  detectAntigravitySurface,
  type AntigravityHost,
} from "./antigravity-descriptor";
import { commandText, isRecord, isWriteTool, nonEmpty, optionalText, writeTargets } from "./fields";

export {
  ANTIGRAVITY_DESCRIPTOR,
  antigravityDescriptor,
  detectAntigravitySurface,
  type AntigravityHost,
};

export type T3StateReader = {
  readLineage: (
    threadId: string | null | undefined,
    env?: NodeJS.ProcessEnv,
  ) => {
    isSubagent: boolean;
    parentThreadId: string | null;
    rootThreadId: string | null;
    worktreePath: string | null;
    role: string | null;
  } | null;
  listActiveSubagents: (threadId: string | null | undefined, env?: NodeJS.ProcessEnv) => string[];
};

const NO_T3_STATE: T3StateReader = {
  readLineage: () => null,
  listActiveSubagents: () => [],
};
export type AntigravityHookEvent =
  | "SessionStart"
  | "PreInvocation"
  | "PostInvocation"
  | "PreToolUse"
  | "PostToolUse"
  | "Stop";

export type AntigravityHookInput = {
  hookEventName: AntigravityHookEvent;
  conversationId: string;
  /** The lead's conversation; its own in a lead. */
  rootConversationId: string | null;
  cwd: string;
  goneCwd?: string;
  modelName: string | null;
  transcriptPath: string | null;
  lastUserInput: string | null;
  invocationNum: number;
  toolCall?: {
    id: string | null;
    name: string;
    args: Record<string, unknown>;
  };
  command?: string;
  error?: string | null;
  /** What the tool answered, as text (PostToolUse). */
  result?: string | null;
  fullyIdle?: boolean;
  continuationActive?: boolean;
  terminationReason?: string | null;
};

export type AntigravityParseResult =
  | { ok: true; data: AntigravityHookInput }
  | { ok: false; error: string };

const EVENTS: Record<AntigravityHookEvent, HookEventKind> = {
  SessionStart: "session.start",
  PreInvocation: "context.turn",
  PostInvocation: "prompt.submit",
  PreToolUse: "shell.pre",
  PostToolUse: "shell.post",
  Stop: "stop",
};

const SHELL_TOOLS = new Set(["run_command", "bash", "shell"]);
const QUESTION_TOOLS = new Set(["ask_question"]);
const SPAWN_TOOLS = new Set(["invoke_subagent", "mcp_t3-code_delegate_task", "delegate_task"]);

const isShellTool = (name: unknown): boolean => SHELL_TOOLS.has(String(name ?? "").toLowerCase());
const isQuestionTool = (name: unknown): boolean =>
  QUESTION_TOOLS.has(String(name ?? "").toLowerCase());
const isSpawnTool = (name: unknown): boolean => SPAWN_TOOLS.has(String(name ?? "").toLowerCase());

const EXPLICIT_ROLES: Readonly<Record<string, string>> = {
  implementation: "workit-implementer",
  review: "workit-reviewer",
  test: "workit-verifier",
  research: "research",
  design: "design",
  general: "general",
};

const inferWorkitAgentType = (explicitRole: string | null, promptText: string | null): string => {
  const role = explicitRole?.trim().toLowerCase() ?? "";
  if (role) {
    if (/^workit[-:](?:implementer|reviewer|verifier|decider|babysitter)$/.test(role)) {
      return role.replace(":", "-");
    }
    if (Object.hasOwn(EXPLICIT_ROLES, role)) return EXPLICIT_ROLES[role];
  }
  const text = (promptText ?? "").toLowerCase();
  if (/\bworkit[-:]implementer\b/.test(text)) return "workit-implementer";
  if (/\bworkit[-:]reviewer\b/.test(text)) return "workit-reviewer";
  if (/\bworkit[-:]verifier\b/.test(text)) return "workit-verifier";
  if (/\bworkit[-:]decider\b/.test(text)) return "workit-decider";
  if (/\bworkit[-:]babysitter\b/.test(text)) return "workit-babysitter";
  return explicitRole?.trim() || "unknown";
};

/** The folder of the call: the one it names, also when that is gone; else a workspace of the session. */
const resolveCwd = (value: Record<string, unknown>): ReturnType<typeof hookFolder> => {
  const direct = hookFolder(value.cwd);
  if (direct) return direct;
  const workspaces = (Array.isArray(value.workspacePaths) ? value.workspacePaths : []).flatMap(
    (candidate) => hookFolder(candidate) ?? [],
  );
  return workspaces.find(({ goneCwd }) => !goneCwd) ?? workspaces[0] ?? null;
};

/**
 * Lenient protojson camelCase parser for Antigravity hook payloads (D17).
 * Unknown keys are ignored so future `agy` releases never break the hook.
 */
export const parseAntigravityHookInput = (value: unknown): AntigravityParseResult => {
  if (!isRecord(value) || !Object.hasOwn(EVENTS, String(value.hookEventName)))
    return { ok: false, error: "hookEventName is required" };
  const event = value.hookEventName as AntigravityHookEvent;
  const folder = resolveCwd(value);
  if (!folder) return { ok: false, error: "cwd must be an existing absolute directory" };

  const toolEvent = event === "PreToolUse" || event === "PostToolUse";
  let toolCall: AntigravityHookInput["toolCall"];
  let command: string | undefined;

  if (toolEvent) {
    const tc = isRecord(value.toolCall) ? value.toolCall : null;
    const name = tc && nonEmpty(tc.name) ? tc.name : null;
    if (!name) return { ok: false, error: "toolCall.name is required" };
    const args = tc && isRecord(tc.args) ? tc.args : {};
    toolCall = { id: optionalText(tc?.id), name, args };
    if (isShellTool(name)) {
      const cmd = commandText(args.CommandLine ?? args.commandLine ?? args.command);
      if (!cmd)
        return { ok: false, error: "toolCall.args.CommandLine is required for run_command" };
      command = cmd;
    }
  }

  return {
    ok: true,
    data: {
      hookEventName: event,
      conversationId: nonEmpty(value.conversationId) ? value.conversationId : "",
      rootConversationId: nonEmpty(value.rootConversationId) ? value.rootConversationId : null,
      ...folder,
      modelName: optionalText(value.modelName),
      transcriptPath: optionalText(value.transcriptPath),
      // By its form alone: T3 Code after 0.1.18 has one `agy` for several threads, without their variable.
      lastUserInput: nonEmpty(value.lastUserInput)
        ? withoutT3Guidance(value.lastUserInput)
        : optionalText(value.lastUserInput),
      invocationNum:
        typeof value.invocationNum === "number" && Number.isFinite(value.invocationNum)
          ? value.invocationNum
          : 0,
      ...(toolCall ? { toolCall } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(event === "PostToolUse"
        ? { error: optionalText(value.error), result: optionalText(value.result) }
        : {}),
      ...(event === "Stop"
        ? {
            fullyIdle: typeof value.fullyIdle === "boolean" ? value.fullyIdle : undefined,
            continuationActive: value.continuationActive === true,
            terminationReason: optionalText(value.terminationReason),
          }
        : {}),
    },
  };
};

/** One helper of an `invoke_subagent` call, in the names the spawn gate reads. */
const normalizeSubagent = (spec: Record<string, unknown>): Record<string, unknown> => {
  const prompt = optionalText(spec.Prompt) ?? "";
  const explicit = optionalText(spec.Role) ?? optionalText(spec.TypeName);
  const rawModel = optionalText(spec.Model);
  const model = rawModel && rawModel.toLowerCase() !== "inherit" ? rawModel : undefined;
  return {
    ...spec,
    subagent_type: inferWorkitAgentType(explicit, prompt),
    prompt,
    description: optionalText(spec.Role) ?? "",
    spawn_tool: "invoke_subagent",
    ...(model ? { model } : {}),
  };
};

const normalizeSpawnArgs = (
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> => {
  if (toolName === "invoke_subagent") {
    // agy 1.6.7 sends one helper's fields at the top level; the vendor's page has a list of them.
    const listed = (Array.isArray(args.Subagents) ? args.Subagents : []).flatMap((spec, at) =>
      isRecord(spec) ? [{ ...normalizeSubagent(spec), entry: `Subagents[${at}]` }] : [],
    );
    return { ...normalizeSubagent(args), ...(listed.length ? { subagents: listed } : {}) };
  }
  // mcp_t3-code_delegate_task / delegate_task
  const prompt = optionalText(args.task) ?? "";
  const explicit = optionalText(args.role);
  const target = isRecord(args.target) ? args.target : null;
  const options = target && isRecord(target.options) ? target.options : null;
  const model = target ? optionalText(target.model) : null;
  const effort = options
    ? (optionalText(options.thought_level) ?? optionalText(options.effort))
    : null;
  return {
    ...args,
    subagent_type: inferWorkitAgentType(explicit, prompt),
    prompt,
    description: optionalText(args.title) ?? optionalText(args.role) ?? "",
    spawn_tool: "delegate_task",
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
};

/** The question tool's input as the core reads it: here an option is a plain string. */
const questionInput = (args: Record<string, unknown>): Record<string, unknown> => ({
  questions: (Array.isArray(args.questions) ? args.questions : [])
    .filter(isRecord)
    .map((question) => ({
      ...question,
      options: (Array.isArray(question.options) ? question.options : []).map((option: unknown) =>
        typeof option === "string" ? { label: option } : option,
      ),
    })),
});

/** What agy writes for a question that the person passed over. */
const SKIPPED = "User Skipped";

/** `A1: Blue`, a line for each question in their order; an answer in the person's own words may have more lines. */
const answersOf = (result: string): string[] => {
  const answers: string[] = [];
  for (const line of result.split("\n")) {
    const own = `A${answers.length + 1}: `;
    if (line.startsWith(own)) answers.push(line.slice(own.length));
    else if (answers.length) answers.push(`${answers.pop()}\n${line}`);
  }
  return answers.map((answer) => (answer.trim() === SKIPPED ? "" : answer));
};

const resolveSession = (
  input: AntigravityHookInput,
  env: NodeJS.ProcessEnv,
  t3State: T3StateReader,
): {
  id: string;
  agentId: string | null;
  agentType: string | null;
  parentId: string | null;
  worktreePath: string | null;
  /** A helper of Antigravity itself whose role is not known yet, or whose orders it has not read. */
  start?: "open" | "due";
  /** The roles it may have, while that is open. */
  openTypes?: string[];
  /** It is one of those, not a delegate of T3 Code. */
  isNative?: true;
} => {
  const convId = input.conversationId || optionalText(env.ANTIGRAVITY_CONVERSATION_ID) || "";
  // A hook has it in the payload, a shell in its environment.
  const rootConvId = input.rootConversationId ?? optionalText(env.ANTIGRAVITY_ROOT_CONVERSATION_ID);
  if (convId && rootConvId && convId !== rootConvId) {
    const known = helperRole(rootConvId, convId);
    return {
      ...(known && "open" in known
        ? { start: "open", openTypes: known.open }
        : helperIsDue(rootConvId, convId)
          ? { start: "due" }
          : {}),
      id: rootConvId,
      agentId: convId,
      agentType:
        known && "role" in known ? known.role : inferWorkitAgentType(null, input.lastUserInput),
      parentId: rootConvId,
      worktreePath: null,
      isNative: true,
    };
  }
  const t3Thread = optionalText(env.T3CODE_THREAD_ID);
  if (t3Thread) {
    const lineage = t3State.readLineage(t3Thread, env);
    if (lineage?.isSubagent) {
      // T3's SQLite projection stores the parent's T3 thread ID (not its
      // Antigravity conversation UUID). Key `parentId` to that T3 parent ID
      // while keeping `agentId` as this child's `convId` so CLI agent-stamps
      // match `ANTIGRAVITY_CONVERSATION_ID` in the child shell.
      const parent = lineage.parentThreadId ?? lineage.rootThreadId;
      return {
        id: parent ?? convId,
        agentId: convId || t3Thread,
        agentType: inferWorkitAgentType(lineage.role, input.lastUserInput),
        parentId: parent,
        worktreePath: lineage.worktreePath,
      };
    }
  }
  return {
    id: convId,
    agentId: null,
    agentType: null,
    parentId: null,
    worktreePath: null,
  };
};

const protocolEvent = (
  input: AntigravityHookInput,
  session: ReturnType<typeof resolveSession>,
  env: NodeJS.ProcessEnv,
  t3State: T3StateReader,
): HookEvent => {
  const started = (agentId: string): HookEvent => ({
    kind: "subagent.start",
    agentId,
    agentType: session.agentType ?? "unknown",
    task: input.lastUserInput,
  });
  switch (input.hookEventName) {
    case "SessionStart":
      // Its orders come with a later model call, once its role is known.
      if (session.start === "open") return { kind: "prompt.submit", prompt: "", source: "helper" };
      if (session.agentId) return started(session.agentId);
      return { kind: "session.start", source: "startup" };
    case "PreInvocation":
      if (session.start === "due" && session.agentId) return started(session.agentId);
      // The lead writes to its helper; the person does not.
      if (session.isNative) return { kind: "prompt.submit", prompt: "", source: "helper" };
      // invocationNum === 0 is the start of a user turn; > 0 fires between tool rounds
      // and is used only to deliver pending standing-order deltas / RSS notices.
      if (input.invocationNum === 0) {
        return { kind: "context.turn", prompt: input.lastUserInput };
      }
      return { kind: "prompt.submit", prompt: "", source: "follow_up" };
    case "PostInvocation":
      return { kind: "prompt.submit", prompt: "", source: "post_invocation" };
    case "PreToolUse": {
      const tc = input.toolCall!;
      if (isShellTool(tc.name)) {
        return {
          kind: "shell.pre",
          command: input.command ?? "",
          toolUseId: tc.id,
          toolInput: tc.args,
        };
      }
      if (isWriteTool(tc.name)) {
        return {
          kind: "write.pre",
          tool: tc.name,
          paths: writeTargets(tc.args),
          toolUseId: tc.id,
          text: JSON.stringify(tc.args),
        };
      }
      if (isQuestionTool(tc.name)) {
        return {
          kind: "tool.pre",
          tool: tc.name,
          toolUseId: tc.id,
          questions: questionInput(tc.args),
        };
      }
      if (isSpawnTool(tc.name)) {
        return {
          kind: "tool.pre",
          tool: tc.name,
          toolUseId: tc.id,
          agentInput: normalizeSpawnArgs(tc.name, tc.args),
        };
      }
      return { kind: "tool.pre", tool: tc.name, toolUseId: tc.id };
    }
    case "PostToolUse": {
      const tc = input.toolCall!;
      if (isShellTool(tc.name)) {
        return {
          kind: "shell.post",
          command: input.command ?? "",
          stdout: "",
          exitCode: input.error ? 1 : 0,
          toolUseId: tc.id,
        };
      }
      if (isQuestionTool(tc.name)) {
        return {
          kind: "question.post",
          questions: questionInput(tc.args),
          answers: answersOf(input.result ?? ""),
        };
      }
      if (tc.name === "invoke_subagent") {
        settleHelperCall(
          session.id,
          tc.id ?? "",
          helperRoles(normalizeSpawnArgs(tc.name, tc.args)),
          [...(input.result ?? "").matchAll(/"conversationId":\s*"([^"]+)"/g)].map(([, id]) => id),
        );
      }
      return { kind: "tool.pre", tool: tc.name, toolUseId: tc.id };
    }
    case "Stop": {
      const t3Active = t3State.listActiveSubagents(env.T3CODE_THREAD_ID, env);
      const hasBackground = input.fullyIdle === false || t3Active.length > 0;
      if (session.isNative && !hasBackground)
        return {
          kind: "subagent.stop",
          agentId: session.agentId,
          agentType: session.agentType,
          lastMessage: null,
          stopHookActive: input.continuationActive === true,
        };
      return {
        kind: "stop",
        lastMessage: null,
        stopHookActive: input.continuationActive === true,
        ...(hasBackground ? { background: true } : {}),
        ...(t3Active.length > 0 ? { backgroundIds: t3Active } : {}),
      };
    }
  }
};

const injectStep = (systemMessage: string, userMarkdown?: string): Record<string, unknown> => ({
  injectSteps: [
    {
      systemMessage: {
        systemMessage,
        ...(userMarkdown ? { metadata: { user_markdown: userMarkdown } } : {}),
      },
    },
  ],
});

/**
 * Renders strictly to Antigravity's protojson hook output schemas.
 * Never emits unknown keys and never explicitly answers `"allow"` on PreToolUse
 * (host permissions remain authoritative).
 */
const render = (decision: HookDecision, native: string | null): RenderedHook => {
  if (native === "Stop") {
    if (decision.kind === "continue") {
      return { json: { decision: "continue", reason: decision.reason }, exitCode: 0 };
    }
    return { json: {}, exitCode: 0 };
  }

  if (native === "SessionStart" || native === "PreInvocation" || native === "PostInvocation") {
    if (decision.kind === "context") {
      return { json: injectStep(decision.text, decision.userMessage), exitCode: 0 };
    }
    if (decision.kind === "notice") {
      return { json: injectStep("", decision.userMessage), exitCode: 0 };
    }
    return { json: {}, exitCode: 0 };
  }

  if (native === "PreToolUse") {
    if (decision.kind === "deny") {
      return { json: { decision: "deny", reason: decision.reason }, exitCode: 0 };
    }
    if (decision.kind === "ask") {
      return { json: { decision: "ask", reason: decision.reason }, exitCode: 0 };
    }
    if (decision.kind === "rewrite") {
      const key =
        decision.input && Object.hasOwn(decision.input, "CommandLine")
          ? "CommandLine"
          : decision.input && Object.hasOwn(decision.input, "commandLine")
            ? "commandLine"
            : decision.input && Object.hasOwn(decision.input, "command")
              ? "command"
              : "CommandLine";
      return { json: { overwrite: { [key]: decision.command } }, exitCode: 0 };
    }
    if (decision.kind === "update-input") {
      return { json: { overwrite: decision.input }, exitCode: 0 };
    }
    return { json: {}, exitCode: 0 };
  }

  // PostToolUse and unknown events: empty JSON preserves the original tool result.
  return { json: {}, exitCode: 0 };
};

export const createAntigravityAdapter = (t3State: T3StateReader = NO_T3_STATE): HostAdapter => ({
  descriptor: ANTIGRAVITY_DESCRIPTOR,
  parse(raw, env) {
    const host = detectAntigravitySurface(env);
    const parsed = parseAntigravityHookInput(raw);
    if (!parsed.ok) {
      const native =
        isRecord(raw) && Object.hasOwn(EVENTS, String(raw.hookEventName))
          ? (raw.hookEventName as AntigravityHookEvent)
          : null;
      return { ok: false, error: parsed.error, native, event: native ? EVENTS[native] : null };
    }
    const input = parsed.data;
    const session = resolveSession(input, env, t3State);
    return {
      ok: true,
      native: input.hookEventName,
      input: {
        host,
        cwd: input.cwd,
        ...(input.goneCwd ? { goneCwd: input.goneCwd } : {}),
        session: {
          id: session.id,
          agentId: session.agentId,
          agentType: session.agentType,
          parentId: session.parentId,
          ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
          ...(session.openTypes ? { openTypes: session.openTypes } : {}),
        },
        permissionMode: null,
        transcriptPath: input.transcriptPath,
        model: input.modelName,
        event: protocolEvent(input, session, env, t3State),
      },
    };
  },
  render,
  addendum: (input) =>
    `<workit-antigravity-mutations>Workit MCP is read-only for unattested callers: run mutating workit verbs via \`run_command\` (task-family mutations take \`--json\`${input.session.id ? ` --actor ${input.session.id}` : ""}). workit acts as this session (\`ANTIGRAVITY_CONVERSATION_ID${input.session.id ? `=${input.session.id}` : ""}\`) unless \`WORKIT_SESSION_ID\` is set. Run tests, builds and lints via \`workit check <name>\` or \`workit check --heavy -- <cmd>\` (Antigravity denies rather than rewrites raw heavy commands). Verifiers and reviewers record \`workit ledger verdict\` under their own session, never the author's, with no manual \`--session\` or \`--token\`. Merge and release need a workspace grant (\`workit grant show\`).${input.host === "antigravity_t3" ? " T3 Code thread active: follow T3 Code Orchestration in Workit's AGENTS.md." : ""}</workit-antigravity-mutations>`,
});

export const antigravityAdapter: HostAdapter = createAntigravityAdapter();
