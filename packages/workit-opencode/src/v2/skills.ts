// OpenCode V2 skill routing: a Workit skill load through the skill tool is
// recorded for the session, and a new user prompt naming a skill's trigger
// gets one system line naming the skill (core hooks/skill-nudge.ts).
import {
  forgetNote,
  forgetQuoted,
  markSaidOnce,
  noteQuoted,
  openAsksNote,
  overviewOnReturn,
  promptNudge,
  recordAnswers,
  recordPersonSeen,
  recordQuestions,
  recordSkillLoad,
  reopenSince,
  type HookInput,
  type Recapped,
  type Overview,
} from "@workit-dev/core/hooks";
import { aboutToClose, closeAgreed, reopenAgreed } from "@workit-dev/core/src/catch-up-agreed";
import type { Undone } from "./undo";

const hookInput = (root: string, sessionID: string, subagent: boolean): HookInput => ({
  host: "opencode",
  cwd: root,
  session: {
    id: sessionID,
    agentId: subagent ? sessionID : null,
    agentType: null,
    parentId: null,
  },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});

/** Before OpenCode's skill tool runs with `{ id }`: record a Workit skill load. Never throws. */
export const observeSkillLoad = (
  root: string,
  event: { sessionID: string; input: unknown },
): void => {
  const input = event.input as { id?: unknown } | null;
  if (typeof input?.id === "string")
    recordSkillLoad(hookInput(root, String(event.sessionID), false), input.id, "tool");
};

/** A session's first prompt, before anything is noted of it: the rule it starts with. Never throws. */
export const observeStart = (root: string, session: { id: string; parentID?: string }): void =>
  markSaidOnce(hookInput(root, session.id, session.parentID !== undefined));

/** What the cards of **Agree** in the person's message will settle once it arrives. Never throws. */
export const agreedItems = (
  root: string,
  session: { id: string; parentID?: string },
  metadata: unknown,
): string[] => aboutToClose(hookInput(root, session.id, session.parentID !== undefined), metadata);

/** The person's message arrived: its cards of **Agree** settle their questions. Never throws. */
export const observeAgreed = (
  root: string,
  session: { id: string; parentID?: string },
  { metadata, messageID }: { metadata?: unknown; messageID: string },
): void =>
  closeAgreed(hookInput(root, session.id, session.parentID !== undefined), metadata, messageID);

/** What a quote in the person's message is about, once it arrived; `answers`: what the agent wrote, newest first. Never throws. */
export const observeQuoted = (
  root: string,
  session: { id: string; parentID?: string },
  { metadata, messageID, text }: { metadata?: unknown; messageID: string; text: string },
  answers: readonly string[],
): ReturnType<typeof noteQuoted> =>
  noteQuoted(hookInput(root, session.id, session.parentID !== undefined), text, {
    metadata,
    message: messageID,
    answers,
  });

/**
 * The person typed a message, a command or a `!` line (never in a child
 * session); what to show them when they were away. Never throws.
 */
export const observePerson = (
  root: string,
  session: { id: string; parentID?: string },
  text: string,
  closing: readonly string[] = [],
): Overview | null => {
  const input = hookInput(root, session.id, session.parentID !== undefined);
  // The agents run in this process: when it started, none of them was at work.
  return overviewOnReturn(input, recordPersonSeen(input, text), {
    hostStart: performance.timeOrigin,
    closing,
  });
};

/** What is open for the person, for the agent that gets their message, but for what a recap tells (`recapped`); null when nothing is. Never throws. */
export const openForPerson = (
  root: string,
  session: { id: string; parentID?: string },
  prompt: { text: string; messageID?: string },
  recapped: Recapped | null = null,
  closing: readonly string[] = [],
): string | null =>
  openAsksNote(
    hookInput(root, session.id, session.parentID !== undefined),
    prompt.text,
    prompt.messageID,
    recapped,
    closing,
  );

/** The person took back their message of `since`, one of `ids`, and what followed: it closed nothing, and the agent lost what it was told. Never throws. */
export const observeUndo = (
  root: string,
  session: { id: string; parentID?: string },
  { ids, since }: Undone,
): void => {
  const input = hookInput(root, session.id, session.parentID !== undefined);
  reopenSince(input, since);
  reopenAgreed(input, ids);
  forgetQuoted(input, ids);
  forgetNote(input);
};

/** That note did not arrive, or a compaction or an undo took it. Never throws. */
export const notTold = (root: string, session: { id: string }): void =>
  forgetNote(hookInput(root, session.id, false));

type QuestionCall = { sessionID: unknown; input: unknown };

/** The `question` tool is about to ask (never in a child session). Never throws. */
export const observeQuestion = (root: string, event: QuestionCall, child: boolean): void =>
  recordQuestions(hookInput(root, String(event.sessionID), child), event.input);

/** The `question` tool returned; `metadata.answers` holds the chosen labels, one list per question. */
export const observeAnswer = (
  root: string,
  event: QuestionCall & { result?: unknown },
  child: boolean,
): void => {
  const { metadata } = (event.result ?? {}) as { metadata?: { answers?: unknown } };
  recordAnswers(hookInput(root, String(event.sessionID), child), event.input, metadata?.answers);
};

type Part = { type?: unknown; text?: unknown };
type ContextMessage = { role?: unknown; content?: unknown };

/** The text of the request's last message when it is the user's: a new turn, not a tool step. */
const newUserPrompt = (messages: readonly unknown[]): string | null => {
  const last = messages.at(-1) as ContextMessage | undefined;
  if (last?.role !== "user") return null;
  if (typeof last.content === "string") return last.content;
  if (!Array.isArray(last.content)) return null;
  const text = (last.content as Part[])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
  return text || null;
};

/** The session context hook: the prompt's skill nudge as one system line. Never throws. */
export const injectSkillNudge = (
  root: string,
  session: { id: string; parentID?: string },
  messages: readonly unknown[],
  system: unknown[],
): void => {
  try {
    const nudge = promptNudge(
      hookInput(root, session.id, session.parentID !== undefined),
      newUserPrompt(messages),
    );
    if (nudge) system.push({ type: "text", text: nudge });
  } catch {
    // Fail open.
  }
};
