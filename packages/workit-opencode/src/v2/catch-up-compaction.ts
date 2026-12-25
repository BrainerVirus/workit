// A compaction on OpenCode V2 (docs/specs/catch-up.md): the request starts with
// the bytes of the session's last one, so the provider's prompt cache holds, and
// ends with the lines Workit asks for; `session.compaction.ended` brings the
// summary, whose new lines are saved. The recap stands behind the checkpoint in
// each request after it, always the same bytes: so the first answer has it, also
// to a message or a result that came during the compaction, on every provider
// and with no model call of its own (docs/specs/smart-breaks.md).
import {
  compactionRequest,
  RECAP_HEAD,
  keepRecap,
  keptRecap,
  recapAfterCompaction,
  recordCompaction,
  type HookInput,
  type HostWork,
  type KeptRecap,
  noteMayCome,
  type Recapped,
} from "@workit-dev/core/hooks";
import type { SystemPart } from "./injection";

type Session = { id: string; parentID?: string };
/** What the context hook put before and after the host's own system parts. */
type Added = { before: SystemPart[]; after: SystemPart[] };

const MAX_SESSIONS = 64;
/** So many requests try to read the ledger; the first text says how the agent can. */
const MOST_TRIES = 5;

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

/** Of the session's stored messages, a compaction (2.6.7). */
type Compacted = {
  id?: string;
  type?: string;
  status?: string;
  native?: unknown;
  time?: { created?: number };
};
type Message = { id?: unknown; role?: unknown; content?: unknown };

const textOf = ({ content }: Message): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => String((part as SystemPart).text ?? "")).join("\n")
      : "";

/** The message that holds the summary (2.6.7). */
const isCheckpoint = (message: Message): boolean =>
  message.role === "user" &&
  typeof message.id === "string" &&
  textOf(message).startsWith("<conversation-checkpoint>");

const keep = <T>(map: Map<string, T>, key: string, value: T): void => {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_SESSIONS) map.delete(map.keys().next().value!);
};

