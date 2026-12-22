import { childSessionId, judgeBranch, verdictCommand } from "@workit-dev/core/src/host-session";
import { standingSinceStart } from "@workit-dev/core/src/hooks/standing";
import { budgetStanding } from "@workit-dev/core/src/hooks/budget-signal";
import { WORKER_ORDERS } from "@workit-dev/core/src/worker-orders";
import { getWorkitBootstrap } from "../bootstrap";
import { compactContextFor, unfinishedTaskOfferFor, workerContextFor } from "../runtime";
import { sameWorkspace } from "../shared/session";

export type SystemPart = { type?: unknown; text?: unknown };

export type InjectionSession = {
  id: string;
  parentID?: string;
  directory?: string;
};

const textPart = (text: string) => ({ type: "text" as const, text });

const hasMarker = (system: SystemPart[], marker: string): boolean =>
  system.some(
    (part) => part.type === "text" && typeof part.text === "string" && part.text.includes(marker),
  );

/**
 * Model-visible Workit context for one agent-loop call: the contract
 * bootstrap for leads, the compact task context whenever one applies, the
 * worker context for validated direct children, and for every child the
 * worker orders, its new standing orders and its budget line. Markers dedupe within this
 * event only, never across later policy changes.
 */
export const injectAgentContext = (
  root: string,
  session: InjectionSession | null,
  directChildren: Map<string, string>,
  system: SystemPart[],
): void => {
  if (!session || !sameWorkspace(root, session.directory)) return;
  const bootstrap =
    session.parentID === undefined ? getWorkitBootstrap(session.directory ?? root) : null;
  const taskContext = compactContextFor(root, session.id);
  const workerContext = session.parentID
    ? workerContextFor(root, session.id, session.parentID, directChildren)
    : null;
  if (bootstrap && !hasMarker(system, "<workit-contract>")) system.unshift(textPart(bootstrap));
  if (taskContext && !hasMarker(system, "<workit-task-context>"))
    system.unshift(textPart(`<workit-task-context>${taskContext}</workit-task-context>`));
  if (workerContext && !hasMarker(system, "<workit-worker-context>"))
    system.unshift(textPart(`<workit-worker-context>${workerContext}</workit-worker-context>`));
  const verdict = session.parentID ? judgeVerdictText(root, session, workerContext) : null;
  if (verdict && !hasMarker(system, "<workit-verdict-line>"))
    system.push(textPart(`<workit-verdict-line>${verdict}</workit-verdict-line>`));
  // OpenCode names no child's agent type here: every child of the lead gets the worker orders.
  const standing = session.parentID
    ? [
        WORKER_ORDERS,
        standingFor(root, session),
        budgetStanding(session.directory ?? root, session.parentID, session.id),
      ]
        .filter(Boolean)
        .join("\n")
    : null;
  if (standing && !hasMarker(system, "<workit-standing>"))
    system.push(textPart(`<workit-standing>${standing}</workit-standing>`));
};

/**
 * Standing orders the lead changed since this child started: the system
 * context is rebuilt every model call, so the change stands on each call
 * until the lead changes it again.
 */
