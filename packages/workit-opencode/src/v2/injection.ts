import { createHash, randomUUID } from "node:crypto";
import { childSessionId, judgeBranch, verdictCommand } from "@workit-dev/core/src/host-session";
import type { HookInput } from "@workit-dev/core/hooks";
import { standingSinceStart } from "@workit-dev/core/src/hooks/standing";
import {
  NESTED_DELEGATION_ORDER,
  WORKER_ORDERS,
  workerOrders,
} from "@workit-dev/core/src/worker-orders";
import { getWorkitBootstrap } from "../bootstrap";
import { compactContextFor, unfinishedTaskOfferFor, workerContextFor } from "../runtime";
import { sameWorkspace } from "../shared/session";

/** `once`: it states something, so it is not sent while the session's history still has it. */
export type SystemPart = { type?: unknown; text?: unknown; once?: boolean };

export type InjectionSession = {
  id: string;
  parentID?: string;
  directory?: string;
  /** True for depth-2+ nested helper children (never judges, never spawn depth 3). */
  nested?: boolean;
};

/** The session as a core hook reads it; a child has no agent id here, only its parent. */
const inputOf = (root: string, session: InjectionSession): HookInput => ({
  host: "opencode",
  cwd: session.directory ?? root,
  session: { id: session.id, agentId: null, agentType: null, parentId: session.parentID ?? null },
  permissionMode: null,
  transcriptPath: null,
  event: { kind: "context.turn" },
});

const textPart = (text: string) => ({ type: "text" as const, text });

const hasMarker = (system: SystemPart[], marker: string): boolean =>
  system.some(
    (part) => part.type === "text" && typeof part.text === "string" && part.text.includes(marker),
  );

/**
 * Model-visible Workit context for one agent-loop call: the contract
 * bootstrap for leads, the compact task context whenever one applies, the
 * worker context for validated direct children, and for every child the
 * worker orders and its new standing orders. Markers dedupe within this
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
  const isNested =
    session.nested === true ||
    (session.parentID !== undefined && directChildren.has(session.parentID));
  const verdict =
    session.parentID && !isNested ? judgeVerdictText(root, session, workerContext) : null;
  if (verdict && !hasMarker(system, "<workit-verdict-line>"))
    system.push(textPart(`<workit-verdict-line>${verdict}</workit-verdict-line>`));
  // OpenCode names no child's agent type here: every child of the lead gets the worker orders.
  const standing = session.parentID
    ? [workerOrders(null, isNested ? { maxDepth: 1 } : undefined), standingFor(root, session)]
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
  standingSinceStart(inputOf(root, session));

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
  if (offer && !hasMarker(system, "<workit-history-offer>"))
    system.push({ ...textPart(offer), once: true });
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
/** A send that takes longer goes on alone: it must not block a prompt or a tool call. */
const SEND_LIMIT_MS = 2_000;

const UPDATE_NOTE =
  "Workit context, not a user message: act on it, but do not reply to it. A block here replaces the earlier one of the same name.";

type RequestOptions = Record<string, unknown>;
type RequestMessage = { metadata?: Record<string, unknown> };

/** Append to the text claude-agent forwards; false when this request has none (any other provider). */
const forward = (options: RequestOptions | undefined, text: string): boolean => {
  const current = options?.[FORWARDED];
  if (!options || typeof current !== "string") return false;
  if (text) options[FORWARDED] = [current, text].filter(Boolean).join("\n\n");
  return true;
};

const block = (marker: string, text: string): string => `<${marker}>${text}</${marker}>`;
const digestOf = (text: unknown): string =>
  createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
const texts = (parts: SystemPart[]): string[] =>
  parts.map((part) => part.text).filter((text): text is string => typeof text === "string");

/** A state block as an update message carries it: the worker orders stay in the frozen copy. */
const asUpdate = (text: string): string => {
  const withNested = `${WORKER_ORDERS}\n${NESTED_DELEGATION_ORDER}`;
  if (
    text === block("workit-standing", withNested) ||
    text === block("workit-standing", WORKER_ORDERS)
  )
    return block("workit-standing", "Nothing beyond your worker orders stands now.");
  return text.replace(`${withNested}\n`, "").replace(`${WORKER_ORDERS}\n`, "");
};

/** State blocks by marker, in the form an update carries. */
type Blocks = Map<string, string>;