export const createCompactions = (root: string) => {
  const added = new Map<string, Added>();
  const recaps = new Map<string, KeptRecap>();
  /** The agent's answers that the compaction at work sums up: a quote in the summary has to stand there. */
  const answers = new Map<string, string[]>();
  /** Sessions whose provider keeps its own window instead of a checkpoint; their next request has the recap at its end. */
  const native = new Set<string>();
  /** Sessions whose person was not told of the open items in a note, since the next request has a recap of them. */
  const promised = new Set<string>();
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
      const said = ((messages ?? []) as Message[]).flatMap((message) =>
        message.role === "user" && typeof message.id === "string"
          ? [{ id: message.id, text: textOf(message) }]
          : [],
      );
      const text = messages?.length ? compactionRequest(input(session), room, said) : null;
      // Its reasoning is no answer: the person did not read it.
      const own = ((messages ?? []) as Message[]).flatMap(({ role, content }) =>
        role !== "assistant"
          ? []
          : typeof content === "string"
            ? [content]
            : (Array.isArray(content) ? (content as Stored[]) : []).flatMap((part) =>
                part.type === "text" ? [String((part as SystemPart).text ?? "")] : [],
              ),
      );
      if (text) keep(answers, session.id, own);
      if (text) messages?.push({ role: "user", content: [{ type: "text", text }] });
    },
    ended: (session: Session, summary: string, own: boolean): void => {
      recordCompaction(input(session), summary, answers.get(session.id));
      answers.delete(session.id);
      if (session.parentID !== undefined) return;
      if (own) native.add(session.id);
    },
    /**
     * What a recap tells in the request of the message that the person writes now,
     * read from the session's own messages: so an undone compaction has none, and
     * one from before a restart or of an older version has. `undoneFrom`: the first
     * message that a staged undo takes back. Null in doubt: then the note tells it.
     */
    recapped: async (
      session: Session,
      messagesOf: () => Promise<readonly unknown[]>,
      undoneFrom?: string,
    ): Promise<Recapped | null> => {
      const own = input(session);
      if (session.parentID !== undefined || !noteMayCome(own)) return null;
      const stored = (await messagesOf().catch(() => [])) as readonly Compacted[];
      const undone = undoneFrom ? stored.findIndex(({ id }) => id === undoneFrom) : stored.length;
      const left = stored.slice(0, Math.max(0, undone));
      const last = left.findLast(
        ({ type, status }) => type === "compaction" && status === "completed",
      );
      if (!last) {
        native.delete(session.id);
        return null;
      }
      const isOwn = last.native !== undefined;
      const has = [recaps.get(session.id), keptRecap(own)].find(
        (each) => each && (isOwn ? left.some(({ id }) => id === each.at) : each.at === last.id),
      );
      if (isOwn ? native.has(session.id) : !has) {
        promised.add(session.id);
        return "all";
      }
      const ids = [has?.text, has?.rest?.text].flatMap((text) =>
        [
          ...(text ?? "").matchAll(/^ {2}([0-9a-f]{6}) /gmu),
          // Those that the summary calls settled stand in one line.
          ...(/^the summary calls .*$/mu.exec(text ?? "")?.[0] ?? "").matchAll(
            / ([0-9a-f]{6})\b/gu,
          ),
        ].map(([, id]) => id),
      );
      return { ids: new Set(ids), at: last.time?.created ?? 0 };
    },
    /**
     * Puts the recap behind the checkpoint of `messages`, made once per
     * compaction with what `work` says then; without `work` (the request of the
     * next compaction) only what it had. While the ledger could not be read the
     * next requests try again, and what they find is added at the end of theirs.
     * False when the open questions should be in it and are not.
     */
    recap: async (
      session: Session,
      messages: unknown[] | undefined,
      work?: () => Promise<HostWork>,
    ): Promise<boolean> => {
      if (!messages || session.parentID !== undefined) return true;
      const all = messages as Message[];
      // Another instance of this plugin may have put it there already.
      for (let at = all.length - 1; at >= 0; at -= 1)
        if (all[at].id === undefined && textOf(all[at]).startsWith(RECAP_HEAD)) all.splice(at, 1);
      const own = input(session);
      const checkpoint =
        all.findLast(isCheckpoint) ??
        (native.has(session.id) ? all.findLast(({ id }) => typeof id === "string") : undefined);
      // Of this checkpoint: from the file when another instance got further, else
      // the one in memory, since a file that cannot be written has an old one.
      const ours = (at: string): boolean =>
        checkpoint ? at === checkpoint.id : all.some(({ id }) => id === at);
      let recap = [recaps.get(session.id), keptRecap(own)]
        .flatMap((each) => (each && ours(each.at) ? [each] : []))
        .toSorted((a, b) => b.tries - a.tries)
        .at(0);
      const placeOf = (id: string): number => all.findLastIndex((message) => message.id === id);
      // Promised, and no recap came: the next message tells them.
      const none = !(work && promised.delete(session.id));
      let told = true;
      if (work && checkpoint && recap?.at !== checkpoint.id) {
        native.delete(session.id);
        const summary = textOf(checkpoint);
        const made = recapAfterCompaction(own, { summary, host: await work() });
        recap = { at: String(checkpoint.id), ...made, tries: 1 };
        told = made.whole && made.text !== "";
        keepRecap(own, recap);
      } else if (work && recap && !recap.whole && placeOf(recap.at) >= 0) {
        const at = placeOf(recap.at);
        const { text, whole } = recapAfterCompaction(own, {
          summary: checkpoint && textOf(checkpoint),
          later: true,
        });
        const tries = recap.tries + 1;
        recap = { ...recap, tries, whole: whole || tries >= MOST_TRIES };
        if (whole && text) recap.rest = { after: all.length - at - 1, text };
        keepRecap(own, recap);
      }
      if (!recap) return none;
      keep(recaps, session.id, recap);
      const at = placeOf(recap.at);
      if (at < 0) return told && none;
      const put = (place: number, text: string): void => {
        all.splice(place, 0, { role: "user", content: [{ type: "text", text }] });
      };
      if (recap.rest) {
        let place = Math.min(all.length, at + 1 + recap.rest.after);
        // Never between a tool call and its result.
        while (all[place]?.role === "tool") place += 1;
        put(place, recap.rest.text);
      }
      if (recap.text) put(at + 1, recap.text);
      return told;
    },
  };
};