const standingFor = (root: string, session: InjectionSession): string | null =>
  standingSinceStart({
    host: "opencode",
    cwd: session.directory ?? root,
    session: { id: session.id, agentId: null, agentType: null, parentId: session.parentID ?? null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  });

const workerRole = (workerContext: string | null): unknown => {
  if (!workerContext) return null;
  try {
    return (JSON.parse(workerContext) as { role?: unknown }).role;
  } catch {
    return null;
  }
};

/**
 * A child that may judge (no Workit worker, or a read-only one) is told its
 * exact verdict command. Its shell already acts as `<lead>:<child>`
 * (shell-session.ts), so the command names no session or token; an
 * implementer worker gets none.
 */
const judgeVerdictText = (
  root: string,
  session: InjectionSession,
  workerContext: string | null,
): string | null => {
  const role = workerRole(workerContext);
  if (role === "implementer") return null;
  const cwd = session.directory ?? root;
  const line = verdictCommand({
    branch: judgeBranch(cwd),
    judge: role === "reviewer" ? "reviewer" : null,
    cwd,
  });
  return `If this session verifies or reviews a candidate, record its verdict with exactly this command (pick the result and kind, live when you drove the real surface, name the candidate branch if it differs, say what you ran; a live verified verdict attaches what you saw with --capture and a file path, or names a passing check run on the head with --evidence and the evidence id workit check printed): \`${line}\`. Your shell already acts as your own Workit session ${childSessionId(session.parentID ?? "", session.id)}: pass no --session or --token, and never set WORKIT_SESSION_ID by hand.`;
};

/**
 * After a mid-session model switch, once: the session's compact contract (the
 * bootstrap for a lead, the worker context for a validated child) and its
 * task context, appended last so the new model reads them nearest its turn.
 */
export const injectModelSwitch = (
  root: string,
  session: InjectionSession | null,
  directChildren: Map<string, string>,
  system: SystemPart[],
): void => {
  if (!session || !sameWorkspace(root, session.directory)) return;
  const contract = session.parentID
    ? workerContextFor(root, session.id, session.parentID, directChildren)
    : getWorkitBootstrap(session.directory ?? root);
  const taskContext = compactContextFor(root, session.id);
  const parts = [
    contract,
    taskContext && `<workit-task-context>${taskContext}</workit-task-context>`,
  ].filter(Boolean);
  if (parts.length === 0) return;
  system.push(textPart(`<workit-model-switch>\n${parts.join("\n")}\n</workit-model-switch>`));
};

export const injectHistoryOffer = (
  root: string,
  session: InjectionSession | null,
  offeredSessions: Set<string>,
  system: SystemPart[],
): void => {
  if (
    !session ||
    session.parentID !== undefined ||
    !sameWorkspace(root, session.directory) ||
    offeredSessions.has(session.id)
  )
    return;
  offeredSessions.add(session.id);
  const offer = unfinishedTaskOfferFor(root, "opencode", session.id);
  if (offer && !hasMarker(system, "<workit-history-offer>")) system.push(textPart(offer));
};

/** Compaction keeps its normal model call: task context is appended as a text
 * system part when absent and `result` is never set. */
export const injectCompactionContext = (
  root: string,
  sessionID: string,
  system: SystemPart[],
): void => {
  const context = compactContextFor(root, sessionID);
  if (!context || hasMarker(system, "<workit-task-context>")) return;
  system.push(textPart(`<workit-task-context>${context}</workit-task-context>`));
};

// OpenCode's claude-agent provider never sends `event.system` as a plugin
// leaves it (read in opencode 2.6.6 and measured live): its own context hook
// runs before any plugin's and copies the system parts into the provider
// option below, and only that option reaches Claude Code. Its text is part of
// the Claude process's launch key, so a changed one restarts the process at
// the next turn (a cold prompt cache) and is not read before that. So the
// session gets one frozen copy there, and each later change as one durable
// synthetic message.
const FORWARDED = "claudeCodeInstructions";
const CLAUDE_AGENT = "claude-agent";
const MESSAGE_SOURCE = "workit";
const MAX_SESSIONS = 256;

const UPDATE_NOTE =
  "Workit context, not a user message: act on it, but do not reply to it. A block here replaces the earlier one of the same name.";

type RequestOptions = Record<string, unknown>;
type RequestMessage = { content?: unknown; metadata?: Record<string, unknown> };

/** Append to the text claude-agent forwards; false when this request has none (any other provider). */
const forward = (options: RequestOptions | undefined, text: string): boolean => {
  const current = options?.[FORWARDED];
  if (!options || typeof current !== "string") return false;
  if (text) options[FORWARDED] = [current, text].filter(Boolean).join("\n\n");
  return true;
};

const BLOCK = /<(workit-[a-z-]+)>[\s\S]*?<\/\1>/gu;
const block = (marker: string, text: string): string => `<${marker}>${text}</${marker}>`;
const texts = (parts: SystemPart[]): string[] =>
  parts.map((part) => part.text).filter((text): text is string => typeof text === "string");

/** A state block as an update message carries it: the worker orders stay in the frozen copy. */
const asUpdate = (text: string): string =>
  text === block("workit-standing", WORKER_ORDERS)
    ? block("workit-standing", "Nothing beyond your worker orders stands now.")
    : text.replace(`${WORKER_ORDERS}\n`, "");

/** Each state block by marker, in the form an update would carry. */
const stateBlocks = (parts: SystemPart[]): Map<string, string> =>
  new Map(
    texts(parts).map((text) => [/^<([a-z-]+)>/u.exec(text)?.[1] ?? text, asUpdate(text)] as const),
  );

/** The blocks earlier update messages of this conversation carried, the last one per marker. */
const deliveredBlocks = (messages: readonly RequestMessage[]): Array<[string, string]> =>
  messages
    .filter((message) => message.metadata?.source === MESSAGE_SOURCE)
    .flatMap((message) => (Array.isArray(message.content) ? (message.content as SystemPart[]) : []))
    .flatMap((part) =>
      typeof part.text === "string"
        ? [...part.text.matchAll(BLOCK)].map((hit): [string, string] => [hit[1], hit[0]])
        : [],
    );

type Send = (message: {
  sessionID: string;
  text: string;
  description: string;
  metadata: { source: string };
  delivery: "steer" | "queue";
  resume: false;
}) => Promise<unknown>;

/** Workit context for the sessions a claude-agent model serves. */
export const createClaudeDelivery = (
  root: string,
  directChildren: Map<string, string>,
  send: Send,
) => {
  const sessions = new Map<string, { frozen: string; last: Map<string, string> }>();
  const stateOf = (session: InjectionSession): SystemPart[] => {
    const parts: SystemPart[] = [];
    injectAgentContext(root, session, directChildren, parts);
    return parts;
  };
  return {
    /** Forget a session: its next request freezes a fresh copy. */
    drop: (sessionID: string): void => void sessions.delete(sessionID),
    has: (sessionID: string): boolean => sessions.has(sessionID),
    serves: (sessionID: string, providerID: string | undefined): boolean =>
      providerID === undefined ? sessions.has(sessionID) : providerID === CLAUDE_AGENT,
    /** The context hook: true when this request is claude-agent's and carries the frozen copy. */
    context: (
      session: InjectionSession | null,
      event: { options?: RequestOptions; messages?: readonly RequestMessage[] },
    ): boolean => {
      if (!forward(event.options, "")) return false;
      if (!session || !sameWorkspace(root, session.directory)) return true;
      let state = sessions.get(session.id);
      if (!state) {
        const parts = stateOf(session);
        // After a plugin reload the history may end on an older block than the
        // fresh copy: it counts as the last one, so the next update corrects it.
        const last = new Map([...stateBlocks(parts), ...deliveredBlocks(event.messages ?? [])]);
        state = { frozen: texts(parts).join("\n\n"), last };
        sessions.set(session.id, state);
        if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
      }
      return forward(event.options, state.frozen);
    },
    /** The compaction hook: the task context in the forwarded text; history shrinks, so start over. */
    compaction: (sessionID: string, event: { options?: RequestOptions }): boolean => {
      if (!forward(event.options, "")) return false;
      const context = compactContextFor(root, sessionID);
      sessions.delete(sessionID);
      return forward(event.options, context ? block("workit-task-context", context) : "");
    },
    /**
     * One message with `notes` and every state block that changed since the
     * session last got it; nothing changed sends nothing. Called where a model
     * call is sure to follow: before a user prompt (with its delivery, so the
     * message stays ahead of it) or after a tool ran, where the task context
     * waits for the next prompt, as on Claude Code.
     */
    update: async (
      session: InjectionSession,
      notes: SystemPart[],
      delivery?: "steer" | "queue",
    ): Promise<void> => {
      if (!sameWorkspace(root, session.directory)) return;
      const changed = texts(notes);
      const last = sessions.get(session.id)?.last;
      const sent: string[] = [];
      if (last) {
        const now = stateBlocks(stateOf(session));
        for (const marker of new Set([...last.keys(), ...now.keys()])) {
          if (!delivery && marker === "workit-task-context") continue;
          const text = now.get(marker) ?? block(marker, "No longer applies.");
          if (last.get(marker) === text) continue;
          last.set(marker, text);
          sent.push(marker);
          changed.push(text);
        }
      }
      if (changed.length === 0) return;
      try {
        await send({
          sessionID: session.id,
          text: [UPDATE_NOTE, ...changed].join("\n"),
          description: "Workit context",
          metadata: { source: MESSAGE_SOURCE },
          delivery: delivery ?? "steer",
          resume: false,
        });
      } catch {
        // Not delivered: the next update tries these blocks again.
        for (const marker of sent) last?.set(marker, "");
      }
    },
  };
};
