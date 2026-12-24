// A compaction on OpenCode V2 (docs/specs/catch-up.md): the request starts with
// the bytes of the session's last one, so the provider's prompt cache holds, and
// ends with the lines Workit asks for; `session.compaction.ended` brings the
// summary, whose new lines are saved; and the agent gets the recap with the next
// prompt or after the next tool, never by a model call of its own.
import {
  compactionRequest,
  recapAfterCompaction,
  recapDue,
  recordCompaction,
  setRecapDue,
  type HookInput,
} from "@workit-dev/core/hooks";
import type { SystemPart } from "./injection";

type Session = { id: string; parentID?: string };
/** What the context hook put before and after the host's own system parts. */
type Added = { before: SystemPart[]; after: SystemPart[] };

const MAX_SESSIONS = 64;

type Limits = { context: number; input?: number; output?: number };
/**
 * Of the model's output reserve at most this much counts: a summary is no longer,
 * and OpenCode compacts a large window by itself when less than a whole reserve
 * of 64,000 is left, so all of it would mean never to ask there.
 */
const MAX_RESERVE = 8_000;
type Tokens = { input: number; output: number; cache: { read: number; write: number } };
type Stored = { type?: unknown; tokens?: Tokens };

/**
 * The tokens left in the model's window for a request: without the reserve for
 * its answer, what the last answer was charged for, and an estimate (3
 * characters each) of what came after it. Undefined when the
 * host does not say.
 */
export const roomIn = (
  limits: Limits | undefined,
  messages: readonly unknown[],
): number | undefined => {
  const last = messages.findLastIndex((message) => (message as Stored).tokens !== undefined);
  const { tokens } = (messages[last] ?? {}) as Stored;
  if (!limits?.context || !tokens) return undefined;
  const used = tokens.input + tokens.output + tokens.cache.read + tokens.cache.write;
  const after = messages
    .slice(last + 1)
    .reduce<number>((sum, message) => sum + JSON.stringify(message).length / 3, 0);
  // A limit of the input alone has the reserve taken off already.
  const reserve = Math.min(limits.output ?? 0, MAX_RESERVE);
  return Math.min(limits.context - reserve, limits.input ?? limits.context) - used - after;
};

const keep = <T>(map: Map<string, T>, key: string, value: T): void => {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_SESSIONS) map.delete(map.keys().next().value!);
};

export const createCompactions = (root: string) => {
  const added = new Map<string, Added>();
  /** Summaries whose session still has to get the recap; after a restart only a file says so. */
  const summaries = new Map<string, string>();
  const input = ({ id, parentID }: Session): HookInput => ({
    host: "opencode",
    cwd: root,
    session: { id, agentId: parentID === undefined ? null : id, agentType: null, parentId: null },
    permissionMode: null,
    transcriptPath: null,
    event: { kind: "context.turn" },
  });
  return {
    /** Runs `inject` on the system parts of a request and remembers what it added. */
    remember: (sessionID: string, system: SystemPart[], inject: () => void): void => {
      const host = new Set(system);
      inject();
      const first = system.findIndex((part) => host.has(part));
      const last = system.findLastIndex((part) => host.has(part));
      keep(added, sessionID, {
        before: system.slice(0, Math.max(0, first)),
        after: system.slice(last + 1),
      });
    },
    /** Adds the same to the compaction's; false when this process saw no request of the session. */
    repeat: (sessionID: string, system: SystemPart[]): boolean => {
      const own = added.get(sessionID);
      if (!own) return false;
      system.unshift(...own.before);
      system.push(...own.after);
      return true;
    },
    /** Asks for the lines behind the last message; the host's own request follows it (2.6.7). */
    ask: (session: Session, messages: unknown[] | undefined, room?: number): void => {
      const text = messages?.length ? compactionRequest(input(session), room) : null;
      if (text) messages?.push({ role: "user", content: [{ type: "text", text }] });
    },
    ended: (session: Session, summary: string): void => {
      recordCompaction(input(session), summary);
      if (session.parentID !== undefined) return;
      keep(summaries, session.id, summary);
      setRecapDue(input(session), true);
    },
    waits: (sessionID: string): boolean =>
      summaries.has(sessionID) || recapDue(input({ id: sessionID })),
    /** The recap, once; `asks: false` when another note has the open questions. */
    recap: (session: Session, asks: boolean): string | null => {
      const summary = summaries.get(session.id);
      const own = input(session);
      if (summary === undefined && !recapDue(own)) return null;
      summaries.delete(session.id);
      setRecapDue(own, false);
      return recapAfterCompaction(own, { summary, asks });
    },
  };
};
