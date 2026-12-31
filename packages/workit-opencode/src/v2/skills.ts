// OpenCode V2 skill routing: a Workit skill load through the skill tool is
// recorded for the session.
import {
  forgetNote,
  openAsksNote,
  overviewOwed,
  quotedAsksNote,
  recordAnswers,
  recordPersonSeen,
  recordQuestions,
  recordSkillLoad,
  reopenSince,
  type HookInput,
  type Recapped,
  type OwedOverview,
} from "@workit-dev/core/hooks";
import type { Undone } from "./undo";

export const hookInput = (root: string, sessionID: string, subagent: boolean): HookInput => ({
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

/**
 * The person typed a message or, with `isAnswer: false`, a `!` line (never in a child session), or
 * only came to the window (`isLook`); what to show them when they were away. `waits`: something of that kind is on its way already. Never throws.
 */
export const observePerson = (
  root: string,
  session: { id: string; parentID?: string },
  text: string,
  { waits = false, ...how }: { isAnswer?: boolean; isLook?: boolean; waits?: boolean } = {},
): OwedOverview | null => {
  const input = hookInput(root, session.id, session.parentID !== undefined);
  const back = recordPersonSeen(input, text, how);
  // The agents run in this process: when it started, none of them was at work.
  return waits ? null : overviewOwed(input, back, { hostStart: performance.timeOrigin });
};

/** What the agent has to hear of the open questions that the person's message quotes, as OpenCode Desktop sends them beside it. Never throws. */
export const quotesForAgent = (
  root: string,
  session: { id: string; parentID?: string },
  metadata: unknown,
): string | null =>
  quotedAsksNote(hookInput(root, session.id, session.parentID !== undefined), metadata);

/** What is open for the person, for the agent that gets their message, but for what a recap tells (`recapped`); null when nothing is. Never throws. */
export const openForPerson = (
  root: string,
  session: { id: string; parentID?: string },
  prompt: { text: string; messageID?: string },
  recapped: Recapped | null = null,
): string | null =>
  openAsksNote(
    hookInput(root, session.id, session.parentID !== undefined),
    prompt.text,
    prompt.messageID,
    recapped,
  );

/** The person took back their message of `since`, one of `ids`, and what followed: it closed nothing, and the agent lost what it was told. Never throws. */
export const observeUndo = (
  root: string,
  session: { id: string; parentID?: string },
  { since }: Undone,
): void => {
  const input = hookInput(root, session.id, session.parentID !== undefined);
  reopenSince(input, since);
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
