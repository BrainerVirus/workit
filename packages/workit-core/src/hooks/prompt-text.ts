// Pure prompt-text helpers shared across hooks (pasted-content stripping,
// relayed agent-message detection, and context-line composition).
import type { HookDecision } from "./protocol";

/**
 * A prompt that relays another agent's words, not the user's: Claude Code
 * delivers subagent hand-backs, teammate messages and background-task
 * notifications through UserPromptSubmit.
 */
export const relayedMessage = (prompt: string): boolean =>
  /^\s*(Another Claude session sent a message\b|<agent-message\s+from=|\[SYSTEM NOTIFICATION\b|<task-notification>)/.test(
    prompt,
  );

/**
 * What the person wrote themselves: Claude Code puts pasted text in
 * `<pasted_content id="…">` blocks. Only the tag with the same id closes one,
 * so a pasted page cannot; one without an end goes on to the end.
 */
export const ownWords = (prompt: string): string =>
  prompt.replace(/<pasted_content(?=[\s>])([^>]*)>[^]*?(?:<\/pasted_content\1>|$)/g, " ");

/** `decision` with `line` added: a context grows by a line, `none` becomes one. */
export const withContextLine = (decision: HookDecision, line: string | null): HookDecision => {
  if (!line) return decision;
  if (decision.kind === "none") return { kind: "context", text: line };
  if (decision.kind === "context") return { ...decision, text: `${decision.text}\n${line}` };
  return decision;
};