const stateBlocks = (parts: SystemPart[]): Blocks =>
  new Map(
    texts(parts).map((text) => [/^<([a-z-]+)>/u.exec(text)?.[1] ?? text, asUpdate(text)] as const),
  );

/** What an update message stores beside its text: its key and the state blocks it carries. */
type UpdateMetadata = {
  source: string;
  update: string;
  blocks: Record<string, string>;
  /** Digests of its notes; a message of an earlier version has none. */
  notes?: string[];
};

/** The update messages a history still holds, oldest first. */
const updatesIn = (messages: readonly RequestMessage[]): UpdateMetadata[] =>
  messages
    .map((message) => message.metadata as Partial<UpdateMetadata> | undefined)
    .filter(
      (metadata): metadata is UpdateMetadata =>
        metadata?.source === MESSAGE_SOURCE &&
        typeof metadata.update === "string" &&
        typeof metadata.blocks === "object" &&
        metadata.blocks !== null,
    );

type Send = (message: {
  sessionID: string;
  text: string;
  description?: string;
  metadata: UpdateMetadata;
  delivery: "steer";
  resume: false;
}) => Promise<unknown>;

/** An update that was sent and that no request's history has shown yet. */
type Pending = {
  key: string;
  notes: SystemPart[];
  blocks: Blocks;
  /** The person's text that it carries: the note about it, and what to call when it did not arrive. */
  shown?: { note: string; lost: () => void };
  /** The host accepted the send; before that no request can show it. */
  settled: boolean;
  /** Requests since then whose history did not show it. */
  missed: number;
};

type Delivery = {
  /** The copy in the forwarded text, and the updates the last request's history held. */
  frozen?: { text: string; blocks: Blocks; updates: UpdateMetadata[] };
  pending: Pending[];
  /** One-time notes that wait for the next update. */
  held: SystemPart[];
};

/**
 * Where an update stands. `prompt`: before a prompt that starts a run. `tool`:
 * after a tool, where the task context waits for the next prompt, as on Claude
 * Code. `hold`: a message now could run as a turn of its own, or be lost, so
 * the notes wait; state blocks need no keeping, they are compared each time.
 */
export type UpdatePoint = "prompt" | "tool" | "hold";

