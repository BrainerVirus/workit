// The shared host-hook protocol: every host adapter parses its native payload
// into a HookInput and renders a HookDecision back. No I/O.
import type { HostDescriptor } from "./descriptor";

export type HostId =
  | "claude_code"
  | "opencode"
  | "codex_cli"
  | "codex_desktop"
  | "antigravity_cli"
  | "antigravity_t3";

export type Session = {
  id: string;
  agentId: string | null;
  agentType: string | null;
  parentId: string | null;
  /** Host-provisioned linked worktree path (e.g. T3 Code isolation:"worktree"), when known. */
  worktreePath?: string | null;
  /** The types this subagent may have while the host has not said which one it is. */
  openTypes?: string[];
};

export type SessionSource = "startup" | "resume" | "clear" | "compact" | "fork";

export type HookEvent =
  | { kind: "session.start"; source: SessionSource }
  /** The host session ends; `reason` is the host's own word (clear, resume, logout, quit…), null when it sends none. */
  | { kind: "session.end"; reason: string | null }
  /** Per-turn injection (OpenCode session context, Claude UserPromptSubmit). */
  | {
      kind: "context.turn";
      /** The submitted prompt, on hosts whose per-turn event carries it. */
      prompt?: string | null;
      /** The host says that its scheduler sent the prompt, not the person. */
      scheduled?: boolean;
    }
  | {
      kind: "shell.pre";
      command: string;
      toolUseId: string | null;
      /** The shell that runs `command`; posix when absent. */
      dialect?: "posix" | "powershell";
      /** The host's whole tool input, where a rewrite must hand it back (Claude Code). */
      toolInput?: Record<string, unknown>;
    }
  /** A pre-tool gate for a non-shell tool. Host permission policy owns these. */
  | {
      kind: "tool.pre";
      tool: string;
      toolUseId: string | null;
      /** The skill a skill-loading tool loads (Claude Code's Skill tool). */
      skill?: string | null;
      /** A subagent spawn's whole tool input (Claude Code's Agent tool), where a default is filled in. */
      agentInput?: Record<string, unknown>;
      /** The host's question tool: its input, the questions the person is about to see. */
      questions?: unknown;
    }
  /** The host's question tool returned: its input, and the person's answers in the host's own shape. */
  | { kind: "question.post"; questions: unknown; answers: unknown }
  /** A file-writing tool (Edit, Write, apply_patch…): the before-write gate (S17). */
  | {
      kind: "write.pre";
      tool: string;
      /** The files written; null when they cannot be read (unknown targets, gated). */
      paths: string[] | null;
      toolUseId: string | null;
      /** What the tool writes (its input as JSON), where the host passes it: Claude Code. */
      text?: string;
    }
  | {
      kind: "shell.post";
      command: string;
      stdout: string;
      exitCode: number | null;
      toolUseId: string | null;
      dialect?: "posix" | "powershell";
    }
  | { kind: "subagent.start"; agentId: string; agentType: string; task: string | null }
  | {
      kind: "subagent.stop";
      agentId: string | null;
      agentType: string | null;
      lastMessage: string | null;
      stopHookActive: boolean;
      /** The host says that an error ended the run, and that `lastMessage` is that error. */
      isFailure?: boolean;
      /** The host says that somebody stopped it. */
      isStopped?: boolean;
    }
  | { kind: "prompt.submit"; prompt: string; source: string | null }
  /** `isAsked`: the request has our lines already. */
  | { kind: "compact.pre"; trigger: "manual" | "auto"; isAsked?: boolean }
  /** The compaction is done; `summary` is what the model wrote. */
  | { kind: "compact.post"; summary: string }
  | {
      kind: "stop";
      lastMessage: string | null;
      stopHookActive: boolean;
      /** The host says that work of this session goes on in the background. */
      background?: boolean;
      /** The ids of that work, subagents included, where the host names it. */
      backgroundIds?: string[];
    };

export type HookEventKind = HookEvent["kind"];

export const HOOK_EVENT_KINDS = [
  "session.start",
  "session.end",
  "context.turn",
  "shell.pre",
  "tool.pre",
  "write.pre",
  "shell.post",
  "question.post",
  "subagent.start",
  "subagent.stop",
  "prompt.submit",
  "compact.pre",
  "compact.post",
  "stop",
] as const satisfies readonly HookEventKind[];

export type HookInput = {
  host: HostId;
  /** A folder that exists: the session's, or the nearest one above it when that is gone. */
  cwd: string;
  /** The session's folder as the host names it, only when it is gone: what a relative path starts from. */
  goneCwd?: string;
  session: Session;
  permissionMode: string | null;
  transcriptPath: string | null;
  /** The host's current model, where every hook input carries it (Codex). */
  model?: string | null;
  event: HookEvent;
};

export type HookDecision =
  | { kind: "none" }
  /** Model-visible additional context; `userMessage` goes to the person's screen only. */
  | { kind: "context"; text: string; userMessage?: string }
  /** The reason text always carries its own correction (principle 3). */
  | { kind: "deny"; reason: string; unblock: string | null }
  /** shell.pre: let the user decide, whatever the host's rules allow. Never an allow. */
  | { kind: "ask"; reason: string }
  /**
   * shell.pre: run `command` instead (the heavy-command lease rewrite).
   * `input` is the host's tool input with the command replaced, where the
   * host takes the whole input back; `text` is model-visible context.
   */
  | { kind: "rewrite"; command: string; input: Record<string, unknown> | null; text: string | null }
  /**
   * tool.pre: run the tool with `input` (the host's whole tool input, with
   * defaults filled in) instead; `text` is model-visible context. Never a
   * permission decision.
   */
  | { kind: "update-input"; input: Record<string, unknown>; text: string | null }
  /** Stop/SubagentStop: keep working. */
  | { kind: "continue"; reason: string; userMessage?: string }
  | { kind: "notice"; userMessage: string }
  /** compact.pre: what the host's compaction request has to ask for as well. */
  | { kind: "instructions"; text: string };

/** A hook-process parse: the native event name is kept for rendering. */
export type ParsedHook =
  | { ok: true; input: HookInput; native: string }
  | { ok: false; error: string; native: string | null; event: HookEventKind | null };

export type RenderedHook = {
  json: Record<string, unknown>;
  exitCode: number;
  /** Written instead of `json`, for an event whose output the host reads as plain words. */
  text?: string;
};

/** What the hook process writes to its stdout. */
export const hookOutput = ({ json, text }: Pick<RenderedHook, "json" | "text">): string =>
  text ?? `${JSON.stringify(json)}\n`;

export type HostAdapter = {
  descriptor: HostDescriptor;
  parse(raw: unknown, env: NodeJS.ProcessEnv): ParsedHook;
  render(decision: HookDecision, native: string | null): RenderedHook;
  /** Host-specific lines appended inside the session-start contract. */
  addendum?(input: HookInput): string | null;
};