/** Workit context for the sessions a claude-agent model serves. */
export const createClaudeDelivery = (
  root: string,
  directChildren: Map<string, string>,
  send: Send,
) => {
  const sessions = new Map<string, Delivery>();
  /** The session's record, now the most recently used one. */
  const recordOf = (sessionID: string): Delivery => {
    const record = sessions.get(sessionID) ?? { pending: [], held: [] };
    sessions.delete(sessionID);
    sessions.set(sessionID, record);
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
    return record;
  };
  const thaw = (sessionID: string): void => {
    const record = sessions.get(sessionID);
    if (record) record.frozen = undefined;
  };
  const stateOf = (session: InjectionSession): SystemPart[] => {
    const parts: SystemPart[] = [];
    injectAgentContext(root, session, directChildren, parts);
    return parts;
  };
  /** An update that never arrived: its blocks count as unsent and its notes wait again. */
  const undelivered = (record: Delivery, update: Pending): void => {
    if (!record.pending.includes(update)) return;
    record.pending = record.pending.filter((other) => other !== update);
    // What was not on the screen is no news for the model either.
    record.held.unshift(...update.notes.filter(({ text }) => text !== update.shown?.note));
    update.shown?.lost();
  };
  /** The state blocks that differ from what the model last got: frozen copy, history, then sent. */
  const changedBlocks = (
    session: InjectionSession,
    record: Delivery,
    point: UpdatePoint,
  ): Blocks => {
    if (!record.frozen) return new Map();
    const last: Blocks = new Map([
      ...record.frozen.blocks,
      ...record.frozen.updates.flatMap((update) => Object.entries(update.blocks)),
      ...record.pending.flatMap((update) => [...update.blocks]),
    ]);
    const now = stateBlocks(stateOf(session));
    const changed: Blocks = new Map();
    for (const marker of new Set([...last.keys(), ...now.keys()])) {
      if (point === "tool" && marker === "workit-task-context") continue;
      const text = now.get(marker) ?? block(marker, "No longer applies.");
      if (last.get(marker) !== text) changed.set(marker, text);
    }
    return changed;
  };
  return {
    /** Forget what a session got: its next request freezes a fresh copy. */
    drop: thaw,
    has: (sessionID: string): boolean => sessions.get(sessionID)?.frozen !== undefined,
    serves: (sessionID: string, providerID: string | undefined): boolean =>
      providerID === undefined
        ? sessions.get(sessionID)?.frozen !== undefined
        : providerID === CLAUDE_AGENT,
    /** The notes still waiting, for a session that moved to another provider. */
    takeHeld: (sessionID: string): SystemPart[] =>
      texts(sessions.get(sessionID)?.held.splice(0) ?? []).map(textPart),
    /** The context hook: true when this request is claude-agent's and carries the frozen copy. */
    context: (
      session: InjectionSession | null,
      event: { options?: RequestOptions; messages?: readonly RequestMessage[] },
    ): boolean => {
      if (!forward(event.options, "")) return false;
      if (!session || !sameWorkspace(root, session.directory)) return true;
      const record = recordOf(session.id);
      const updates = updatesIn(event.messages ?? []);
      const present = new Set(updates.map((update) => update.update));
      // An undo removed an update the model had: this turn starts on a fresh
      // copy, so nothing that message said is missing from it.
      const undone = record.frozen?.updates.some((update) => !present.has(update.update));
      if (!record.frozen || undone) {
        const parts = stateOf(session);
        record.frozen = {
          text: texts(parts).join("\n\n"),
          blocks: stateBlocks(parts),
          updates,
        };
      }
      // An older block still in the history is what the model read last; the
      // next update corrects it.
      record.frozen.updates = updates;
      record.pending = record.pending.filter((update) => !present.has(update.key));
      // Sent while this request was being built, it shows in the next one;
      // absent there too, it was cancelled or never accepted.
      for (const update of record.pending)
        if (update.settled && ++update.missed > 1) undelivered(record, update);
      return forward(event.options, record.frozen.text);
    },
    /** The compaction hook: the task context in the forwarded text; history shrinks, so start over. */
    compaction: (sessionID: string, event: { options?: RequestOptions }): boolean => {
      if (!forward(event.options, "")) return false;
      const context = compactContextFor(root, sessionID);
      thaw(sessionID);
      return forward(event.options, context ? block("workit-task-context", context) : "");
    },
    /**
     * One message with the waiting notes, `notes` and every changed state block;
     * none sends nothing. The person sees its `description`: a second message
     * beside it would make OpenCode Desktop fold both.
     */
    update: async (
      session: InjectionSession,
      notes: SystemPart[],
      point: UpdatePoint,
      /** Null: a card in the window says it, so no line does. */
      description: string | null = "Workit context",
      /** What of it the person sees, its note among `notes`; `lost` when it did not arrive. */
      shown?: Pending["shown"],
    ): Promise<void> => {
      if (!sameWorkspace(root, session.directory)) return shown?.lost();
      const record = recordOf(session.id);
      record.held.push(...notes);
      if (point === "hold") return;
      // Compared only now: an undo in between may have taken the message that had it.
      const known = new Set([
        ...(record.frozen?.updates.flatMap((sent) => sent.notes ?? []) ?? []),
        ...record.pending.flatMap((sent) => sent.notes.map(({ text }) => digestOf(text))),
      ]);
      const waiting = record.held.splice(0).filter(({ text, once }) => {
        const digest = digestOf(text);
        const news = typeof text === "string" && !(once && known.has(digest));
        known.add(digest);
        return news;
      });
      const blocks = changedBlocks(session, record, point);
      if (waiting.length === 0 && blocks.size === 0) return;
      const update: Pending = {
        key: randomUUID(),
        notes: waiting,
        blocks,
        shown,
        settled: false,
        missed: 0,
      };
      record.pending.push(update);
      const attempt = (async () => {
        try {
          await send({
            sessionID: session.id,
            text: [UPDATE_NOTE, ...texts(update.notes), ...blocks.values()].join("\n"),
            ...(description === null ? {} : { description }),
            metadata: {
              source: MESSAGE_SOURCE,
              update: update.key,
              blocks: Object.fromEntries(blocks),
              notes: update.notes.map(({ text }) => digestOf(text)),
            },
            delivery: "steer",
            resume: false,
          });
          update.settled = true;
        } catch {
          undelivered(record, update);
        }
      })();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SEND_LIMIT_MS);
      });
      await Promise.race([attempt, limit]);
      clearTimeout(timer);
    },
  };
};
